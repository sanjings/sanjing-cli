import { execSync, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

import type { DownloadTemplateOptions, TemplateProvider } from "giget";
import validateNpmPackageName from "validate-npm-package-name";

import type { InitOptions } from "./commander.js";
import { createRedactor, redactSecrets, resolveTemplateAuth } from "./utils/auth.js";
import { loadCatalog, printWarnings, type CatalogTemplate } from "./utils/catalog.js";
import { validateRef } from "./utils/git-clone.js";
import { rewritePackageJsonName } from "./utils/pkg-name.js";
import * as pmUtil from "./utils/pm.js";
import {
  gigetCacheDirectory,
  inspectOfflineCache,
  promoteVerifiedCache,
  resolveSourceIdentity,
  verifyTarballIntegrity,
} from "./utils/offline-cache.js";
import { getRegistryCacheAge } from "./utils/registry.js";
import { copyAndRenderDir, renderTemplatePlaceholders, type RenderVars } from "./utils/render.js";
import { c, CLI_BIN_NAME, describeError, SYM } from "./utils/shared.js";
import { resolveTemplateSpec, type ResolvedTemplate } from "./utils/template-resolve.js";

/** 离线模式下替换 giget 的 http/https provider，避免其解析阶段发 HEAD 请求。
 *  用完整 URL 的稳定哈希作为身份，避免仅凭 basename + URL 前缀撞包；
 *  元数据里保留来源 URL，便于缓存精确匹配。此 provider 不发起任何网络请求。 */
export const offlineHttpProvider: TemplateProvider = (input) => {
  const url = new URL(input);
  const name = basename(url.pathname) || "template";
  const identity = createHash("sha256").update(url.href).digest("hex");
  return {
    name: `${name}-${identity.slice(0, 12)}`,
    version: identity,
    subdir: "",
    tar: url.href,
    defaultDir: name,
    url: url.href,
  };
};
export const copyLocalTemplate = (src: string, dest: string): Promise<void> => copyAndRenderDir(src, dest);

export const RETRYABLE_RM_CODES = new Set(["EBUSY", "EPERM", "ENOTEMPTY", "EMFILE", "ENFILE"]);

export async function removeTempCacheDir(
  dir: string,
  rmImpl: (
    path: string,
    options?: { recursive?: boolean; force?: boolean; maxRetries?: number; retryDelay?: number },
  ) => Promise<void> = rm,
  opts: { attempts?: number; delayMs?: number } = { attempts: 6, delayMs: 25 },
): Promise<void> {
  const attempts = opts?.attempts ?? 6;
  const delayMs = opts?.delayMs ?? 25;
  for (let i = 0; i < attempts; i++) {
    try {
      await rmImpl(dir, { recursive: true, force: true, maxRetries: 2, retryDelay: 15 });
      return;
    } catch (e) {
      const code = (e as { code?: string } | null | undefined)?.code;
      if (code && RETRYABLE_RM_CODES.has(code) && i < attempts - 1) {
        await new Promise<void>((resolve) => setTimeout(resolve, delayMs * (i + 1)));
        continue;
      }
      return;
    }
  }
}

export async function createProject(projectName: string | undefined, options: InitOptions): Promise<void> {
  const r = createRedactor([], process.env);
  if (options.offline) {
    if (options.cloneWithGit)
      throw new Error(r("--offline cannot be combined with --git; git templates are not cached for offline use."));
    if (options.install)
      throw new Error(r("--offline cannot be combined with --install; dependency installation requires network access."));
  }
  let [name, targetDir, exists, templateInput]: [string, string, boolean, string] = ["", "", false, ""];
  let catalog: CatalogTemplate[] = [];
  try {
    if (projectName?.trim()) name = projectName.trim();
    else if (process.stdin.isTTY) {
      const { projectNamePrompt } = await import("./prompt.js");
      name = await projectNamePrompt((v) => {
        const res = validateNpmPackageName(v);
        return res.validForNewPackages ? "" : res.errors?.join(", ") || "Invalid npm package name";
      });
    } else {
      throw new Error(r("Project name is required in non-interactive mode. Pass it as the first argument."));
    }
    const check = validateNpmPackageName(name);
    if (!check.validForNewPackages) {
      console.error(c("red", r(`Invalid npm package name: ${name}`)));
      if (check.errors?.length) console.error(c("red", r(check.errors.join("\n"))));
      throw new Error("Invalid project name");
    }
    if (check.warnings?.length) console.log(c("yellow", r(`Package name warnings: ${check.warnings.join(", ")}`)));
    targetDir = join(process.cwd(), name);
    exists = existsSync(targetDir);
    if (exists) {
      if (!statSync(targetDir).isDirectory())
        throw new Error(r(`Target path ${targetDir} exists but is not a directory`));
      if (!options.force && !options.dryRun) {
        if (!process.stdin.isTTY) {
          throw new Error(r(`Target directory ${targetDir} already exists. Use -f to overwrite.`));
        }
        if (!(await (await import("./prompt.js")).overwritePrompt())) {
          return console.log(c("yellow", "\nOperation cancelled."));
        }
      }
    }
    const loaded = await loadCatalog({ refreshRegistry: options.dryRun || options.offline ? false : !options.template });
    catalog = loaded.templates;
    if (!options.dryRun) {
      if (options.offline) {
        const cacheAge = getRegistryCacheAge();
        const ageText = cacheAge ? `${cacheAge.age} (cached at ${cacheAge.fetchedAt})` : "not available";
        console.log(c("gray", r(`Offline mode: no network access. Registry cache: ${ageText}`)));
      }
      printWarnings(loaded.warnings);
    }
    if (options.template !== undefined) templateInput = options.template.trim();
    else if (process.stdin.isTTY)
      templateInput = await (await import("./prompt.js")).templatePrompt(catalog);
    else throw new Error(r("Template is required in non-interactive mode. Pass --template <source>."));
  } catch (e) {
    if (e instanceof Error && e.message === "User cancelled") return console.log(c("yellow", "\nOperation cancelled."));
    throw e;
  }
  let resolved = resolveTemplateSpec(templateInput, process.cwd(), catalog);
  if (options.ref !== undefined) {
    if (resolved.kind !== "remote") throw new Error("--ref can only be used with remote templates");
    validateRef(options.ref);
    resolved = { ...resolved, source: `${resolved.source.replace(/#[^#]*$/, "")}#${options.ref}` };
  }
  const useGit = resolved.kind === "remote" && (options.cloneWithGit === true || resolved.protocol === "git");
  if (options.offline && useGit) {
    throw new Error(
      r("--offline cannot be used with git-protocol templates; git templates are not cached for offline use."),
    );
  }
  if (options.offline && resolved.kind === "remote" && /^https?:/i.test(resolved.source)) {
    throw new Error(
      r(
        "--offline cannot be used with raw HTTP(S) template URLs; they cannot be mapped to the offline cache reliably. Run once online, or use a hosted template (github:/gitlab:/...) or a local path.",
      ),
    );
  }
  if (options.dryRun) {
    const pm =
      resolved.kind === "local"
        ? pmUtil.resolveProjectStartHint(resolved.absolutePath).packageManager
        : pmUtil.detectPackageManager(process.env);
    const src = r(resolved.kind === "remote" ? resolved.source : resolved.absolutePath);
    const cacheAge = options.offline ? getRegistryCacheAge() : undefined;
    const plan = {
      dryRun: true,
      projectName: r(name),
      catalogSource: options.offline
        ? "local config + cached registry + built-in templates (offline mode, no network access)"
        : "local config + cached registry + built-in templates (no network refresh in dry-run)",
      templateInput: r(templateInput),
      resolvedTemplate: {
        kind: resolved.kind,
        source: src,
        protocol: resolved.kind === "remote" ? resolved.protocol : undefined,
      },
      targetDir: r(targetDir),
      overwriteStatus: exists ? "target exists (directory)" : "target does not exist",
      force: options.force === true,
      downloadChannel: useGit ? "git" : "giget",
      packageManager: pm,
      ...(options.offline
        ? {
            offline: true,
            registryCacheAge: cacheAge?.age ?? null,
            registryCacheFetchedAt: cacheAge?.fetchedAt ?? null,
          }
        : {}),
    };
    if (options.json) return console.log(JSON.stringify(plan, null, 2));
    const offlineInfo = options.offline
      ? `\n  Offline mode:     enabled (no network access)\n  Registry cache:   ${cacheAge ? `${cacheAge.age} (${cacheAge.fetchedAt})` : "not available"}`
      : "";
    return console.log(
      `${c("cyan", "Dry run (no files will be created):")}\n  Catalog source:  local config + cached registry + built-in${options.offline ? " (offline, no network)" : " (no network refresh)"}\n  Project name:     ${c("green", plan.projectName)}\n  Template input:   ${plan.templateInput}\n  Resolved source:  ${src}\n  Target directory: ${plan.targetDir}\n  Overwrite status: ${plan.overwriteStatus}\n  Download channel: ${plan.downloadChannel}\n  Package manager:  ${pm}${offlineInfo}`,
    );
  }
  if (options.offline && resolved.kind === "remote") {
    const cache = inspectOfflineCache(resolved.source);
    if (cache.status === "unmappable") {
      throw new Error(
        r(
          `--offline cannot reliably map template source ${resolved.source} to giget's cache (${cache.reason}). Use a hosted template source (github:/gitlab:/bitbucket:/sourcehut: like github:owner/repo#ref), pass a local template path with -t, or run without --offline.`,
        ),
      );
    }
    if (cache.status === "unsafe-ref") {
      throw new Error(
        r(
          `--offline cannot safely map ref "${cache.ref}" to a cache file because it is not a plain relative ref without "."/".." segments. Use a branch/tag ref without relative path segments, pass a local template path with -t, or run without --offline.`,
        ),
      );
    }
    if (cache.status === "missing") {
      throw new Error(
        r(
          `No cached template found for ${resolved.source} (offline mode). Run without --offline to download it, or pass a local template path with -t.`,
        ),
      );
    }
    if (cache.status === "ambiguous") {
      const examples = [
        ...new Set([
          resolved.source,
          ...cache.candidates.slice(0, 3).map((c) => `${cache.provider}:${c}#${cache.ref}`),
        ]),
      ];
      throw new Error(
        r(
          `Cannot verify which template source the offline cache entry "${cache.cacheKey}" belongs to: giget's cache key is shared by multiple sources (${examples.join(", ")}). Refusing to write ${targetDir}${options.force ? " even with --force" : ""}. Run without --offline to download the template directly, or pass a local template path with -t.`,
        ),
      );
    }
    if (cache.status === "unverified") {
      throw new Error(
        r(
          `Cannot verify cached template for ${resolved.source} (offline mode): ${cache.reason}. Cache entry "${cache.cacheKey}" is not verified. Run without --offline to download the template directly, or pass a local template path with -t.`,
        ),
      );
    }
  }
  const parent = dirname(targetDir);
  const madeParent = !existsSync(parent);
  if (madeParent) await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, `.${basename(targetDir)}.staging-`));
  let committed = false;
  let stagedTargetPlaced = false;
  let backupPath: string | undefined;
  let interruptedCode: number | undefined;
  let cleanupPromise: Promise<void> | undefined;
  let activeTempCacheDir: string | undefined;
  /** 串行化目录改动：信号清理与主流程的 rename/rm 不并发操作同一目录。 */
  let dirQueue: Promise<void> = Promise.resolve();
  const runExclusive = <T>(task: () => Promise<T>): Promise<T> => {
    const run = dirQueue.then(task, task);
    dirQueue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  };
  const assertActive = (): void => {
    if (interruptedCode !== undefined) throw new Error("Interrupted");
  };
  const restoreBackup = async (): Promise<void> => {
    if (!backupPath || !existsSync(backupPath)) return;
    if (existsSync(targetDir)) {
      if (!stagedTargetPlaced) {
        console.error(c("red", r(`Failed to restore original directory. Backup retained at: ${backupPath}`)));
        return;
      }
      await rm(targetDir, { recursive: true, force: true }).catch(() => {});
      if (existsSync(targetDir)) {
        console.error(c("red", r(`Failed to restore original directory. Backup retained at: ${backupPath}`)));
        return;
      }
    }
    try {
      await rename(backupPath, targetDir);
      backupPath = undefined;
    } catch {
      console.error(c("red", r(`Failed to restore original directory. Backup retained at: ${backupPath}`)));
    }
  };
  const cleanupTemp = (): Promise<void> => {
    if (cleanupPromise) return cleanupPromise;
    cleanupPromise = runExclusive(async () => {
      if (activeTempCacheDir) {
        const dir = activeTempCacheDir;
        activeTempCacheDir = undefined;
        await removeTempCacheDir(dir);
      }
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      await restoreBackup();
      if (madeParent) await rmdir(parent).catch(() => {});
    });
    return cleanupPromise;
  };
  const requestShutdown = (code: number): void => {
    if (interruptedCode !== undefined) return;
    interruptedCode = code;
    void cleanupTemp().finally(() => process.exit(code));
  };
  const onSigint = (): void => requestShutdown(130);
  const onSigterm = (): void => requestShutdown(143);
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  const vars: RenderVars = {
    projectName: name,
    author: process.env.npm_init_author_name ?? process.env.USER ?? process.env.USERNAME ?? "unknown",
    year: String(new Date().getFullYear()),
  };
  try {
    await stageTemplate(resolved, staging, useGit, vars, name, options.offline === true, r, (dir) => {
      activeTempCacheDir = dir;
    });
    assertActive();
    if (!exists) {
      await runExclusive(async () => {
        assertActive();
        await rename(staging, targetDir);
        stagedTargetPlaced = true;
      });
    } else {
      const backup = join(parent, `.${basename(targetDir)}.backup-${randomBytes(6).toString("hex")}`);
      await runExclusive(async () => {
        assertActive();
        backupPath = backup;
        await rename(targetDir, backup);
      });
      await runExclusive(async () => {
        assertActive();
        await rename(staging, targetDir);
        stagedTargetPlaced = true;
      });
      await runExclusive(async () => {
        assertActive();
        if (backupPath && existsSync(backupPath)) await rm(backupPath, { recursive: true, force: true }).catch(() => {});
        backupPath = undefined;
      });
    }
    committed = true;
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    if (!committed) {
      await cleanupTemp();
    }
  }
  if (options.skipGitInit !== true) {
    try {
      execSync("git init", { cwd: targetDir, stdio: "ignore" });
    } catch {
      /* no-op */
    }
  }
  const { packageManager: pm, script } = pmUtil.resolveProjectStartHint(targetDir);
  if (options.install) {
    const cmd = pmUtil.formatInstallCommand(pm);
    console.log(c("gray", `\r\nRunning ${cmd}...`));
    const res = spawnSync(pm, pmUtil.installArgs(pm), {
      cwd: targetDir,
      stdio: "inherit",
      shell: process.platform === "win32",
    });
    if (res.error) {
      console.error(c("red", r(`Installation failed. Project kept at ${targetDir}. Retry: ${cmd}`)));
      throw new Error(r(`Failed to run ${cmd}: ${res.error.message}`));
    }
    if (res.status !== 0) {
      console.error(c("red", r(`Installation failed. Project kept at ${targetDir}. Retry: ${cmd}`)));
      throw new Error(`${cmd} exited with code ${String(res.status)}`);
    }
  }
  const next = [
    ...(options.install ? [] : [`  ${c("gray", pmUtil.formatInstallCommand(pm))}`]),
    ...(script ? [`  ${c("gray", pmUtil.formatScriptCommand(pm, script))}`] : []),
  ];
  console.log(
    `\r\n${c("green", SYM.ok)} Successfully created project ${c("cyan", name)}!\r\n\r\n  ${c("gray", "cd")} ${c("cyan", name)}${next.length ? `\n${next.join("\n")}` : ""}\r\n\r\nSee ${c("cyan", `${CLI_BIN_NAME} init --help`)} for more options.\r\n`,
  );
}
async function stageTemplate(
  res: ResolvedTemplate,
  staging: string,
  useGit: boolean,
  vars: RenderVars,
  name: string,
  offline: boolean,
  r: (text: string) => string,
  onTempCacheDir?: (dir: string | undefined) => void,
): Promise<void> {
  const { loadingFn } = await import("./utils/loading.js");
  if (res.kind === "local") {
    return loadingFn(
      () => copyAndRenderDir(res.absolutePath, staging, { vars, packageName: name }),
      "Copying local template...",
    );
  }
  if (useGit) {
    const { cloneTemplateToDir, removeGitMetadata } = await import("./utils/git-clone.js");
    await loadingFn(async () => {
      cloneTemplateToDir(res.source, staging);
      await removeGitMetadata(staging);
    }, "Cloning template with git...");
  } else {
    const auth = resolveTemplateAuth(res.source);
    const { downloadTemplate } = await import("giget");
    const HOSTED_PROVIDERS = new Set(["github", "gh", "gitlab", "bitbucket", "sourcehut"]);
    const protoMatch = res.source.match(/^([\w-.]+):/);
    const providerName = protoMatch ? protoMatch[1] : "github";
    const isHosted = HOSTED_PROVIDERS.has(providerName);

    type HostedTemplateInfo = {
      name: string;
      version?: string;
      subdir?: string;
      tar: string;
      url?: string;
      defaultDir?: string;
      headers?: Record<string, string | undefined>;
    };
    let isolatedTemplateName = "";
    const makeHostedProvider = (base: (this: void, input: string, options: { auth?: string }) => HostedTemplateInfo) => {
      return (input: string, options: { auth?: string }) => {
        const info = base(input, options);
        return { ...info, name: isolatedTemplateName, version: "dl", defaultDir: info.defaultDir ?? info.name };
      };
    };
    const githubBase = (input: string, options: { auth?: string }) => {
      const parsed = parseGitUri(input);
      const githubAPIURL = process.env.GIGET_GITHUB_URL || "https://api.github.com";
      return {
        name: parsed.repo.replace("/", "-"),
        version: parsed.ref,
        subdir: parsed.subdir,
        headers: {
          Authorization: options.auth ? `Bearer ${options.auth}` : void 0,
          Accept: "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        url: `${githubAPIURL.replace("api.github.com", "github.com")}/${parsed.repo}/tree/${parsed.ref}${parsed.subdir}`,
        tar: `${githubAPIURL}/repos/${parsed.repo}/tarball/${parsed.ref}`,
      };
    };
    const gitlabBase = (input: string, options: { auth?: string }) => {
      const parsed = parseGitUri(input);
      const gitlab2 = process.env.GIGET_GITLAB_URL || "https://gitlab.com";
      return {
        name: parsed.repo.replace("/", "-"),
        version: parsed.ref,
        subdir: parsed.subdir,
        headers: {
          authorization: options.auth ? `Bearer ${options.auth}` : void 0,
          "sec-fetch-mode": "same-origin",
        },
        url: `${gitlab2}/${parsed.repo}/tree/${parsed.ref}${parsed.subdir}`,
        tar: `${gitlab2}/${parsed.repo}/-/archive/${parsed.ref}.tar.gz`,
      };
    };
    const bitbucketBase = (input: string, options: { auth?: string }) => {
      const parsed = parseGitUri(input);
      return {
        name: parsed.repo.replace("/", "-"),
        version: parsed.ref,
        subdir: parsed.subdir,
        headers: { authorization: options.auth ? `Bearer ${options.auth}` : void 0 },
        url: `https://bitbucket.com/${parsed.repo}/src/${parsed.ref}${parsed.subdir}`,
        tar: `https://bitbucket.org/${parsed.repo}/get/${parsed.ref}.tar.gz`,
      };
    };
    const sourcehutBase = (input: string, options: { auth?: string }) => {
      const parsed = parseGitUri(input);
      return {
        name: parsed.repo.replace("/", "-"),
        version: parsed.ref,
        subdir: parsed.subdir,
        headers: { authorization: options.auth ? `Bearer ${options.auth}` : void 0 },
        url: `https://git.sr.ht/~${parsed.repo}/tree/${parsed.ref}/item${parsed.subdir}`,
        tar: `https://git.sr.ht/~${parsed.repo}/archive/${parsed.ref}.tar.gz`,
      };
    };
    const parseGitUri = (input: string) => {
      const match = input.match(/^([\w.-]+\/[\w.-]+)([^#]+)?(#[\w./@-]+)?$/);
      const repo = match ? match[1] : input;
      const subdir = match && match[2] ? match[2] : "/";
      const ref = match && match[3] ? match[3].slice(1) : "main";
      return { repo, subdir, ref };
    };
    const baseMap: Record<string, (input: string, options: { auth?: string }) => HostedTemplateInfo> = {
      github: githubBase,
      gh: githubBase,
      gitlab: gitlabBase,
      bitbucket: bitbucketBase,
      sourcehut: sourcehutBase,
    };

    // Precompute isolated cache dir before try (only !offline && isHosted)
    let isolatedCacheDir: string | undefined;
    let isolatedTarPath: string | undefined;
    if (!offline && isHosted) {
      isolatedTemplateName = `scli-tmp-${randomBytes(8).toString("hex")}`;
      isolatedCacheDir = resolve(gigetCacheDirectory(), providerName, isolatedTemplateName);
      isolatedTarPath = resolve(isolatedCacheDir, "dl.tar.gz");
      onTempCacheDir?.(isolatedCacheDir);
    }

    const providers = !offline && isHosted
      ? Object.fromEntries(
          Object.keys(baseMap).map((key) => [key, makeHostedProvider(baseMap[key])]),
        )
      : undefined;

    try {
      const dl: DownloadTemplateOptions = {
        dir: staging,
        force: true,
        ...(offline ? { offline: true, registry: false } : {}),
        ...(providers ? { providers } : {}),
        ...(auth.token ? { auth: auth.token } : {}),
      };
      await loadingFn(
        () => downloadTemplate(res.source, dl),
        offline ? "Restoring cached template. Please wait..." : "Downloading template. Please wait...",
      );
      if (!offline && isHosted) {
        const identity = resolveSourceIdentity(res.source);
        if (!("cachePath" in identity)) {
          throw new Error(redactSecrets(describeError(new Error("cannot resolve template source identity")), [auth.token], process.env));
        }
        const tarPath = isolatedTarPath!;
        verifyTarballIntegrity(tarPath);
        const buffer = readFileSync(tarPath);
        const hash = createHash("sha256").update(buffer).digest("hex");
        const size = statSync(tarPath).size;
        const persistentIdentity = { ...identity, cachePath: resolve(gigetCacheDirectory(), ...identity.relativePath.split("/")) };
        promoteVerifiedCache(tarPath, persistentIdentity, hash, size);
      }
    } catch (e) {
      if (offline && e instanceof Error && /Tarball not found/i.test(e.message)) {
        const src = r(res.source);
        throw new Error(
          r(
            `No cached template found for ${src} (offline mode). Run without --offline to download it, or pass a local template path with -t.`,
          ),
        );
      }
      throw new Error(redactSecrets(describeError(e), [auth.token], process.env));
    } finally {
      if (isolatedCacheDir) {
        await removeTempCacheDir(isolatedCacheDir);
      }
      onTempCacheDir?.(undefined);
    }
  }
  rewritePackageJsonName(staging, name);
  await renderTemplatePlaceholders(staging, vars);
}
