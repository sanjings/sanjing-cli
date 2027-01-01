import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildTemplateTarball,
  gigetCacheRoot,
  templateFiles,
  writeCachedGithubTemplate,
} from "./helpers/giget-cache.js";

const fsState = vi.hoisted(() => ({
  actualCopyFileSync: undefined as ((src: string, dest: string) => void) | undefined,
  actualRenameSync: undefined as ((from: string, to: string) => void) | undefined,
  actualWriteFileSync: undefined as ((path: string, data: string | Uint8Array, options?: unknown) => void) | undefined,
  copyFileSync: vi.fn<(src: string, dest: string) => void>(),
  renameSync: vi.fn<(from: string, to: string) => void>(),
  writeFileSync: vi.fn<(path: string, data: string | Uint8Array, options?: unknown) => void>(),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const writeFile = actual.writeFileSync as unknown as (
    path: string,
    data: string | Uint8Array,
    options?: unknown,
  ) => void;
  fsState.actualCopyFileSync = (src, dest) => actual.copyFileSync(src, dest);
  fsState.actualRenameSync = (from, to) => actual.renameSync(from, to);
  fsState.actualWriteFileSync = (path, data, options) => writeFile(path, data, options);
  return {
    ...actual,
    copyFileSync: (src: string, dest: string): void => fsState.copyFileSync(src, dest),
    renameSync: (from: string, to: string): void => fsState.renameSync(from, to),
    writeFileSync: (path: string, data: string | Uint8Array, options?: unknown): void =>
      fsState.writeFileSync(path, data, options),
  };
});

const { inspectOfflineCache, promoteVerifiedCache, resolveSourceIdentity } = await import(
  "../src/utils/offline-cache.js"
);

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function stripAnsi(text: string): string {
  return text.replace(/\p{Cc}\[[0-9;]*m/gu, "");
}

function reportedBackupPaths(consoleError: ReturnType<typeof vi.spyOn>): string[] {
  const output = stripAnsi(consoleError.mock.calls.map((call) => call.join(" ")).join("\n"));
  return [...output.matchAll(/Backup retained at:\s*([^\s]+)/g)].map((match) => match[1]);
}

function sha256(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

describe("offline-cache promoteVerifiedCache failure recovery", () => {
  let root: string | undefined;
  let originalXdg: string | undefined;
  let originalGigetGithubUrl: string | undefined;

  beforeEach(() => {
    originalXdg = process.env.XDG_CACHE_HOME;
    originalGigetGithubUrl = process.env.GIGET_GITHUB_URL;
    root = mkdtempSync(join(tmpdir(), "oc-recovery-"));
    process.env.XDG_CACHE_HOME = join(root, "cache-home");
    delete process.env.GIGET_GITHUB_URL;
    fsState.copyFileSync.mockImplementation((src: string, dest: string) => fsState.actualCopyFileSync!(src, dest));
    fsState.renameSync.mockImplementation((from: string, to: string) => fsState.actualRenameSync!(from, to));
    fsState.writeFileSync.mockImplementation((path: string, data: string | Uint8Array, options?: unknown) =>
      fsState.actualWriteFileSync!(path, data, options),
    );
  });

  afterEach(() => {
    fsState.copyFileSync.mockReset();
    fsState.renameSync.mockReset();
    fsState.writeFileSync.mockReset();
    vi.restoreAllMocks();
    restoreEnv("XDG_CACHE_HOME", originalXdg);
    restoreEnv("GIGET_GITHUB_URL", originalGigetGithubUrl);
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  it("keeps the existing cache and metadata intact when a partial temp copy fails", () => {
    const cacheRoot = gigetCacheRoot(process.env.XDG_CACHE_HOME!);
    const cached = writeCachedGithubTemplate(cacheRoot, "acme/tpl", "v1", templateFiles("old-copy"));
    const targetPath = cached.file;
    const targetMetaPath = `${targetPath}.meta.json`;
    const beforeEntries = readdirSync(cached.dir).sort();
    const oldTar = readFileSync(targetPath);
    const oldMeta = readFileSync(targetMetaPath, "utf8");
    const identity = resolveSourceIdentity("github:acme/tpl#v1");
    if (!("cachePath" in identity)) throw new Error("bad identity");
    const newTar = buildTemplateTarball(templateFiles("new-copy"));
    const newHash = sha256(newTar);
    const isolated = join(root!, "isolated.tar.gz");
    writeFileSync(isolated, newTar);

    fsState.copyFileSync.mockImplementation((src: string, dest: string) => {
      if (dest.includes(".tmp-")) {
        fsState.actualWriteFileSync!(dest, newTar.subarray(0, Math.max(1, Math.floor(newTar.length / 3))));
        throw new Error("simulated partial copy failure");
      }
      fsState.actualCopyFileSync!(src, dest);
    });

    expect(() => promoteVerifiedCache(isolated, { ...identity, cachePath: targetPath }, newHash, newTar.length)).toThrow(
      /simulated partial copy failure/,
    );

    expect(existsSync(targetPath)).toBe(true);
    expect(readFileSync(targetPath).equals(oldTar)).toBe(true);
    expect(readFileSync(targetMetaPath, "utf8")).toBe(oldMeta);
    expect(readdirSync(cached.dir).sort()).toEqual(beforeEntries);
    expect(readdirSync(cached.dir).some((name) => name.includes(".tmp-") || name.includes(".bak-"))).toBe(false);
  });

  it("restores the old package and metadata pair when only metadata writing fails", () => {
    const cacheRoot = gigetCacheRoot(process.env.XDG_CACHE_HOME!);
    const cached = writeCachedGithubTemplate(cacheRoot, "acme/tpl", "v1", templateFiles("old-meta"));
    const targetPath = cached.file;
    const targetMetaPath = `${targetPath}.meta.json`;
    const beforeEntries = readdirSync(cached.dir).sort();
    const oldTar = readFileSync(targetPath);
    const oldMeta = readFileSync(targetMetaPath, "utf8");
    const oldJson = readFileSync(`${targetPath}.json`, "utf8");
    const identity = resolveSourceIdentity("github:acme/tpl#v1");
    if (!("cachePath" in identity)) throw new Error("bad identity");
    const newTar = buildTemplateTarball(templateFiles("new-meta"));
    const newHash = sha256(newTar);
    const isolated = join(root!, "isolated.tar.gz");
    writeFileSync(isolated, newTar);

    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    fsState.writeFileSync.mockImplementation((path: string, data: string | Uint8Array, options?: unknown) => {
      if (path.includes(".meta.json.tmp-")) throw new Error("simulated metadata write failure");
      fsState.actualWriteFileSync!(path, data, options);
    });

    expect(() => promoteVerifiedCache(isolated, { ...identity, cachePath: targetPath }, newHash, newTar.length)).toThrow(
      /simulated metadata write failure/,
    );

    expect(existsSync(targetPath)).toBe(true);
    expect(readFileSync(targetPath).equals(oldTar)).toBe(true);
    expect(readFileSync(targetMetaPath, "utf8")).toBe(oldMeta);
    expect(readFileSync(`${targetPath}.json`, "utf8")).toBe(oldJson);
    expect(readdirSync(cached.dir).sort()).toEqual(beforeEntries);
    expect(errSpy).not.toHaveBeenCalled();
    expect(inspectOfflineCache("github:acme/tpl#v1").status).toBe("verified");
  });

  it("lists every retained backup and never points at a missing file when metadata write and restore fail", () => {
    const scenarios = [
      { label: "package restore fails", failMetaRestore: false },
      { label: "only metadata record restore fails", failMetaRestore: true },
    ] as const;

    for (const scenario of scenarios) {
      const cacheHome = join(root!, `cache-${scenario.failMetaRestore ? "meta" : "package"}`);
      process.env.XDG_CACHE_HOME = cacheHome;
      const cacheRoot = gigetCacheRoot(cacheHome);
      const cached = writeCachedGithubTemplate(cacheRoot, "acme/tpl", "v1", templateFiles(`old-${scenario.label}`));
      const targetPath = cached.file;
      const targetMetaPath = `${targetPath}.meta.json`;
      const identity = resolveSourceIdentity("github:acme/tpl#v1");
      if (!("cachePath" in identity)) throw new Error("bad identity");
      const oldTar = readFileSync(targetPath);
      const oldMeta = readFileSync(targetMetaPath, "utf8");
      const newTar = buildTemplateTarball(templateFiles("new-restore-fail"));
      const newHash = sha256(newTar);
      const isolated = join(root!, `isolated-${scenario.failMetaRestore ? "meta" : "package"}.tar.gz`);
      writeFileSync(isolated, newTar);

      const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
      fsState.writeFileSync.mockImplementation((path: string, data: string | Uint8Array, options?: unknown) => {
        if (path.includes(".meta.json.tmp-")) throw new Error("simulated metadata write failure");
        fsState.actualWriteFileSync!(path, data, options);
      });
      fsState.renameSync.mockImplementation((from: string, to: string) => {
        if (!scenario.failMetaRestore && from.includes(".tar.gz.bak-") && to === targetPath) {
          throw new Error("simulated package restore failure");
        }
        if (scenario.failMetaRestore && from.includes(".meta.json.bak-") && to === targetMetaPath) {
          throw new Error("simulated metadata restore failure");
        }
        fsState.actualRenameSync!(from, to);
      });

      expect(
        () => promoteVerifiedCache(isolated, { ...identity, cachePath: targetPath }, newHash, newTar.length),
        scenario.label,
      ).toThrow(/simulated metadata write failure/);

      const actualBackups = readdirSync(cached.dir)
        .filter((name) => name.includes(".bak-"))
        .map((name) => join(cached.dir, name))
        .sort();
      const reported = reportedBackupPaths(errSpy).sort();

      expect(actualBackups.length, scenario.label).toBe(scenario.failMetaRestore ? 1 : 2);
      for (const backup of actualBackups) {
        expect.soft(reported, `${scenario.label}: missing ${backup}`).toContain(backup);
      }
      for (const path of reported) {
        expect.soft(existsSync(path), `${scenario.label}: reported missing path ${path}`).toBe(true);
      }

      const metaBackup = actualBackups.find((backup) => backup.includes(".meta.json.bak-"));
      if (metaBackup) {
        expect(readFileSync(metaBackup, "utf8"), `${scenario.label}: old metadata recoverable`).toBe(oldMeta);
      }
      if (scenario.failMetaRestore) {
        expect(existsSync(targetPath), scenario.label).toBe(true);
        expect(readFileSync(targetPath).equals(oldTar), `${scenario.label}: old tar restored`).toBe(true);
        expect(metaBackup, scenario.label).toBeDefined();
        fsState.actualRenameSync!(metaBackup!, targetMetaPath);
      } else {
        const tarBackup = actualBackups.find((backup) => backup.includes("v1.tar.gz.bak-"));
        expect(tarBackup, scenario.label).toBeDefined();
        expect(metaBackup, scenario.label).toBeDefined();
        expect(readFileSync(tarBackup!).equals(oldTar), `${scenario.label}: old tar recoverable`).toBe(true);
        fsState.actualRenameSync!(tarBackup!, targetPath);
        fsState.actualRenameSync!(metaBackup!, targetMetaPath);
      }
      expect(inspectOfflineCache("github:acme/tpl#v1").status, `${scenario.label}: manual recovery`).toBe("verified");
      errSpy.mockRestore();
    }
  });
});
