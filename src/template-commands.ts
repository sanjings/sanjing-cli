import { existsSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";

import type { CliAction } from "./commander.js";
import { createRedactor } from "./utils/auth.js";
import { loadCatalog, printWarnings, type CatalogTemplate, type TemplateOrigin } from "./utils/catalog.js";
import {
  loadRegistryTemplates,
  normalizeRegistryUrl,
  readRegistryCache,
  resolveRegistryUrl,
} from "./utils/registry.js";
import { badge, c, describeError, isLocalTemplatePath, isPlainObject } from "./utils/shared.js";
import { resolveTemplateSpec } from "./utils/template-resolve.js";
import {
  getRegistryCachePath,
  parseTemplateEntry,
  readUserConfig,
  REGISTRY_ENV,
  writeUserConfig,
  type UserConfig,
} from "./utils/user-config.js";

const ORIGIN: Record<TemplateOrigin, string> = { local: "local", registry: "registry", builtin: "built-in" };
const SAFE_BARE_RE = /^[\w.-]+$/;
export interface TemplateCheckResult {
  label: string;
  status: "pass" | "warn" | "fail";
  detail: string;
}
export async function runTemplateAction(a: Exclude<CliAction, { type: "init" } | { type: "doctor" }>): Promise<void> {
  const r = createRedactor([], process.env);
  const mutate = (fn: (cfg: UserConfig) => string): void => {
    const cfg = readUserConfig();
    const msg = fn(cfg);
    writeUserConfig(cfg);
    console.log(c("green", r(msg)));
  };
  if (a.type === "list" || a.type === "template-list") {
    const { templates, warnings } = await loadCatalog({ refreshRegistry: true });
    if (a.json) {
      for (const w of warnings) console.error(c("yellow", `! ${r(w)}`));
      return console.log(
        JSON.stringify(templates, (k, v: unknown) => (k !== "origin" && typeof v === "string" ? r(v) : v), 2),
      );
    }
    printWarnings(warnings);
    const rows = templates.map((t) => {
      const tags = t.tags?.length ? c("magenta", ` [${r(t.tags.join(", "))}]`) : "";
      const desc = t.description ? c("gray", ` — ${r(t.description)}`) : "";
      return `  ${c("green", r(t.name))}  ${c("gray", `(${ORIGIN[t.origin]}: ${r(t.source)})`)}${tags}${desc}`;
    });
    return console.log(
      `${c("cyan", "Available templates:\n")}\n${rows.length ? rows.join("\n") : c("gray", "  No templates available.")}\n`,
    );
  }
  if (a.type === "template-check") return void (await checkTemplate(a.name, a.json === true));
  if (a.type === "template-add") {
    const e = parseTemplateEntry({ name: a.name, source: a.source, ...a.options }, "template");
    return mutate((cfg) => {
      const i = cfg.templates.findIndex((x) => x.name === e.name);
      if (i >= 0) cfg.templates[i] = e;
      else cfg.templates.push(e);
      return `${i >= 0 ? "Updated" : "Added"} template ${e.name} (${e.source}).`;
    });
  }
  if (a.type === "template-remove") {
    return mutate((cfg) => {
      const next = cfg.templates.filter((x) => x.name !== a.name);
      if (next.length === cfg.templates.length) throw new Error(r(`Template not found in local config: ${a.name}`));
      cfg.templates = next;
      return `Removed template ${a.name}.`;
    });
  }
  if (a.type === "registry-set") {
    const url = normalizeRegistryUrl(a.url);
    return mutate((cfg) => ((cfg.registry.url = url), `Registry URL set to ${url}.`));
  }
  if (a.type === "registry-reset") {
    return mutate(
      (cfg) => (
        (cfg.registry = {}),
        rmSync(getRegistryCachePath(), { force: true }),
        "Registry URL reset and cached templates removed."
      ),
    );
  }
  if (a.type === "registry-sync") {
    const url = resolveRegistryUrl();
    if (!url) throw new Error("No template registry configured. Set one with: s-cli template registry set <url>");
    const res = await loadRegistryTemplates({ refresh: true });
    if (res.error) throw new Error(r(`Failed to sync template registry ${url}: ${res.error}`));
    return console.log(c("green", r(`Synced ${String(res.templates.length)} template(s) from ${url}.`)));
  }
  const cfg = readUserConfig();
  const eff = resolveRegistryUrl();
  const cache = readRegistryCache();
  const out = [
    c("cyan", "Template registry:\n"),
    `  URL:   ${eff ? c("green", r(eff)) : c("gray", "(not configured)")}`,
  ];
  if (process.env[REGISTRY_ENV]?.trim())
    out.push(c("gray", `  Note:  ${REGISTRY_ENV} is set and overrides the config file.`));
  if (cfg.registry.url && eff !== cfg.registry.url) out.push(c("gray", `  File:  ${r(cfg.registry.url)}`));
  if (!cache) out.push(`  Cache: ${c("gray", "(empty)")}`);
  else {
    out.push(`  Cache: ${String(cache.templates.length)} template(s), fetched at ${cache.fetchedAt}`);
    if (eff && cache.url !== eff)
      out.push(c("gray", `         cached from ${r(cache.url)} (ignored until it matches the current URL)`));
  }
  console.log(`${out.join("\n")}\n`);
}
function localDirError(dir: string): string | undefined {
  if (!existsSync(dir)) return `directory does not exist: ${dir}`;
  try {
    if (!statSync(dir).isDirectory()) return `path is not a directory: ${dir}`;
  } catch (e) {
    return `cannot stat directory: ${describeError(e)}`;
  }
  const pkg = join(dir, "package.json");
  if (!existsSync(pkg)) return `missing package.json: ${pkg}`;
  try {
    if (!isPlainObject(JSON.parse(readFileSync(pkg, "utf8"))))
      throw new Error("package.json must contain a JSON object");
  } catch (e) {
    return `invalid package.json: ${describeError(e)}`;
  }
  return undefined;
}
export async function checkTemplate(
  name?: string,
  json = false,
): Promise<{ ok: boolean; checks: TemplateCheckResult[] }> {
  const cwd = process.cwd();
  const r = createRedactor([], process.env);
  const checks: TemplateCheckResult[] = [];
  const push = (label: string, status: TemplateCheckResult["status"], detail: string): void => {
    checks.push({ label: r(label), status, detail: r(detail) });
  };
  const checkOne = (spec: string, label: string, cat: CatalogTemplate[], allowBare: boolean): void => {
    try {
      const hit = cat.find((x) => x.name === spec || x.aliases?.includes(spec));
      const res = resolveTemplateSpec(hit ? hit.name : spec, cwd, cat);
      if (res.kind === "local") {
        const err = localDirError(res.absolutePath);
        return push(label, err ? "fail" : "pass", err ?? `directory and package.json OK (${res.absolutePath})`);
      }
      if (!allowBare && !hit && res.source === `github:sanjings/${spec.trim()}` && !SAFE_BARE_RE.test(spec.trim())) {
        return push(label, "fail", `invalid template spec: ${spec}`);
      }
      push(label, "pass", `remote template source resolved: ${res.source}`);
    } catch (e) {
      push(label, "fail", describeError(e));
    }
  };
  if (name) {
    const cat = isLocalTemplatePath(name) ? [] : (await loadCatalog({ refreshRegistry: true })).templates;
    checkOne(name, name, cat, false);
  } else {
    const reg = await loadRegistryTemplates({ refresh: true });
    const { templates: cat } = await loadCatalog({ refreshRegistry: false });
    let count = 0;
    try {
      for (const e of readUserConfig().templates) {
        count++;
        checkOne(e.source, e.name, cat, true);
      }
    } catch (e) {
      push("local config", "fail", describeError(e));
    }
    const url = reg.url ?? resolveRegistryUrl();
    if (!url) push("registry", "pass", "no remote registry configured");
    else if (reg.error) push("registry", "fail", reg.error);
    else push("registry", "pass", `remote registry reachable (${String(reg.templates.length)} template(s)): ${url}`);
    if (count === 0 && !url) push("templates", "pass", "no local templates or registry to check");
  }
  const ok = checks.every((x) => x.status !== "fail");
  if (json) console.log(JSON.stringify({ ok, checks }, null, 2));
  else {
    const pass = checks.filter((x) => x.status === "pass").length;
    const rows = checks.map((x) => `  ${badge(x.status)} ${c("bold", x.label)}: ${x.detail}`);
    console.log(
      `${c("cyan", "Template check:")}\n${rows.join("\n")}\n\n  Summary: ${String(pass)} passed, ${String(checks.length - pass)} failed.`,
    );
  }
  if (!ok) process.exitCode = 1;
  return { ok, checks };
}
