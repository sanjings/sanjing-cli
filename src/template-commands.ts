/**
 * `s-cli template ...` 子命令的实现。
 *
 * 分工：
 * - list：经 catalog 汇总（会刷新远端清单，失败只提示并回退）；
 * - add / remove / registry set|reset：只改本机 config.json；
 * - registry show：展示生效地址与缓存状态；
 * - registry sync：显式联网刷新缓存，失败直接报错（用户明确要求了这次同步）。
 */
import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import chalk from "chalk";

import type { CliAction, TemplateAddOptions } from "./commander.js";
import { printTemplateCatalog } from "./list.js";
import { collectEnvSecrets, redactSecrets } from "./utils/auth.js";
import { loadCatalog, printWarnings } from "./utils/catalog.js";
import { loadRegistryTemplates, readRegistryCache, resolveRegistryUrl } from "./utils/registry.js";
import { resolveTemplateSpec } from "./utils/template-resolve.js";
import { parseTemplateEntry } from "./utils/template-schema.js";
import { getRegistryCachePath, readUserConfig, REGISTRY_ENV, writeUserConfig } from "./utils/user-config.js";

/** index.ts 在非 init / doctor 分支统一调它，避免入口里堆一堆动态 import。 */
export async function runTemplateAction(
  action: Exclude<CliAction, { type: "init" } | { type: "doctor" }>,
): Promise<void> {
  switch (action.type) {
    case "list":
    case "template-list":
      return listTemplates(action.json === true);
    case "template-check":
      await checkTemplate(action.name, action.json === true);
      return;
    case "template-add":
      addTemplate(action.name, action.source, action.options);
      return;
    case "template-remove":
      removeTemplate(action.name);
      return;
    case "registry-set":
      setRegistry(action.url);
      return;
    case "registry-show":
      showRegistry();
      return;
    case "registry-reset":
      resetRegistry();
      return;
    case "registry-sync":
      return syncRegistry();
  }
}

/** `s-cli list` 与 `s-cli template list` 共用：展示完整可用清单。 */
export async function listTemplates(json = false): Promise<void> {
  const { templates, warnings } = await loadCatalog({ refreshRegistry: true });
  if (json) {
    const redacted = templates.map((item) => ({
      name: redactSecrets(item.name, collectEnvSecrets(process.env), process.env),
      source: redactSecrets(item.source, collectEnvSecrets(process.env), process.env),
      description: item.description ? redactSecrets(item.description, collectEnvSecrets(process.env), process.env) : undefined,
      tags: item.tags?.map((tag) => redactSecrets(tag, collectEnvSecrets(process.env), process.env)),
      origin: item.origin,
      aliases: item.aliases?.map((alias) => redactSecrets(alias, collectEnvSecrets(process.env), process.env)),
      protocol: item.protocol ? redactSecrets(item.protocol, collectEnvSecrets(process.env), process.env) : undefined,
    }));
    for (const warning of warnings) {
      console.error(chalk.yellow(`! ${redactSecrets(warning, collectEnvSecrets(process.env), process.env)}`));
    }
    console.log(JSON.stringify(redacted, null, 2));
    return;
  }
  printWarnings(warnings);
  printTemplateCatalog(templates);
}

interface TemplateCheckResult {
  label: string;
  status: "pass" | "warn" | "fail";
  detail: string;
}

function isLocalTemplatePath(input: string): boolean {
  if (input.startsWith(".")) return true;
  if (input.startsWith("/")) return true;
  if (/^[a-zA-Z]:[\\/]/.test(input)) return true;
  return false;
}

export async function checkTemplate(name?: string, json = false): Promise<{ ok: boolean; checks: TemplateCheckResult[] }> {
  const cwd = process.cwd();
  const registryResult = await loadRegistryTemplates({ refresh: true });
  const loaded = await loadCatalog({ refreshRegistry: false });
  const catalog = loaded.templates;
  const warnings = loaded.warnings;
  const checks: TemplateCheckResult[] = [];

  const push = (label: string, status: TemplateCheckResult["status"], detail: string): void => {
    checks.push({ label, status, detail });
  };

  const validateLocalDir = (dirPath: string, label: string): void => {
    if (!existsSync(dirPath)) {
      push(label, "fail", `directory does not exist: ${redactSecrets(dirPath, collectEnvSecrets(process.env), process.env)}`);
      return;
    }
    let stat;
    try {
      stat = statSync(dirPath);
    } catch (error) {
      push(label, "fail", `cannot stat directory: ${redactSecrets(describeError(error), collectEnvSecrets(process.env), process.env)}`);
      return;
    }
    if (!stat.isDirectory()) {
      push(label, "fail", `path is not a directory: ${redactSecrets(dirPath, collectEnvSecrets(process.env), process.env)}`);
      return;
    }
    const pkgPath = join(dirPath, "package.json");
    if (!existsSync(pkgPath)) {
      push(label, "fail", `missing package.json: ${redactSecrets(pkgPath, collectEnvSecrets(process.env), process.env)}`);
      return;
    }
    try {
      const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("package.json must contain a JSON object");
      }
    } catch (error) {
      push(label, "fail", `invalid package.json: ${redactSecrets(describeError(error), collectEnvSecrets(process.env), process.env)}`);
      return;
    }
    push(label, "pass", `directory and package.json OK (${redactSecrets(dirPath, collectEnvSecrets(process.env), process.env)})`);
  };

  if (name) {
    const matched = catalog.find((item) => item.name === name || item.aliases?.includes(name));
    let resolved;
    try {
      resolved = resolveTemplateSpec(matched ? matched.name : name, cwd, catalog);
    } catch (error) {
      push(name, "fail", redactSecrets(describeError(error), collectEnvSecrets(process.env), process.env));
      resolved = undefined;
    }

    if (resolved) {
      if (resolved.kind === "local") {
        validateLocalDir(resolved.absolutePath, name);
      } else {
        push(name, "pass", `remote template source resolved: ${redactSecrets(resolved.source, collectEnvSecrets(process.env), process.env)}`);
      }
    }
  } else {
    let localChecked = 0;
    try {
      const config = readUserConfig();
      for (const entry of config.templates) {
        localChecked += 1;
        if (isLocalTemplatePath(entry.source)) {
          validateLocalDir(resolve(cwd, entry.source), entry.name);
        } else {
          try {
            resolveTemplateSpec(entry.source, cwd, catalog);
            push(entry.name, "pass", `template source resolved: ${redactSecrets(entry.source, collectEnvSecrets(process.env), process.env)}`);
          } catch (error) {
            push(entry.name, "fail", redactSecrets(describeError(error), collectEnvSecrets(process.env), process.env));
          }
        }
      }
    } catch (error) {
      push("local config", "fail", redactSecrets(describeError(error), collectEnvSecrets(process.env), process.env));
    }

    const registryUrl = registryResult.url ?? resolveRegistryUrl();
    if (registryUrl) {
      if (registryResult.error) {
        push("registry", "fail", redactSecrets(registryResult.error, collectEnvSecrets(process.env), process.env));
      } else {
        push("registry", "pass", `remote registry reachable (${String(registryResult.templates.length)} template(s)): ${redactSecrets(registryUrl, collectEnvSecrets(process.env), process.env)}`);
      }
    } else {
      push("registry", "pass", "no remote registry configured");
    }

    if (localChecked === 0 && !registryUrl) {
      push("templates", "pass", "no local templates or registry to check");
    }
  }

  void warnings;
  const ok = checks.every((check) => check.status !== "fail");
  if (json) {
    console.log(JSON.stringify({ ok, checks }, null, 2));
  } else {
    console.log(chalk.cyan("Template check:"));
    for (const check of checks) {
      const badge = check.status === "pass" ? chalk.green("PASS") : check.status === "warn" ? chalk.yellow("WARN") : chalk.red("FAIL");
      console.log(`  ${badge} ${chalk.bold(check.label)}: ${check.detail}`);
    }
    console.log();
    const passCount = checks.filter((c) => c.status === "pass").length;
    const failCount = checks.filter((c) => c.status === "fail").length;
    console.log(`  Summary: ${String(passCount)} passed, ${String(failCount)} failed.`);
  }

  if (!ok) process.exitCode = 1;
  return { ok, checks };
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function addTemplate(name: string, source: string, options: TemplateAddOptions = {}): void {
  const entry = parseTemplateEntry({ name, source, description: options.description, tags: options.tags }, "template");
  const config = readUserConfig();
  const existingIndex = config.templates.findIndex((item) => item.name === entry.name);

  if (existingIndex >= 0) {
    config.templates[existingIndex] = entry;
    writeUserConfig(config);
    console.log(chalk.green(redactSecrets(`Updated template ${entry.name} (${entry.source}).`, collectEnvSecrets(process.env), process.env)));
    return;
  }

  config.templates.push(entry);
  writeUserConfig(config);
  console.log(chalk.green(redactSecrets(`Added template ${entry.name} (${entry.source}).`, collectEnvSecrets(process.env), process.env)));
}

export function removeTemplate(name: string): void {
  const config = readUserConfig();
  const remaining = config.templates.filter((item) => item.name !== name);

  if (remaining.length === config.templates.length) {
    throw new Error(redactSecrets(`Template not found in local config: ${name}`, collectEnvSecrets(process.env), process.env));
  }

  config.templates = remaining;
  writeUserConfig(config);
  console.log(chalk.green(redactSecrets(`Removed template ${name}.`, collectEnvSecrets(process.env), process.env)));
}

export function setRegistry(url: string): void {
  const normalized = normalizeRegistryUrl(url);
  const config = readUserConfig();
  config.registry.url = normalized;
  writeUserConfig(config);
  console.log(chalk.green(redactSecrets(`Registry URL set to ${normalized}.`, collectEnvSecrets(process.env), process.env)));
}

export function showRegistry(): void {
  const config = readUserConfig();
  const effective = resolveRegistryUrl();

  console.log(chalk.cyan("Template registry:\n"));
  console.log(`  URL:   ${effective ? chalk.green(redactSecrets(effective, collectEnvSecrets(process.env), process.env)) : chalk.gray("(not configured)")}`);

  if (process.env[REGISTRY_ENV]?.trim()) {
    console.log(chalk.gray(`  Note:  ${REGISTRY_ENV} is set and overrides the config file.`));
  }
  if (config.registry.url && effective !== config.registry.url) {
    console.log(chalk.gray(`  File:  ${redactSecrets(config.registry.url, collectEnvSecrets(process.env), process.env)}`));
  }

  const cache = readRegistryCache();
  if (cache) {
    console.log(`  Cache: ${cache.templates.length} template(s), fetched at ${cache.fetchedAt}`);
    if (effective && cache.url !== effective) {
      console.log(
        chalk.gray(`         cached from ${redactSecrets(cache.url, collectEnvSecrets(process.env), process.env)} (ignored until it matches the current URL)`),
      );
    }
  } else {
    console.log(`  Cache: ${chalk.gray("(empty)")}`);
  }

  console.log();
}

export function resetRegistry(): void {
  const config = readUserConfig();
  config.registry = {};
  writeUserConfig(config);
  rmSync(getRegistryCachePath(), { force: true });
  console.log(chalk.green("Registry URL reset and cached templates removed."));
}

export async function syncRegistry(): Promise<void> {
  const url = resolveRegistryUrl();
  if (!url) {
    throw new Error("No template registry configured. Set one with: s-cli template registry set <url>");
  }

  const result = await loadRegistryTemplates({ refresh: true });
  if (result.error) {
    throw new Error(redactSecrets(`Failed to sync template registry ${url}: ${result.error}`, collectEnvSecrets(process.env), process.env));
  }

  console.log(chalk.green(redactSecrets(`Synced ${result.templates.length} template(s) from ${url}.`, collectEnvSecrets(process.env), process.env)));
}

/** 只接受 http(s)：`file:`、`ftp:` 之类既不安全也没意义，早点拒绝比后面拉取失败清楚。 */
function normalizeRegistryUrl(url: string): string {
  const trimmed = url?.trim();
  if (!trimmed) {
    throw new Error("Registry URL is empty");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(redactSecrets(`Invalid registry URL: ${trimmed}`, collectEnvSecrets(process.env), process.env));
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(redactSecrets(`Invalid registry URL: ${trimmed} (expected http:// or https://)`, collectEnvSecrets(process.env), process.env));
  }

  return trimmed;
}
