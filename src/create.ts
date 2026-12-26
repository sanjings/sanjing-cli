import { execSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, rmdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";

import validateNpmPackageName from "validate-npm-package-name";

import type { InitOptions } from "./commander.js";
import { createRedactor, redactSecrets, resolveTemplateAuth } from "./utils/auth.js";
import { loadCatalog, printWarnings, type CatalogTemplate } from "./utils/catalog.js";
import { validateRef } from "./utils/git-clone.js";
import { rewritePackageJsonName } from "./utils/pkg-name.js";
import * as pmUtil from "./utils/pm.js";
import { copyAndRenderDir, renderTemplatePlaceholders, type RenderVars } from "./utils/render.js";
import { c, CLI_BIN_NAME, describeError, SYM } from "./utils/shared.js";
import { resolveTemplateSpec, type ResolvedTemplate } from "./utils/template-resolve.js";

export const copyLocalTemplate = (src: string, dest: string): Promise<void> => copyAndRenderDir(src, dest);
export async function createProject(projectName: string | undefined, options: InitOptions): Promise<void> {
  const r = createRedactor([], process.env);
  let [name, targetDir, exists, templateInput]: [string, string, boolean, string] = ["", "", false, ""];
  let catalog: CatalogTemplate[] = [];
  try {
    if (projectName?.trim()) name = projectName.trim();
    else {
      const { projectNamePrompt } = await import("./prompt.js");
      name = await projectNamePrompt((v) => {
        const res = validateNpmPackageName(v);
        return res.validForNewPackages ? "" : res.errors?.join(", ") || "Invalid npm package name";
      });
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
      if (!options.force && !options.dryRun && !(await (await import("./prompt.js")).overwritePrompt())) {
        return console.log(c("yellow", "\nOperation cancelled."));
      }
    }
    const loaded = await loadCatalog({ refreshRegistry: options.dryRun ? false : !options.template });
    catalog = loaded.templates;
    if (!options.dryRun) printWarnings(loaded.warnings);
    templateInput =
      options.template !== undefined
        ? options.template.trim()
        : await (await import("./prompt.js")).templatePrompt(catalog);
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
  if (options.dryRun) {
    const pm =
      resolved.kind === "local"
        ? pmUtil.resolveProjectStartHint(resolved.absolutePath).packageManager
        : pmUtil.detectPackageManager(process.env);
    const src = r(resolved.kind === "remote" ? resolved.source : resolved.absolutePath);
    const plan = {
      dryRun: true,
      projectName: r(name),
      catalogSource: "local config + cached registry + built-in templates (no network refresh in dry-run)",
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
    };
    if (options.json) return console.log(JSON.stringify(plan, null, 2));
    return console.log(
      `${c("cyan", "Dry run (no files will be created):")}\n  Catalog source:  local config + cached registry + built-in (no network refresh)\n  Project name:     ${c("green", plan.projectName)}\n  Template input:   ${plan.templateInput}\n  Resolved source:  ${src}\n  Target directory: ${plan.targetDir}\n  Overwrite status: ${plan.overwriteStatus}\n  Download channel: ${plan.downloadChannel}\n  Package manager:  ${pm}`,
    );
  }
  const parent = dirname(targetDir);
  const madeParent = !existsSync(parent);
  if (madeParent) await mkdir(parent, { recursive: true });
  const staging = await mkdtemp(join(parent, `.${basename(targetDir)}.staging-`));
  let committed = false;
  const vars: RenderVars = {
    projectName: name,
    author: process.env.npm_init_author_name ?? process.env.USER ?? process.env.USERNAME ?? "unknown",
    year: String(new Date().getFullYear()),
  };
  try {
    await stageTemplate(resolved, staging, useGit, vars, name);
    if (!exists) await rename(staging, targetDir);
    else {
      const backup = join(parent, `.${basename(targetDir)}.backup-${randomBytes(6).toString("hex")}`);
      await rename(targetDir, backup);
      try {
        await rename(staging, targetDir);
      } catch (e) {
        await rename(backup, targetDir).catch(() => {});
        throw e;
      }
      await rm(backup, { recursive: true, force: true }).catch(() => {});
    }
    committed = true;
  } finally {
    if (!committed) {
      await rm(staging, { recursive: true, force: true }).catch(() => {});
      if (madeParent) await rmdir(parent).catch(() => {});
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
    if (res.error) throw new Error(r(`Failed to run ${cmd}: ${res.error.message}`));
    if (res.status !== 0) throw new Error(`${cmd} exited with code ${String(res.status)}`);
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
    try {
      const dl = { dir: staging, force: true, ...(auth.token ? { auth: auth.token } : {}) };
      await loadingFn(() => downloadTemplate(res.source, dl), "Downloading template. Please wait...");
    } catch (e) {
      throw new Error(redactSecrets(describeError(e), [auth.token], process.env));
    }
  }
  rewritePackageJsonName(staging, name);
  await renderTemplatePlaceholders(staging, vars);
}
