import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  fetchRegistryTemplates,
  formatRegistryCacheAge,
  getRegistryCacheAge,
  inspectRegistryCache,
  loadRegistryTemplates,
  readRegistryCache,
  writeRegistryCache,
} from "../src/utils/registry.js";
import { getRegistryCachePath } from "../src/utils/user-config.js";

const REGISTRY_URL = "https://example.com/templates.json";

/** 只实现 CLI 用到的 fetch 形状，避免单测真的联网。 */
function fetchReturning(payload: unknown, init: { ok?: boolean; status?: number; statusText?: string } = {}): typeof fetch {
  const ok = init.ok ?? true;
  return (() =>
    Promise.resolve({
      ok,
      status: init.status ?? (ok ? 200 : 500),
      statusText: init.statusText ?? "",
      json: () => Promise.resolve(payload),
    })) as unknown as typeof fetch;
}

function fetchRejecting(error: Error): typeof fetch {
  return (() => Promise.reject(error));
}

describe("registry document parsing", () => {
  it("accepts an object with a templates array and a bare array", async () => {
    const entries = [{ name: "team-tpl", source: "github:acme/team-tpl", tags: ["vue"] }];

    await expect(fetchRegistryTemplates(REGISTRY_URL, { fetchImpl: fetchReturning({ templates: entries }) })).resolves.toEqual(entries);
    await expect(fetchRegistryTemplates(REGISTRY_URL, { fetchImpl: fetchReturning(entries) })).resolves.toEqual(entries);
  });

  it("rejects entries without name or source", async () => {
    await expect(
      fetchRegistryTemplates(REGISTRY_URL, { fetchImpl: fetchReturning({ templates: [{ name: "x" }] }) }),
    ).rejects.toThrow(/source/);
    await expect(
      fetchRegistryTemplates(REGISTRY_URL, { fetchImpl: fetchReturning({ templates: [{ source: "github:a/b" }] }) }),
    ).rejects.toThrow(/name/);
  });

  it("rejects duplicate names", async () => {
    await expect(
      fetchRegistryTemplates(REGISTRY_URL, {
        fetchImpl: fetchReturning({
          templates: [
            { name: "dup", source: "github:a/b" },
            { name: "dup", source: "github:a/c" },
          ],
        }),
      }),
    ).rejects.toThrow(/duplicate/);
  });

  it("reports HTTP failures", async () => {
    await expect(
      fetchRegistryTemplates(REGISTRY_URL, { fetchImpl: fetchReturning({}, { ok: false, status: 404, statusText: "Not Found" }) }),
    ).rejects.toThrow(/HTTP 404/);
  });
});

describe("registry cache and offline fallback", () => {
  let dir: string | undefined;

  function makeEnv(): NodeJS.ProcessEnv {
    dir = mkdtempSync(join(tmpdir(), "s-cli-registry-"));
    return { ...process.env, SANJING_CLI_CONFIG_DIR: dir, SANJING_CLI_REGISTRY: REGISTRY_URL };
  }

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it("writes the cache after a successful fetch", async () => {
    const env = makeEnv();
    const entries = [{ name: "team-tpl", source: "github:acme/team-tpl" }];

    const result = await loadRegistryTemplates({ refresh: true, env, fetchImpl: fetchReturning({ templates: entries }) });

    expect(result).toMatchObject({ from: "remote", templates: entries });
    expect(existsSync(getRegistryCachePath(env))).toBe(true);
    expect(readRegistryCache(env)).toMatchObject({ url: REGISTRY_URL, templates: entries });
  });

  it("falls back to the cache when the network fails", async () => {
    const env = makeEnv();
    const entries = [{ name: "team-tpl", source: "github:acme/team-tpl" }];
    writeRegistryCache({ url: REGISTRY_URL, fetchedAt: "2026-01-01T00:00:00.000Z", templates: entries }, env);

    const result = await loadRegistryTemplates({
      refresh: true,
      env,
      fetchImpl: fetchRejecting(new Error("getaddrinfo ENOTFOUND")),
    });

    expect(result).toMatchObject({ from: "cache", templates: entries });
    expect(result.error).toContain("ENOTFOUND");
  });

  it("returns no templates when the network fails and nothing is cached", async () => {
    const env = makeEnv();

    const result = await loadRegistryTemplates({ refresh: true, env, fetchImpl: fetchRejecting(new Error("offline")) });

    expect(result).toMatchObject({ from: "none", templates: [] });
    expect(result.error).toBe("offline");
  });

  it("reports timeouts as a readable message", async () => {
    const env = makeEnv();
    const timeout = new Error("The operation was aborted due to timeout");
    timeout.name = "TimeoutError";

    const result = await loadRegistryTemplates({ refresh: true, env, fetchImpl: fetchRejecting(timeout) });

    expect(result.error).toBe("request timed out");
  });

  it("falls back to the cache when the remote document is invalid", async () => {
    const env = makeEnv();
    const entries = [{ name: "team-tpl", source: "github:acme/team-tpl" }];
    writeRegistryCache({ url: REGISTRY_URL, fetchedAt: "2026-01-01T00:00:00.000Z", templates: entries }, env);

    const result = await loadRegistryTemplates({
      refresh: true,
      env,
      fetchImpl: fetchReturning({ templates: [{ name: "broken" }] }),
    });

    expect(result).toMatchObject({ from: "cache", templates: entries });
    expect(result.error).toContain("source");
  });

  it("reads the cache without any network call when refresh is off", async () => {
    const env = makeEnv();
    const entries = [{ name: "team-tpl", source: "github:acme/team-tpl" }];
    writeRegistryCache({ url: REGISTRY_URL, fetchedAt: "2026-01-01T00:00:00.000Z", templates: entries }, env);

    const result = await loadRegistryTemplates({
      env,
      fetchImpl: fetchRejecting(new Error("should not be called")),
    });

    expect(result).toMatchObject({ from: "cache", templates: entries });
    expect(result.error).toBeUndefined();
  });

  it("ignores a cache written for a different URL", async () => {
    const env = makeEnv();
    writeRegistryCache(
      { url: "https://example.com/old.json", fetchedAt: "2026-01-01T00:00:00.000Z", templates: [{ name: "old", source: "github:a/b" }] },
      env,
    );

    const result = await loadRegistryTemplates({ env });
    expect(result).toMatchObject({ from: "none", templates: [] });
  });

  it("treats a corrupt cache file as empty", () => {
    const env = makeEnv();
    const cachePath = getRegistryCachePath(env);
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, "{ broken", "utf8");
    expect(readRegistryCache(env)).toBeUndefined();
  });

  it("distinguishes a missing cache from a corrupt one for doctor", () => {
    const env = makeEnv();
    expect(inspectRegistryCache(env)).toEqual({ status: "missing" });

    const cachePath = getRegistryCachePath(env);
    mkdirSync(dirname(cachePath), { recursive: true });
    writeFileSync(cachePath, "{ broken", "utf8");
    const corruptJson = inspectRegistryCache(env);
    expect(corruptJson.status).toBe("corrupt");

    writeFileSync(cachePath, JSON.stringify({ url: "https://example.com/templates.json" }), "utf8");
    expect(inspectRegistryCache(env).status).toBe("corrupt");

    writeRegistryCache(
      {
        url: REGISTRY_URL,
        fetchedAt: "2026-01-01T00:00:00.000Z",
        templates: [{ name: "team-tpl", source: "github:acme/team-tpl" }],
      },
      env,
    );
    expect(inspectRegistryCache(env)).toMatchObject({
      status: "valid",
      cache: { url: REGISTRY_URL, templates: [{ name: "team-tpl", source: "github:acme/team-tpl" }] },
    });
  });

  it("formats cache age for offline output and matches only the configured URL", () => {
    const now = Date.parse("2026-01-01T01:00:30.000Z");
    expect(formatRegistryCacheAge("2026-01-01T01:00:00.000Z", now)).toBe("30 seconds ago");
    expect(formatRegistryCacheAge("2026-01-01T00:59:30.000Z", now)).toBe("1 minute ago");
    expect(formatRegistryCacheAge("2025-12-31T23:00:30.000Z", now)).toBe("2 hours ago");
    expect(formatRegistryCacheAge("not-a-date", now)).toBeUndefined();

    const env = makeEnv();
    expect(getRegistryCacheAge(env, now)).toBeUndefined();
    writeRegistryCache({ url: REGISTRY_URL, fetchedAt: "2026-01-01T01:00:00.000Z", templates: [] }, env);
    expect(getRegistryCacheAge(env, now)).toEqual({
      url: REGISTRY_URL,
      fetchedAt: "2026-01-01T01:00:00.000Z",
      age: "30 seconds ago",
    });
    expect(getRegistryCacheAge({ ...env, SANJING_CLI_REGISTRY: "https://example.com/other.json" }, now)).toBeUndefined();
  });
});
