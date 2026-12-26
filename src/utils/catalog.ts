import { createRedactor } from "./auth.js";
import { loadRegistryTemplates } from "./registry.js";
import { c, describeError } from "./shared.js";
import { readUserConfig, type TemplateEntry } from "./user-config.js";

export interface BuiltinTemplate {
  name: string;
  value: string;
  description?: string;
}
export type TemplateOrigin = "local" | "registry" | "builtin";
export interface CatalogTemplate extends TemplateEntry {
  origin: TemplateOrigin;
  aliases?: string[];
}
export const DEFAULT_TEMPLATES: BuiltinTemplate[] = [
  { name: "vue2-element", value: "vue2-template", description: "Vue 2 + Element UI template" },
  { name: "vue3-element-admin", value: "vue3-element-admin", description: "Vue 3 + Element Plus Admin template" },
  { name: "uni-ts", value: "uni-vscode-ts-template", description: "UniApp TypeScript template" },
];
export const builtinCatalog = (builtins: BuiltinTemplate[] = DEFAULT_TEMPLATES): CatalogTemplate[] =>
  builtins.map(({ name, value, description }) => ({
    name,
    source: `github:sanjings/${value}`,
    description,
    origin: "builtin",
    aliases: value === name ? undefined : [value],
  }));
export function buildCatalog(input: {
  local?: TemplateEntry[];
  registry?: TemplateEntry[];
  builtins?: BuiltinTemplate[];
}): CatalogTemplate[] {
  const seen = new Set<string>();
  const all: CatalogTemplate[] = [
    ...(input.local ?? []).map((x) => ({ ...x, origin: "local" as const })),
    ...(input.registry ?? []).map((x) => ({ ...x, origin: "registry" as const })),
    ...builtinCatalog(input.builtins),
  ];
  return all.filter((x) => !seen.has(x.name) && Boolean(seen.add(x.name)));
}
export async function loadCatalog(
  opts: { refreshRegistry?: boolean; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<{ templates: CatalogTemplate[]; warnings: string[] }> {
  const env = opts.env ?? process.env;
  const r = createRedactor([], env);
  const warnings: string[] = [];
  let local: TemplateEntry[] = [];
  try {
    local = readUserConfig(env).templates;
  } catch (e) {
    warnings.push(r(`Could not read local template config: ${describeError(e)}`));
  }
  const { refreshRegistry: refresh = false, fetchImpl, timeoutMs } = opts;
  const reg = await loadRegistryTemplates({ refresh, env, fetchImpl, timeoutMs });
  if (reg.error) {
    const fb = reg.from === "cache" ? "using the cached registry" : "using built-in templates only";
    warnings.push(r(`Could not load template registry ${reg.url ?? ""}: ${reg.error}; ${fb}.`));
  }
  return { templates: buildCatalog({ local, registry: reg.templates }), warnings };
}
export function printWarnings(warnings: string[]): void {
  const r = createRedactor([], process.env);
  for (const w of warnings) console.log(c("yellow", `! ${r(w)}`));
}
