import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildTemplateTarball,
  gigetCacheRoot,
  templateFiles,
  writeCachedGithubTemplate,
} from "./helpers/giget-cache.js";

import {
  gigetCacheDirectory,
  inspectOfflineCache,
  promoteVerifiedCache,
  resolveSourceIdentity,
  writeVerifiedCacheMetadata,
} from "../src/utils/offline-cache.js";

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

describe("offline-cache host normalization and metadata", () => {
  let root: string;
  let originalXdg: string | undefined;
  let originalGigetGithubUrl: string | undefined;
  beforeEach(() => {
    originalXdg = process.env.XDG_CACHE_HOME;
    originalGigetGithubUrl = process.env.GIGET_GITHUB_URL;
    root = mkdtempSync(join(tmpdir(), "oc-test-"));
    process.env.XDG_CACHE_HOME = join(root, "cache-home");
    delete process.env.GIGET_GITHUB_URL;
  });
  afterEach(() => {
    restoreEnv("XDG_CACHE_HOME", originalXdg);
    restoreEnv("GIGET_GITHUB_URL", originalGigetGithubUrl);
    rmSync(root, { recursive: true, force: true });
  });

  it("treats host case and default port as equivalent in cached metadata", () => {
    const cacheRoot = gigetCacheRoot(process.env.XDG_CACHE_HOME!);
    const repo = "acme/tpl";
    const ref = "v1";
    const cached = writeCachedGithubTemplate(cacheRoot, repo, ref, templateFiles("m"));
    const metaPath = `${cached.file}.meta.json`;
    const meta = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    meta.baseUrl = "HTTPS://API.GITHUB.COM:443";
    writeFileSync(metaPath, JSON.stringify(meta, null, 2), "utf8");
    writeFileSync(`${cached.file}.json`, JSON.stringify(meta, null, 2), "utf8");

    const result = inspectOfflineCache(`github:${repo}#${ref}`);
    expect(result.status).toBe("verified");
  });

  it("treats host case and default port as equivalent for the requested instance URL", () => {
    const cacheRoot = gigetCacheRoot(process.env.XDG_CACHE_HOME!);
    writeCachedGithubTemplate(cacheRoot, "acme/tpl", "v1", templateFiles("m"));
    process.env.GIGET_GITHUB_URL = "HTTPS://API.GITHUB.COM:443";

    const result = inspectOfflineCache("github:acme/tpl#v1");
    expect(result.status).toBe("verified");
  });

  it("rejects ambiguous cache without metadata in both collision directions", () => {
    const cacheRoot = gigetCacheRoot(process.env.XDG_CACHE_HOME!);
    for (const [cachedRepo, request] of [
      ["qa/team-repo", "github:qa-team/repo#old"],
      ["qa-team/repo", "github:qa/team-repo#old"],
    ] as const) {
      const dir = join(cacheRoot, "github", cachedRepo.replace("/", "-"));
      mkdirSync(dir, { recursive: true });
      const file = join(dir, "exact.tar.gz");
      const tarball = buildTemplateTarball(templateFiles("x"));
      writeFileSync(file, tarball);
      const res = inspectOfflineCache(request.replace("#old", "#exact"));
      expect(res.status).toBe("ambiguous");
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("does not persist credentials in cache metadata", () => {
    const cacheRoot = gigetCacheRoot(process.env.XDG_CACHE_HOME!);
    const tarPath = join(cacheRoot, "github", "acme-tpl", "v1.tar.gz");
    mkdirSync(join(cacheRoot, "github", "acme-tpl"), { recursive: true });
    const tarball = buildTemplateTarball(templateFiles("m"));
    writeFileSync(tarPath, tarball);
    const hash = createHash("sha256").update(tarball).digest("hex");
    const identity = resolveSourceIdentity("github:acme/tpl#v1");
    if (!("cachePath" in identity)) throw new Error("bad identity");
    const credIdentity = {
      ...identity,
      cachePath: tarPath,
      source: "https://secret:token@api.github.com/acme/tpl#v1",
      baseUrl: "https://secret:token@api.github.com",
    };
    writeVerifiedCacheMetadata(tarPath, credIdentity, hash, tarball.length);
    const raw = readFileSync(`${tarPath}.meta.json`, "utf8");
    expect(raw).not.toContain("secret:token");
    expect(raw).not.toContain("token");
  });

  it("redacts credentials from resolved source identity", () => {
    process.env.GIGET_GITHUB_URL = "https://user:pass@api.github.com";
    const identity = resolveSourceIdentity("github:acme/tpl#v1");
    if (!("cachePath" in identity)) throw new Error("bad identity");
    expect(identity.baseUrl).not.toContain("user:pass");
    expect(identity.source).not.toContain("user:pass");
  });

  it("preserves path case in source identity while normalizing host", () => {
    process.env.GIGET_GITHUB_URL = "HTTPS://API.GITHUB.COM:443";
    const cacheRoot = gigetCacheRoot(process.env.XDG_CACHE_HOME!);
    writeCachedGithubTemplate(cacheRoot, "Acme/Template", "v1", templateFiles("case-marker"));
    const identity = resolveSourceIdentity("github:Acme/Template#v1");
    if (!("cachePath" in identity)) throw new Error("bad identity");
    expect(identity.repo).toBe("Acme/Template");
    expect(identity.templateName).toBe("Acme-Template");
    expect(identity.relativePath).toContain("Acme-Template");
    expect(identity.source).toContain("Acme/Template");
    expect(inspectOfflineCache("github:Acme/Template#v1").status).toBe("verified");
  });

  it("rejects metadata whose instance URL path case or host differs", () => {
    const cacheRoot = gigetCacheRoot(process.env.XDG_CACHE_HOME!);
    const cached = writeCachedGithubTemplate(cacheRoot, "acme/tpl", "v1", templateFiles("instance"));
    const metaPath = `${cached.file}.meta.json`;
    const base = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    const withBaseUrl = (baseUrl: string): string => {
      writeFileSync(metaPath, JSON.stringify({ ...base, baseUrl }, null, 2), "utf8");
      return inspectOfflineCache("github:acme/tpl#v1").status;
    };
    process.env.GIGET_GITHUB_URL = "https://api.github.com/Team";
    expect(withBaseUrl("https://api.github.com/team")).toBe("unverified");
    expect(withBaseUrl("https://API.GITHUB.COM:443/Team")).toBe("verified");
    expect(withBaseUrl("https://github.enterprise.test/Team")).toBe("unverified");
    delete process.env.GIGET_GITHUB_URL;
    expect(withBaseUrl("http://127.0.0.1:1111")).toBe("unverified");
  });

  it("rejects metadata that belongs to a different source", () => {
    const cacheRoot = gigetCacheRoot(process.env.XDG_CACHE_HOME!);
    const cached = writeCachedGithubTemplate(cacheRoot, "acme/tpl", "v1", templateFiles("provenance"));
    const metaPath = `${cached.file}.meta.json`;
    const base = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
    for (const [patch, label] of [
      [{ repo: "other/tpl" }, "different repo"],
      [{ ref: "v2" }, "different ref"],
      [{ provider: "gitlab" }, "different provider"],
    ] as const) {
      writeFileSync(metaPath, JSON.stringify({ ...base, ...patch }, null, 2), "utf8");
      const res = inspectOfflineCache("github:acme/tpl#v1");
      expect(res.status, label).toBe("unverified");
      if (res.status === "unverified") expect(res.reason).toContain("template source");
    }
  });

  it("accepts one full repository cache entry for root and subdirectory requests", () => {
    const cacheRoot = gigetCacheRoot(process.env.XDG_CACHE_HOME!);
    const cached = writeCachedGithubTemplate(cacheRoot, "acme/tpl", "v1", templateFiles("shared"));
    const rootId = resolveSourceIdentity("github:acme/tpl#v1");
    const subId = resolveSourceIdentity("github:acme/tpl/packages/web#v1");
    if (!("cachePath" in rootId) || !("cachePath" in subId)) throw new Error("bad identity");
    expect(rootId.subdir).toBe("/");
    expect(subId.subdir).toBe("/packages/web");
    expect(subId.relativePath).toBe(rootId.relativePath);
    expect(subId.cachePath).toBe(rootId.cachePath);
    expect(inspectOfflineCache("github:acme/tpl#v1").status).toBe("verified");
    const subResult = inspectOfflineCache("github:acme/tpl/packages/web#v1");
    expect(subResult.status).toBe("verified");
    if (subResult.status === "verified") expect(subResult.tarPath).toBe(cached.file);
  });
});

describe("offline-cache promoteVerifiedCache", () => {
  let root: string;
  let originalXdg: string | undefined;
  beforeEach(() => {
    originalXdg = process.env.XDG_CACHE_HOME;
    root = mkdtempSync(join(tmpdir(), "oc-promote-"));
    process.env.XDG_CACHE_HOME = join(root, "cache-home");
  });
  afterEach(() => {
    restoreEnv("XDG_CACHE_HOME", originalXdg);
    rmSync(root, { recursive: true, force: true });
  });

  it("promotes a verified cache and replaces an existing cache and metadata on success", () => {
    const cacheRoot = gigetCacheRoot(process.env.XDG_CACHE_HOME!);
    const targetPath = join(cacheRoot, "github", "acme-tpl", "v1.tar.gz");
    mkdirSync(join(cacheRoot, "github", "acme-tpl"), { recursive: true });
    const oldTarball = buildTemplateTarball(templateFiles("old"));
    writeFileSync(targetPath, oldTarball);
    const oldHash = createHash("sha256").update(oldTarball).digest("hex");
    writeFileSync(
      `${targetPath}.meta.json`,
      JSON.stringify(
        {
          version: 1,
          provider: "github",
          baseUrl: "https://api.github.com",
          repo: "acme/tpl",
          ref: "v1",
          subdir: "/",
          source: "github:acme/tpl#v1",
          sha256: oldHash,
          size: oldTarball.length,
        },
        null,
        2,
      ),
    );
    writeFileSync(`${targetPath}.json`, JSON.stringify({ etag: "old-etag" }), "utf8");

    const newTarball = buildTemplateTarball(templateFiles("new"));
    const newHash = createHash("sha256").update(newTarball).digest("hex");
    const isolated = join(root, "isolated.tar.gz");
    writeFileSync(isolated, newTarball);

    const identity = resolveSourceIdentity("github:acme/tpl#v1");
    if (!("cachePath" in identity)) throw new Error("bad identity");
    const persistentIdentity = { ...identity, cachePath: targetPath };
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    promoteVerifiedCache(isolated, persistentIdentity, newHash, newTarball.length);
    expect(existsSync(targetPath)).toBe(true);
    expect(createHash("sha256").update(readFileSync(targetPath)).digest("hex")).toBe(newHash);
    const meta = JSON.parse(readFileSync(`${targetPath}.meta.json`, "utf8")) as { sha256: string };
    expect(meta.sha256).toBe(newHash);
    expect(readFileSync(`${targetPath}.json`, "utf8")).toBe(JSON.stringify({ etag: "old-etag" }));
    expect(readdirSync(join(cacheRoot, "github", "acme-tpl")).some((n) => n.includes(".bak-"))).toBe(false);
    expect(errSpy).not.toHaveBeenCalled();
    errSpy.mockRestore();
  });
});

describe("gigetCacheDirectory", () => {
  it("uses XDG_CACHE_HOME when set", () => {
    const original = process.env.XDG_CACHE_HOME;
    process.env.XDG_CACHE_HOME = "/tmp/xdg-test";
    if (process.platform !== "win32") {
      expect(gigetCacheDirectory()).toBe("/tmp/xdg-test/giget");
    }
    if (original === undefined) delete process.env.XDG_CACHE_HOME;
    else process.env.XDG_CACHE_HOME = original;
  });

  it("falls back to HOME/.cache/giget without writing to the working directory when XDG_CACHE_HOME is unset", () => {
    const originalHome = process.env.HOME;
    const originalXdg = process.env.XDG_CACHE_HOME;
    const originalCwd = process.cwd();
    const tempHome = mkdtempSync(join(tmpdir(), "oc-home-"));
    const tempCwd = mkdtempSync(join(tmpdir(), "oc-cwd-"));
    try {
      process.env.HOME = tempHome;
      delete process.env.XDG_CACHE_HOME;
      process.chdir(tempCwd);
      const dir = gigetCacheDirectory();
      if (process.platform !== "win32") expect(dir).toBe(join(tempHome, ".cache", "giget"));
      expect(readdirSync(tempCwd)).toEqual([]);
      expect(existsSync(join(tempCwd, ".cache"))).toBe(false);
    } finally {
      process.chdir(originalCwd);
      restoreEnv("HOME", originalHome);
      restoreEnv("XDG_CACHE_HOME", originalXdg);
      rmSync(tempHome, { recursive: true, force: true });
      rmSync(tempCwd, { recursive: true, force: true });
    }
  });
});
