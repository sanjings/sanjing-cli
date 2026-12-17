/**
 * 模板总目录（catalog）：把「本地自定义 / 远端清单 / 内置兜底」合成一份去重后的清单。
 *
 * 同名优先级：本地自定义 > 远端清单 > 内置。这样用户可以：
 * - 用 `s-cli template add` 覆盖某个内置模板的源；
 * - 或者用公司/团队清单里的同名条目替换内置，而不必改源码。
 */
import chalk from "chalk";

import { DEFAULT_TEMPLATES, type BuiltinTemplate } from "../templates.js";
import { redactSecrets } from "./auth.js";
import { loadRegistryTemplates } from "./registry.js";
import type { TemplateEntry } from "./template-schema.js";
import { readUserConfig } from "./user-config.js";

export type TemplateOrigin = "local" | "registry" | "builtin";

export interface CatalogTemplate {
  name: string;
  /** giget 源（`github:`、`gitlab:` 等）或本地路径；直接交给 resolveTemplateSpec 解析。 */
  source: string;
  description?: string;
  tags?: string[];
  origin: TemplateOrigin;
  /** 兼容旧用法：内置模板的仓库目录名（如 `vue2-template`）也能被 `-t` 命中。 */
  aliases?: string[];
  /**
   * 清单作者标注的拉取通道。目前只有 `git` 有特殊含义：
   * 命中该值的模板默认走 `git clone`，而不是 giget 压缩包。
   */
  protocol?: string;
}

/** 内置模板表 → 目录条目；source 固定拼 `github:sanjings/`，保持公开开源来源。 */
export function builtinCatalog(builtins: BuiltinTemplate[] = DEFAULT_TEMPLATES): CatalogTemplate[] {
  return builtins.map((item) => ({
    name: item.name,
    source: `github:sanjings/${item.value}`,
    description: item.description,
    origin: "builtin",
    aliases: item.value === item.name ? undefined : [item.value],
  }));
}

/** 按优先级合并三份清单，先出现的同名条目胜出。 */
export function buildCatalog(input: {
  local?: TemplateEntry[];
  registry?: TemplateEntry[];
  builtins?: BuiltinTemplate[];
}): CatalogTemplate[] {
  const entries: CatalogTemplate[] = [];
  const seen = new Set<string>();

  const push = (item: CatalogTemplate): void => {
    if (seen.has(item.name)) return;
    seen.add(item.name);
    entries.push(item);
  };

  for (const item of input.local ?? []) push({ ...item, origin: "local" });
  for (const item of input.registry ?? []) push({ ...item, origin: "registry" });
  for (const item of builtinCatalog(input.builtins)) push(item);

  return entries;
}

export interface LoadCatalogOptions {
  /** true = 联网刷新远端清单（list / 交互式 init）；false = 只读缓存（`-t` 显式指定时走这条，避免多等一次网络）。 */
  refreshRegistry?: boolean;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface LoadCatalogResult {
  templates: CatalogTemplate[];
  /** 需要提示给用户的问题（配置坏了、清单拉取失败已回退等）。 */
  warnings: string[];
}

/**
 * 组装当前可用的模板目录。任何一步失败都只产生 warning，不影响返回内置兜底，
 * 这样 `list` / `init` 在断网或配置写坏时仍然可用。
 */
export async function loadCatalog(options: LoadCatalogOptions = {}): Promise<LoadCatalogResult> {
  const env = options.env ?? process.env;
  const warnings: string[] = [];

  let local: TemplateEntry[] = [];
  try {
    local = readUserConfig(env).templates;
  } catch (error) {
    warnings.push(redactSecrets(`Could not read local template config: ${describeError(error)}`, [], env));
  }

  const registry = await loadRegistryTemplates({
    refresh: options.refreshRegistry ?? false,
    env,
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
  });

  if (registry.error) {
    const fallback = registry.from === "cache" ? "using the cached registry" : "using built-in templates only";
    warnings.push(
      redactSecrets(`Could not load template registry ${registry.url}: ${registry.error}; ${fallback}.`, [], env),
    );
  }

  return { templates: buildCatalog({ local, registry: registry.templates }), warnings };
}

export function printWarnings(warnings: string[]): void {
  for (const warning of warnings) {
    console.log(chalk.yellow(`! ${redactSecrets(warning)}`));
  }
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
