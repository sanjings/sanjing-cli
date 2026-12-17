/**
 * `s-cli template ...` 子命令的实现。
 *
 * 分工：
 * - list：经 catalog 汇总（会刷新远端清单，失败只提示并回退）；
 * - add / remove / registry set|reset：只改本机 config.json；
 * - registry show：展示生效地址与缓存状态；
 * - registry sync：显式联网刷新缓存，失败直接报错（用户明确要求了这次同步）。
 */
import { rmSync } from "node:fs";

import chalk from "chalk";

import type { CliAction, TemplateAddOptions } from "./commander.js";
import { printTemplateCatalog } from "./list.js";
import { redactSecrets } from "./utils/auth.js";
import { loadCatalog, printWarnings } from "./utils/catalog.js";
import { loadRegistryTemplates, readRegistryCache, resolveRegistryUrl } from "./utils/registry.js";
import { parseTemplateEntry } from "./utils/template-schema.js";
import { getRegistryCachePath, readUserConfig, REGISTRY_ENV, writeUserConfig } from "./utils/user-config.js";

/** index.ts 在非 init / doctor 分支统一调它，避免入口里堆一堆动态 import。 */
export async function runTemplateAction(
  action: Exclude<CliAction, { type: "init" } | { type: "doctor" }>,
): Promise<void> {
  switch (action.type) {
    case "list":
    case "template-list":
      return listTemplates();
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
export async function listTemplates(): Promise<void> {
  const { templates, warnings } = await loadCatalog({ refreshRegistry: true });
  printWarnings(warnings);
  printTemplateCatalog(templates);
}

export function addTemplate(name: string, source: string, options: TemplateAddOptions = {}): void {
  const entry = parseTemplateEntry({ name, source, description: options.description, tags: options.tags }, "template");
  const config = readUserConfig();
  const existingIndex = config.templates.findIndex((item) => item.name === entry.name);

  if (existingIndex >= 0) {
    config.templates[existingIndex] = entry;
    writeUserConfig(config);
    console.log(chalk.green(redactSecrets(`Updated template ${entry.name} (${entry.source}).`)));
    return;
  }

  config.templates.push(entry);
  writeUserConfig(config);
  console.log(chalk.green(redactSecrets(`Added template ${entry.name} (${entry.source}).`)));
}

export function removeTemplate(name: string): void {
  const config = readUserConfig();
  const remaining = config.templates.filter((item) => item.name !== name);

  if (remaining.length === config.templates.length) {
    throw new Error(redactSecrets(`Template not found in local config: ${name}`));
  }

  config.templates = remaining;
  writeUserConfig(config);
  console.log(chalk.green(redactSecrets(`Removed template ${name}.`)));
}

export function setRegistry(url: string): void {
  const normalized = normalizeRegistryUrl(url);
  const config = readUserConfig();
  config.registry.url = normalized;
  writeUserConfig(config);
  console.log(chalk.green(redactSecrets(`Registry URL set to ${normalized}.`)));
}

export function showRegistry(): void {
  const config = readUserConfig();
  const effective = resolveRegistryUrl();

  console.log(chalk.cyan("Template registry:\n"));
  console.log(`  URL:   ${effective ? chalk.green(redactSecrets(effective)) : chalk.gray("(not configured)")}`);

  if (process.env[REGISTRY_ENV]?.trim()) {
    console.log(chalk.gray(`  Note:  ${REGISTRY_ENV} is set and overrides the config file.`));
  }
  if (config.registry.url && effective !== config.registry.url) {
    console.log(chalk.gray(`  File:  ${redactSecrets(config.registry.url)}`));
  }

  const cache = readRegistryCache();
  if (cache) {
    console.log(`  Cache: ${cache.templates.length} template(s), fetched at ${cache.fetchedAt}`);
    if (effective && cache.url !== effective) {
      console.log(
        chalk.gray(`         cached from ${redactSecrets(cache.url)} (ignored until it matches the current URL)`),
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
    throw new Error(redactSecrets(`Failed to sync template registry ${url}: ${result.error}`));
  }

  console.log(chalk.green(redactSecrets(`Synced ${result.templates.length} template(s) from ${url}.`)));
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
    throw new Error(redactSecrets(`Invalid registry URL: ${trimmed}`));
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(redactSecrets(`Invalid registry URL: ${trimmed} (expected http:// or https://)`));
  }

  return trimmed;
}
