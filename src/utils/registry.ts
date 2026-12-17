/**
 * 远端模板清单：拉取、schema 校验、本地缓存与离线回退。
 *
 * 设计约束（来自 Issue #13）：断网、超时或远端格式异常时都不能让 `list` / `init` 崩掉。
 * 因此拉取失败的统一处理是「回退到同 URL 的缓存，没有缓存就只剩内置模板」，
 * 并把原因作为 warning 交给调用方去打印。
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { redactSecrets } from "./auth.js";
import { parseRegistryDocument, type TemplateEntry } from "./template-schema.js";
import { getRegistryCachePath, readUserConfig, REGISTRY_ENV } from "./user-config.js";

/** 清单请求超时：最坏情况下也只是让 list/init 多等这么久。 */
export const REGISTRY_TIMEOUT_MS = 5_000;

export interface RegistryCache {
  url: string;
  fetchedAt: string;
  templates: TemplateEntry[];
}

export type RegistrySource = "remote" | "cache" | "none";

export interface RegistryLoadResult {
  url?: string;
  templates: TemplateEntry[];
  from: RegistrySource;
  error?: string;
}

/** 生效的清单地址：环境变量优先，其次配置文件。配置文件坏了也不能阻止 env 生效。 */
export function resolveRegistryUrl(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env[REGISTRY_ENV]?.trim();
  if (fromEnv) return fromEnv;

  try {
    return readUserConfig(env).registry.url;
  } catch {
    return undefined;
  }
}

/** 缓存文件体检结果：区分「还没缓存」与「缓存坏了」，供 doctor 给出不同提示。 */
export type RegistryCacheInspection =
  | { status: "missing" }
  | { status: "valid"; cache: RegistryCache }
  | { status: "corrupt"; reason: string };

export function inspectRegistryCache(env: NodeJS.ProcessEnv = process.env): RegistryCacheInspection {
  const path = getRegistryCachePath(env);
  if (!existsSync(path)) return { status: "missing" };

  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { status: "corrupt", reason: "expected a JSON object" };
    }
    const record = parsed as Record<string, unknown>;
    if (typeof record.url !== "string" || !record.url.trim() || typeof record.fetchedAt !== "string") {
      return { status: "corrupt", reason: "missing or invalid url / fetchedAt fields" };
    }
    return {
      status: "valid",
      cache: {
        url: record.url,
        fetchedAt: record.fetchedAt,
        templates: parseRegistryDocument(record),
      },
    };
  } catch (error) {
    return { status: "corrupt", reason: describeError(error) };
  }
}

/** 缓存只是加速与离线兜底，内容坏了就当没有，不要让 CLI 因此起不来。 */
export function readRegistryCache(env: NodeJS.ProcessEnv = process.env): RegistryCache | undefined {
  const inspection = inspectRegistryCache(env);
  return inspection.status === "valid" ? inspection.cache : undefined;
}

export function writeRegistryCache(cache: RegistryCache, env: NodeJS.ProcessEnv = process.env): void {
  const path = getRegistryCachePath(env);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(cache, null, 2)}\n`, "utf8");
}

/** 真正发起网络请求并做 schema 校验；失败直接抛错，由上层决定回退还是上报。 */
export async function fetchRegistryTemplates(
  url: string,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number } = {},
): Promise<TemplateEntry[]> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const response = await fetchImpl(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(options.timeoutMs ?? REGISTRY_TIMEOUT_MS),
  });

  if (!response.ok) {
    const statusText = response.statusText ? ` ${response.statusText}` : "";
    throw new Error(redactSecrets(`HTTP ${response.status}${statusText}`));
  }

  return parseRegistryDocument(await response.json());
}

export interface LoadRegistryOptions {
  /** true = 联网刷新并写缓存；false = 只读缓存（离线/快速路径）。 */
  refresh?: boolean;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export async function loadRegistryTemplates(options: LoadRegistryOptions = {}): Promise<RegistryLoadResult> {
  const env = options.env ?? process.env;
  const url = resolveRegistryUrl(env);
  if (!url) return { templates: [], from: "none" };

  const cache = readRegistryCache(env);
  /** 只认同一个 URL 的缓存：用户换了清单地址后，旧缓存不能冒充新清单。 */
  const usableCache = cache && cache.url === url ? cache : undefined;

  if (!options.refresh) {
    return usableCache
      ? { url, templates: usableCache.templates, from: "cache" }
      : { url, templates: [], from: "none" };
  }

  try {
    const templates = await fetchRegistryTemplates(url, { fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs });
    writeRegistryCache({ url, fetchedAt: new Date().toISOString(), templates }, env);
    return { url, templates, from: "remote" };
  } catch (error) {
    return {
      url,
      templates: usableCache?.templates ?? [],
      from: usableCache ? "cache" : "none",
      error: redactSecrets(describeError(error), [], env),
    };
  }
}

/** 网络错误类型五花八门（DOMException / node 的 ECONNREFUSED / 自定义 fetch），统一转成一句话。 */
function describeError(error: unknown): string {
  if (typeof error === "object" && error !== null && (error as { name?: unknown }).name === "TimeoutError") {
    return "request timed out";
  }
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "request timed out";
    /** node 的 fetch 只抛 "fetch failed"，真正原因在 cause 里（如 ECONNREFUSED），带出来更好排查。 */
    const cause = (error as { cause?: unknown }).cause;
    if (cause instanceof Error && cause.message && cause.message !== error.message) {
      return `${error.message} (${cause.message})`;
    }
    return error.message;
  }
  return String(error);
}
