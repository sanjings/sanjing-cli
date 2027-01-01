import { existsSync, readFileSync } from "node:fs";

import { redactSecrets } from "./auth.js";
import { describeError, isPlainObject, writeFileAtomicSync } from "./shared.js";
import {
  getRegistryCachePath,
  parseRegistryDocument,
  readUserConfig,
  REGISTRY_ENV,
  type TemplateEntry,
} from "./user-config.js";

export const REGISTRY_TIMEOUT_MS = 5_000;
export interface RegistryCache {
  url: string;
  fetchedAt: string;
  templates: TemplateEntry[];
}
export interface RegistryLoadResult {
  url?: string;
  templates: TemplateEntry[];
  from: "remote" | "cache" | "none";
  error?: string;
}
export type RegistryCacheInspection =
  | { status: "missing" }
  | { status: "valid"; cache: RegistryCache }
  | { status: "corrupt"; reason: string };
export function normalizeRegistryUrl(url: string, env: NodeJS.ProcessEnv = process.env): string {
  const s = url?.trim();
  if (!s) throw new Error("Registry URL is empty");
  try {
    const { protocol } = new URL(s);
    if (protocol !== "http:" && protocol !== "https:") throw new Error("proto");
    return s;
  } catch (e) {
    const suf = e instanceof Error && e.message === "proto" ? " (expected http:// or https://)" : "";
    throw new Error(redactSecrets(`Invalid registry URL: ${s}${suf}`, [], env));
  }
}
export function resolveRegistryUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env[REGISTRY_ENV]?.trim();
  if (fromEnv) return fromEnv;
  try {
    return readUserConfig(env).registry.url;
  } catch {
    return undefined;
  }
}
export function inspectRegistryCache(env: NodeJS.ProcessEnv = process.env): RegistryCacheInspection {
  const path = getRegistryCachePath(env);
  if (!existsSync(path)) return { status: "missing" };
  try {
    const p: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isPlainObject(p)) return { status: "corrupt", reason: "expected a JSON object" };
    if (typeof p.url !== "string" || !p.url.trim() || typeof p.fetchedAt !== "string") {
      return { status: "corrupt", reason: "missing or invalid url / fetchedAt fields" };
    }
    return { status: "valid", cache: { url: p.url, fetchedAt: p.fetchedAt, templates: parseRegistryDocument(p) } };
  } catch (e) {
    return { status: "corrupt", reason: describeError(e) };
  }
}
export const readRegistryCache = (env: NodeJS.ProcessEnv = process.env): RegistryCache | undefined => {
  const r = inspectRegistryCache(env);
  return r.status === "valid" ? r.cache : undefined;
};
export interface RegistryCacheAge {
  url: string;
  fetchedAt: string;
  age: string;
}
/** 将 fulfilled 时间格式化为人类可读的相对年龄；无硬过期判断。 */
export function formatRegistryCacheAge(fetchedAt: string, now = Date.now()): string | undefined {
  const time = Date.parse(fetchedAt);
  if (!Number.isFinite(time)) return undefined;
  const seconds = Math.max(0, Math.floor((now - time) / 1000));
  if (seconds < 60) return `${String(seconds)} second${seconds === 1 ? "" : "s"} ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${String(minutes)} minute${minutes === 1 ? "" : "s"} ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${String(hours)} hour${hours === 1 ? "" : "s"} ago`;
  const days = Math.floor(hours / 24);
  return `${String(days)} day${days === 1 ? "" : "s"} ago`;
}
/** 当前配置的 registry 命中同 URL 缓存时返回缓存年龄；否则返回 undefined。 */
export function getRegistryCacheAge(
  env: NodeJS.ProcessEnv = process.env,
  now = Date.now(),
): RegistryCacheAge | undefined {
  const url = resolveRegistryUrl(env);
  if (!url) return undefined;
  const cache = readRegistryCache(env);
  if (!cache || cache.url !== url) return undefined;
  const age = formatRegistryCacheAge(cache.fetchedAt, now);
  return age ? { url: cache.url, fetchedAt: cache.fetchedAt, age } : undefined;
}
export const writeRegistryCache = (cache: RegistryCache, env: NodeJS.ProcessEnv = process.env): void =>
  writeFileAtomicSync(getRegistryCachePath(env), `${JSON.stringify(cache, null, 2)}\n`);
export async function fetchRegistryTemplates(
  url: string,
  opts: { fetchImpl?: typeof fetch; timeoutMs?: number; env?: NodeJS.ProcessEnv } = {},
): Promise<TemplateEntry[]> {
  const res = await (opts.fetchImpl ?? fetch)(normalizeRegistryUrl(url, opts.env), {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(opts.timeoutMs ?? REGISTRY_TIMEOUT_MS),
  });
  if (!res.ok)
    throw new Error(
      redactSecrets(`HTTP ${String(res.status)}${res.statusText ? ` ${res.statusText}` : ""}`, [], opts.env),
    );
  return parseRegistryDocument(await res.json());
}
export async function loadRegistryTemplates(
  opts: { refresh?: boolean; env?: NodeJS.ProcessEnv; fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<RegistryLoadResult> {
  const env = opts.env ?? process.env;
  const url = resolveRegistryUrl(env);
  if (!url) return { templates: [], from: "none" };
  const cache = readRegistryCache(env);
  const usable = cache?.url === url ? cache : undefined;
  if (!opts.refresh) return { url, templates: usable?.templates ?? [], from: usable ? "cache" : "none" };
  try {
    const templates = await fetchRegistryTemplates(url, { fetchImpl: opts.fetchImpl, timeoutMs: opts.timeoutMs, env });
    writeRegistryCache({ url, fetchedAt: new Date().toISOString(), templates }, env);
    return { url, templates, from: "remote" };
  } catch (err) {
    const name = typeof err === "object" && err !== null ? (err as { name?: unknown }).name : undefined;
    const cause = err instanceof Error ? (err as { cause?: unknown }).cause : undefined;
    const detail =
      name === "TimeoutError" || name === "AbortError"
        ? "request timed out"
        : err instanceof Error && cause instanceof Error && cause.message && cause.message !== err.message
          ? `${err.message} (${cause.message})`
          : describeError(err);
    return {
      url,
      templates: usable?.templates ?? [],
      from: usable ? "cache" : "none",
      error: redactSecrets(detail, [], env),
    };
  }
}
