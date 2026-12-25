/**
 * 项目生成：从「选模板」到「目录可打开」的整条流水线。
 *
 * 依赖关系简图：commander 只负责传 projectName + InitOptions；本文件负责
 * 校验名 → 处理目标目录冲突 → 解析模板源（内置 / 远程 / 本地）→ 拉取或复制
 * → 改 package.json → 替换 {{占位符}} → 可选 git init / 装依赖 → 打印下一步命令。
 *
 * 覆盖安全：目标目录已存在时，**不再先删旧目录**。模板先被拉取/复制到目标同级的
 * 临时目录，等拉取、package.json 改写、占位符渲染都成功后才原子替换目标目录；
 * 用户取消或任一步失败只会清掉临时目录，旧目录保持完整。
 *
 * 拉取通道：默认 giget 压缩包（可带 Token 拉私有仓库）；`--git` 或模板清单里
 * `protocol: "git"` 时改走 `git clone --depth=1`，复用本机 SSH Key / Git 凭据。
 */
import { execSync, spawnSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { cp, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import chalk from "chalk";
import symbol from "log-symbols";
import validateNpmPackageName from "validate-npm-package-name";

import type { InitOptions } from "./commander.js";
import { CLI_BIN_NAME } from "./config.js";
import { overwritePrompt, projectNamePrompt, templatePrompt } from "./prompt.js";
import { collectEnvSecrets, redactSecrets, resolveTemplateAuth } from "./utils/auth.js";
import type { CatalogTemplate } from "./utils/catalog.js";
import { loadCatalog, printWarnings } from "./utils/catalog.js";
import { cloneTemplateToDir, removeGitMetadata } from "./utils/git-clone.js";
import { loadingFn } from "./utils/loading.js";
import { detectPackageManager, formatInstallCommand, formatScriptCommand, installArgs, resolveProjectStartHint } from "./utils/pm.js";
import { rewritePackageJsonName } from "./utils/pkg-name.js";
import { renderTemplatePlaceholders } from "./utils/render.js";
import { SKIP_DIR_NAMES } from "./utils/skip-names.js";
import { resolveTemplateSpec, type ResolvedTemplate } from "./utils/template-resolve.js";

/**
 * 在 process.cwd() 下创建 `projectName` 目录并写入模板内容。
 *
 * 覆盖策略（安全原子替换）：
 * - 目标已存在且 **未** 带 `--force`：问用户；选 No 则 return（退出码 0，不算错误）。
 * - 带 `--force`：**不问**，但同样先拉取到临时目录，成功后才替换（适合 CI / 脚本）。
 * - 目标存在但不是目录（同名文件）：无法处理，抛错。
 *
 * 模板来源：优先用 `options.template`（命令行 `-t`）；没传才弹 templatePrompt。
 * `projectName` 省略时先交互式输入（`s-cli init` 直接回车走这条）。
 */
export async function createProject(projectName: string | undefined, options: InitOptions): Promise<void> {
  const resolvedName = await resolveProjectName(projectName);
  if (!resolvedName) return;

  const targetDir = join(process.cwd(), resolvedName);

  if (!assertValidPackageName(resolvedName)) {
    throw new Error("Invalid project name");
  }

  const targetExists = existsSync(targetDir);
  if (targetExists) {
    const stats = statSync(targetDir);
    if (!stats.isDirectory()) {
      throw new Error(`Target path ${targetDir} exists but is not a directory`);
    }

    if (!options.force && !options.dryRun) {
      const ok = await overwritePrompt();
      if (!ok) {
        console.log(chalk.yellow("\nOperation cancelled."));
        return;
      }
    }
  }

  let catalog: CatalogTemplate[];
  let templateInput: string;
  try {
    /**
     * 显式传 `-t` 时不联网刷新清单：模板名一般来自内置/本地/上次缓存，
     * 多等一次网络只会拖慢 `init`。要看远端清单可以先 `s-cli template list`。
     * 交互式选择则刷新一次，让远端清单里的模板出现在列表里。
     */
    const loaded = await loadCatalog({ refreshRegistry: options.dryRun ? false : !options.template });
    catalog = loaded.templates;
    if (!options.dryRun) {
      printWarnings(loaded.warnings);
    }

    templateInput = options.template?.trim() ?? (await templatePrompt(catalog));
  } catch (error) {
    if (isUserCancelled(error)) {
      console.log(chalk.yellow("\nOperation cancelled."));
      return;
    }
    throw error;
  }

  let resolved = resolveTemplateSpec(templateInput, process.cwd(), catalog);

  /** `--ref` 显式覆盖模板源中自带的 `#ref`，保持与 `owner/repo#tag` 写法兼容。 */
  if (options.ref) {
    if (resolved.kind !== "remote") {
      throw new Error("--ref can only be used with remote templates");
    }
    validateRef(options.ref);
    const base = resolved.source.replace(/#[^#]*$/, "");
    resolved = { ...resolved, source: `${base}#${options.ref}` };
  }

  const useGitChannel = resolved.kind === "remote" && (options.cloneWithGit === true || resolved.protocol === "git");

  if (options.dryRun) {
    const targetExists = existsSync(targetDir);
    let overwriteStatus = "target does not exist";
    if (targetExists) {
      try {
        const stats = statSync(targetDir);
        overwriteStatus = stats.isDirectory() ? "target exists (directory)" : "target exists (not a directory)";
      } catch (error) {
        overwriteStatus = `target exists (cannot stat: ${redactSecrets(describeError(error), collectEnvSecrets(process.env), process.env)})`;
      }
    }

    let packageManager: string;
    if (resolved.kind === "local") {
      packageManager = resolveProjectStartHint(resolved.absolutePath).packageManager;
    } else {
      packageManager = detectPackageManager(process.env);
    }

    const plan = {
      dryRun: true,
      projectName: resolvedName,
      catalogSource: "local config + cached registry + built-in templates (no network refresh in dry-run)",
      templateInput,
      resolvedTemplate: {
        kind: resolved.kind,
        source: redactSecrets(resolved.kind === "remote" ? resolved.source : resolved.absolutePath, collectEnvSecrets(process.env), process.env),
        protocol: resolved.kind === "remote" ? resolved.protocol : undefined,
      },
      targetDir: redactSecrets(targetDir, collectEnvSecrets(process.env), process.env),
      overwriteStatus: redactSecrets(overwriteStatus, collectEnvSecrets(process.env), process.env),
      force: options.force === true,
      downloadChannel: useGitChannel ? "git" : "giget",
      packageManager,
    };

    if (options.json) {
      console.log(JSON.stringify(plan, null, 2));
    } else {
      console.log(chalk.cyan("Dry run (no files will be created):"));
      console.log(`  Catalog source:  local config + cached registry + built-in (no network refresh)`);
      console.log(`  Project name:     ${chalk.green(redactSecrets(resolvedName, collectEnvSecrets(process.env), process.env))}`);
      console.log(`  Template input:   ${redactSecrets(templateInput, collectEnvSecrets(process.env), process.env)}`);
      console.log(`  Resolved source:  ${redactSecrets(resolved.kind === "remote" ? resolved.source : resolved.absolutePath, collectEnvSecrets(process.env), process.env)}`);
      console.log(`  Target directory: ${redactSecrets(targetDir, collectEnvSecrets(process.env), process.env)}`);
      console.log(`  Overwrite status: ${redactSecrets(overwriteStatus, collectEnvSecrets(process.env), process.env)}`);
      console.log(`  Download channel: ${useGitChannel ? "git" : "giget"}`);
      console.log(`  Package manager:  ${packageManager}`);
    }
    return;
  }

  /**
   * 临时目录放在目标同级目录下：与目标同一个文件系统，替换时 rename 才能原子完成
   * （放 os.tmpdir() 在跨盘场景会 EXDEV）。名字以点开头，失败时 finally 清理。
   */
  const stagingDir = await mkdtemp(join(dirname(targetDir), `.${basename(targetDir)}.staging-`));
  let committed = false;

  try {
    await fetchIntoStaging(resolved, stagingDir, useGitChannel);
    rewritePackageJsonName(stagingDir, resolvedName);

    await renderTemplatePlaceholders(stagingDir, buildRenderVars(resolvedName));

    await replaceTarget(stagingDir, targetDir, targetExists);
    committed = true;
  } finally {
    if (!committed) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {
        /* 清理临时目录失败不影响错误本身 */
      });
    }
  }

  if (options.skipGitInit !== true) {
    tryGitInit(targetDir);
  }

  const installed = options.install === true ? runInstall(targetDir) : false;

  printSuccessHints(targetDir, resolvedName, installed);
}

/**
 * 命令行给了名字就用命令行的；没给则交互式输入。
 * 返回 undefined 表示用户在输入环节取消（上层安静退出，退出码 0）。
 */
async function resolveProjectName(projectName: string | undefined): Promise<string | undefined> {
  const provided = projectName?.trim();
  if (provided) return provided;

  try {
    return await projectNamePrompt((value) => validateProjectName(value) ?? "");
  } catch (error) {
    if (isUserCancelled(error)) {
      console.log(chalk.yellow("\nOperation cancelled."));
      return undefined;
    }
    throw error;
  }
}

/**
 * 包名校验，返回错误文案（供交互式输入原地提示）。
 * `validate-npm-package-name` 返回三类结果：完全合法、完全不合法、老包名兼容（Legacy）；
 * 新开仓库场景只看 validForNewPackages。
 */
export function validateProjectName(name: string): string | undefined {
  const { validForNewPackages, errors } = validateNpmPackageName(name);
  if (validForNewPackages) return undefined;
  return errors?.length ? errors.join(", ") : "Invalid npm package name";
}

/**
 * 拉取或复制模板到临时目录；失败直接把原始错误抛给上层。
 * - 本地路径：fs.cp；
 * - `--git` / `protocol: "git"`：git clone 后删掉 `.git`，新项目不继承模板历史；
 * - 其余：giget 压缩包，私有仓库按环境变量带 Token。
 */
async function fetchIntoStaging(resolved: ResolvedTemplate, stagingDir: string, useGitChannel: boolean): Promise<void> {
  if (resolved.kind === "local") {
    await loadingFn(() => copyLocalTemplate(resolved.absolutePath, stagingDir), "Copying local template...");
    return;
  }

  if (useGitChannel) {
    await loadingFn(async () => {
      cloneTemplateToDir(resolved.source, stagingDir);
      await removeGitMetadata(stagingDir);
    }, "Cloning template with git...");
    return;
  }

  /**
   * giget 按需加载：本地模板路径不必拉进 giget。
   * `dir` 指定解压目标；`force: true` 表示允许覆盖已存在文件；
   * `auth` 只在拿到 Token 时传，公开仓库不带上多余参数。
   */
  const auth = resolveTemplateAuth(resolved.source);
  const { downloadTemplate } = await import("giget");
  try {
    await loadingFn(
      () =>
        downloadTemplate(resolved.source, {
          dir: stagingDir,
          force: true,
          ...(auth.token ? { auth: auth.token } : {}),
        }),
      "Downloading template. Please wait...",
    );
  } catch (error) {
    /** giget 的报错可能带请求 URL，统一按 Token 值脱敏后再抛。 */
    throw new Error(redactSecrets(describeError(error), [auth.token, ...collectEnvSecrets(process.env)], process.env));
  }
}

/**
 * 用临时目录替换目标目录。
 *
 * - 目标不存在：直接 rename 进来。
 * - 目标存在：先把旧目录挪到同级备份名，再 rename 新目录进来；替换失败时尽量把
 *   备份挪回原位，保证旧数据不丢（Windows 下 rename 不能覆盖已存在目录，故必须
 *   分两步）。成功后删除备份。
 */
async function replaceTarget(stagingDir: string, targetDir: string, targetExists: boolean): Promise<void> {
  if (!targetExists) {
    await rename(stagingDir, targetDir);
    return;
  }

  const backupDir = await mkdtemp(join(dirname(targetDir), `.${basename(targetDir)}.backup-`));
  await rm(backupDir, { recursive: true, force: true });
  await rename(targetDir, backupDir);

  try {
    await rename(stagingDir, targetDir);
  } catch (error) {
    await rename(backupDir, targetDir).catch(() => {
      /* 还原失败时保留备份目录，宁可多留一份也不删数据 */
    });
    throw error;
  }

  await rm(backupDir, { recursive: true, force: true }).catch(() => {
    /* 替换已完成，备份清理失败只留下可手动删除的目录 */
  });
}

function buildRenderVars(projectName: string): {
  projectName: string;
  author: string;
  year: string;
} {
  return {
    projectName,
    author: process.env.npm_init_author_name ?? process.env.USER ?? process.env.USERNAME ?? "unknown",
    year: String(new Date().getFullYear()),
  };
}

/** 只把「用户在交互里按了取消」和真正的失败区分开。 */
function isUserCancelled(error: unknown): boolean {
  return error instanceof Error && error.message === "User cancelled";
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 校验 `--ref`，避免空白/控制字符/#/?/前导 `-` 等造成参数注入或歧义。 */
function validateRef(ref: string): void {
  if (!ref || ref !== ref.trim()) {
    throw new Error("--ref must not be empty or contain leading/trailing whitespace");
  }
  if (/[\s]/.test(ref)) {
    throw new Error("--ref must not contain whitespace");
  }
  if (Array.from(ref).some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f)) {
    throw new Error("--ref must not contain control characters");
  }
  if (ref.includes("#") || ref.includes("?")) {
    throw new Error("--ref must not contain '#' or '?'");
  }
  if (ref.startsWith("-")) {
    throw new Error("--ref must not start with '-'");
  }
}

/**
 * 用 npm 的包名规则校验目录名（同时也会变成 package.json 里的 `"name"`）。
 * warnings（老包名兼容提示）只提示，不算失败。
 */
function assertValidPackageName(name: string): boolean {
  const { validForNewPackages, errors, warnings } = validateNpmPackageName(name);

  if (validForNewPackages) {
    if (warnings?.length) {
      console.log(chalk.yellow(redactSecrets(`Package name warnings: ${warnings.join(", ")}`, collectEnvSecrets(process.env), process.env)));
    }
    return true;
  }

  console.error(chalk.red(redactSecrets(`Invalid npm package name: ${name}`, collectEnvSecrets(process.env), process.env)));
  if (errors?.length) {
    console.error(chalk.red(redactSecrets(errors.join("\n"), collectEnvSecrets(process.env), process.env)));
  }
  return false;
}

/**
 * 递归复制本地文件夹；源必须是目录，否则及早失败（避免 cp 出费解报错）。
 * 过滤 node_modules / .git / 构建产物，防止把模板机的环境脏数据带进新项目。
 */
export async function copyLocalTemplate(src: string, dest: string): Promise<void> {
  const st = await stat(src);
  if (!st.isDirectory()) {
    throw new Error(redactSecrets(`Local template is not a directory: ${src}`, collectEnvSecrets(process.env), process.env));
  }
  await cp(src, dest, {
    recursive: true,
    filter: (sourcePath) => !SKIP_DIR_NAMES.has(basename(sourcePath)),
  });
}

/**
 * 给用户一个新仓库：即便模板自带 .git（一般不会），再 init 也是无害的。
 * Windows / 精简环境可能没有 git：execSync 抛错则忽略，不打搅成功流程。
 */
function tryGitInit(projectRoot: string): void {
  try {
    execSync("git init", { cwd: projectRoot, stdio: "ignore" });
  } catch {
    /* no-op */
  }
}

/**
 * `--install`：用项目 package.json 里声明的包管理器装依赖。
 * 输出直接透传（用户要看到真实进度），失败则抛错。
 */
function runInstall(projectRoot: string): boolean {
  const { packageManager } = resolveProjectStartHint(projectRoot);
  const command = formatInstallCommand(packageManager);

  console.log(chalk.gray(`\r\nRunning ${command}...`));

  const result = spawnSync(packageManager, installArgs(packageManager), {
    cwd: projectRoot,
    stdio: "inherit",
    shell: process.platform === "win32",
  });

  if (result.error) {
    throw new Error(redactSecrets(`Failed to run ${command}: ${result.error.message}`, collectEnvSecrets(process.env), process.env));
  }
  if (result.status !== 0) {
    throw new Error(`${command} exited with code ${String(result.status)}`);
  }
  return true;
}

/**
 * 末尾的人话指引：`cd` + 装依赖 + 启动。
 *
 * 启动命令取自生成目录里 package.json 的真实 `packageManager` 与 `scripts`
 * （dev > serve > start），装依赖用的是同一个包管理器；
 * `--install` 已经装过时不再重复打印安装命令。
 */
function printSuccessHints(projectRoot: string, projectName: string, installed: boolean): void {
  const { packageManager, script } = resolveProjectStartHint(projectRoot);

  console.log(`\r\n${symbol.success} Successfully created project ${chalk.cyan(projectName)}!`);
  console.log(`\r\n  ${chalk.gray("cd")} ${chalk.cyan(projectName)}`);
  if (!installed) {
    console.log(`  ${chalk.gray(formatInstallCommand(packageManager))}`);
  }
  if (script) {
    console.log(`  ${chalk.gray(formatScriptCommand(packageManager, script))}`);
  }
  console.log(`\r\nSee ${chalk.cyan(`${CLI_BIN_NAME} init --help`)} for more options.\r\n`);
}
