/**
 * 项目生成：从「选模板」到「目录可打开」的整条流水线。
 *
 * 依赖关系简图：commander 只负责传 projectName + InitOptions；本文件负责
 * 校验名 → 处理目标目录冲突 → 解析模板源（内置 / 远程 / 本地）→ 拉取或复制
 * → 改 package.json → 替换 {{占位符}} → 可选 git init → 打印下一步命令。
 *
 * 覆盖安全：目标目录已存在时，**不再先删旧目录**。模板先被拉取/复制到目标同级的
 * 临时目录，等拉取、package.json 改写、占位符渲染都成功后才原子替换目标目录；
 * 用户取消或任一步失败只会清掉临时目录，旧目录保持完整。
 */
import { execSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { cp, mkdtemp, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import chalk from "chalk";
import symbol from "log-symbols";
import validateNpmPackageName from "validate-npm-package-name";

import type { InitOptions } from "./commander.js";
import { CLI_BIN_NAME } from "./config.js";
import { overwritePrompt, templatePrompt } from "./prompt.js";
import type { CatalogTemplate } from "./utils/catalog.js";
import { loadCatalog, printWarnings } from "./utils/catalog.js";
import { loadingFn } from "./utils/loading.js";
import { detectPackageManager, formatDevCommand, formatInstallCommand } from "./utils/pm.js";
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
 */
export async function createProject(projectName: string, options: InitOptions): Promise<void> {
  const targetDir = join(process.cwd(), projectName);

  if (!assertValidPackageName(projectName)) {
    throw new Error("Invalid project name");
  }

  const targetExists = existsSync(targetDir);
  if (targetExists) {
    const stats = statSync(targetDir);
    if (!stats.isDirectory()) {
      throw new Error(`Target path ${targetDir} exists but is not a directory`);
    }

    if (!options.force) {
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
    const loaded = await loadCatalog({ refreshRegistry: !options.template });
    catalog = loaded.templates;
    printWarnings(loaded.warnings);

    templateInput = options.template?.trim() ?? (await templatePrompt(catalog));
  } catch (error) {
    if (isUserCancelled(error)) {
      console.log(chalk.yellow("\nOperation cancelled."));
      return;
    }
    throw error;
  }

  const resolved = resolveTemplateSpec(templateInput, process.cwd(), catalog);

  /**
   * 临时目录放在目标同级目录下：与目标同一个文件系统，替换时 rename 才能原子完成
   * （放 os.tmpdir() 在跨盘场景会 EXDEV）。名字以点开头，失败时 finally 清理。
   */
  const stagingDir = await mkdtemp(join(dirname(targetDir), `.${basename(targetDir)}.staging-`));
  let committed = false;

  try {
    await fetchIntoStaging(resolved, stagingDir);
    rewritePackageJsonName(stagingDir, projectName);

    await renderTemplatePlaceholders(stagingDir, buildRenderVars(projectName));

    await replaceTarget(stagingDir, targetDir, targetExists);
    committed = true;
  } finally {
    if (!committed) {
      await rm(stagingDir, { recursive: true, force: true }).catch(() => {
        /* 清理临时目录失败不影响错误本身 */
      });
    }
  }

  tryGitInit(targetDir);
  printSuccessHints(projectName);
}

/** 拉取或复制模板到临时目录；失败直接把原始错误抛给上层。 */
async function fetchIntoStaging(resolved: ResolvedTemplate, stagingDir: string): Promise<void> {
  if (resolved.kind === "local") {
    await loadingFn(() => copyLocalTemplate(resolved.absolutePath, stagingDir), "Copying local template...");
    return;
  }

  /**
   * giget 按需加载：本地模板路径不必拉进 giget。
   * `dir` 指定解压目标；`force: true` 表示允许覆盖已存在文件。
   */
  const { downloadTemplate } = await import("giget");
  await loadingFn(
    () =>
      downloadTemplate(resolved.source, {
        dir: stagingDir,
        force: true,
      }),
    "Downloading template. Please wait...",
  );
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

/**
 * 用 npm 的包名规则校验目录名（同时也会变成 package.json 里的 `"name"`）。
 *
 * `validate-npm-package-name` 返回三类结果：完全合法、完全不合法、老包名兼容（Legacy）。
 * 这里只关心「新开仓库」场景，因此以 validForNewPackages 为准；warnings 仅提示。
 */
function assertValidPackageName(name: string): boolean {
  const { validForNewPackages, errors, warnings } = validateNpmPackageName(name);

  if (validForNewPackages) {
    if (warnings?.length) {
      console.log(chalk.yellow(`Package name warnings: ${warnings.join(", ")}`));
    }
    return true;
  }

  console.error(chalk.red(`Invalid npm package name: ${name}`));
  if (errors?.length) {
    console.error(chalk.red(errors.join("\n")));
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
    throw new Error(`Local template is not a directory: ${src}`);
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
 * 末尾的人话指引：`cd` + 装依赖 + 跑 dev。
 * 安装命令随 detectPackageManager() 变化，避免 pnpm 用户看到一堆 npm 用语。
 */
function printSuccessHints(projectName: string): void {
  const pm = detectPackageManager();
  console.log(`\r\n${symbol.success} Successfully created project ${chalk.cyan(projectName)}!`);
  console.log(`\r\n  ${chalk.gray("cd")} ${chalk.cyan(projectName)}`);
  console.log(`  ${chalk.gray(formatInstallCommand(pm))}`);
  console.log(`  ${chalk.gray(formatDevCommand(pm))}`);
  console.log(`\r\nSee ${chalk.cyan(`${CLI_BIN_NAME} init --help`)} for more options.\r\n`);
}
