import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { describeError, isPlainObject, writeFileAtomicSync } from "./shared.js";

export const CONFIG_DIR_ENV = "SANJING_CLI_CONFIG_DIR";
export const REGISTRY_ENV = "SANJING_CLI_REGISTRY";
export interface TemplateEntry {
  name: string;
  source: string;
  description?: string;
  tags?: string[];
  protocol?: string;
}
export interface UserConfig {
  registry: { url?: string };
  templates: TemplateEntry[];
}
const reqStr = (v: unknown, w: string): string => {
  if (typeof v !== "string" || !v.trim()) throw new Error(`${w}: expected a non-empty string`);
  return v.trim();
};
const optStr = (v: unknown, w: string): string | undefined => {
  if (v == null) return undefined;
  if (typeof v !== "string") throw new Error(`${w}: expected a string`);
  return v.trim() || undefined;
};
export function parseTemplateEntry(raw: unknown, w: string): TemplateEntry {
  if (!isPlainObject(raw)) throw new Error(`${w}: expected an object`);
  const e: TemplateEntry = { name: reqStr(raw.name, `${w}.name`), source: reqStr(raw.source, `${w}.source`) };
  const desc = optStr(raw.description, `${w}.description`);
  const proto = optStr(raw.protocol, `${w}.protocol`);
  if (desc) e.description = desc;
  if (proto) e.protocol = proto;
  if (raw.tags != null) {
    if (!Array.isArray(raw.tags)) throw new Error(`${w}.tags: expected an array of strings`);
    const tags = raw.tags.map((item, i) => reqStr(item, `${w}.tags[${String(i)}]`));
    if (tags.length) e.tags = tags;
  }
  return e;
}
export function parseTemplateList(raw: unknown, w: string): TemplateEntry[] {
  if (!Array.isArray(raw)) throw new Error(`${w}: expected an array of templates`);
  const seen = new Set<string>();
  return raw.map((item, i) => {
    const e = parseTemplateEntry(item, `${w}[${String(i)}]`);
    if (seen.has(e.name)) throw new Error(`${w}: duplicate template name "${e.name}"`);
    seen.add(e.name);
    return e;
  });
}
export const parseRegistryDocument = (raw: unknown): TemplateEntry[] => {
  if (Array.isArray(raw)) return parseTemplateList(raw, "registry");
  if (isPlainObject(raw) && raw.templates !== undefined) return parseTemplateList(raw.templates, "registry: templates");
  throw new Error('registry: expected an object with a "templates" array, or a bare array');
};
export function getConfigDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = env[CONFIG_DIR_ENV]?.trim();
  if (override) return override;
  if (process.platform === "win32" && env.APPDATA?.trim()) return join(env.APPDATA.trim(), "sanjing-cli");
  return join(env.HOME?.trim() || env.USERPROFILE?.trim() || homedir(), ".sanjing-cli");
}
export const getConfigPath = (env: NodeJS.ProcessEnv = process.env): string => join(getConfigDir(env), "config.json");
export const getRegistryCachePath = (env: NodeJS.ProcessEnv = process.env): string =>
  join(getConfigDir(env), "registry-cache.json");
export const createDefaultConfig = (): UserConfig => ({ registry: {}, templates: [] });
export const writeUserConfig = (config: UserConfig, env: NodeJS.ProcessEnv = process.env): void =>
  writeFileAtomicSync(getConfigPath(env), `${JSON.stringify(config, null, 2)}\n`);
export function readUserConfig(env: NodeJS.ProcessEnv = process.env): UserConfig {
  const path = getConfigPath(env);
  if (!existsSync(path)) return createDefaultConfig();
  try {
    return parseUserConfig(JSON.parse(readFileSync(path, "utf8")), `config file ${path}`);
  } catch (e) {
    const msg = describeError(e);
    throw msg.includes(`config file ${path}`) ? e : new Error(`Invalid config file ${path}: ${msg}`);
  }
}
export function parseUserConfig(raw: unknown, label = "config"): UserConfig {
  if (!isPlainObject(raw)) throw new Error(`Invalid ${label}: expected a JSON object`);
  const cfg = createDefaultConfig();
  if (raw.registry !== undefined) {
    if (!isPlainObject(raw.registry)) throw new Error(`Invalid ${label}: "registry" must be an object`);
    if (raw.registry.url !== undefined) {
      if (typeof raw.registry.url !== "string") throw new Error(`Invalid ${label}: "registry.url" must be a string`);
      if (raw.registry.url.trim()) cfg.registry.url = raw.registry.url.trim();
    }
  }
  if (raw.templates !== undefined) cfg.templates = parseTemplateList(raw.templates, `${label}: templates`);
  return cfg;
}
