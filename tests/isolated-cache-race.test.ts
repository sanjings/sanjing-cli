/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-floating-promises */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildTemplateTarball,
  gigetCacheRoot,
  templateFiles,
  writeCachedGithubTemplate,
} from "./helpers/giget-cache.js";

const requireFn = createRequire(import.meta.url);

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

vi.mock("../src/prompt.js", () => ({
  overwritePrompt: vi.fn(),
  templatePrompt: vi.fn(),
  projectNamePrompt: vi.fn(),
}));

vi.mock("../src/utils/loading.js", () => ({
  loadingFn: (fn: () => Promise<unknown>) => fn(),
}));

const { createProject } = await import("../src/create.js");

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function treeDigest(dir: string): string {
  const hash = createHash("sha256");
  const walk = (current: string, prefix: string): void => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        hash.update(`d:${rel}\n`);
        walk(full, rel);
      } else if (entry.isFile()) {
        hash.update(`f:${rel}\n`);
        hash.update(readFileSync(full));
      } else {
        hash.update(`o:${rel}\n`);
      }
    }
  };
  walk(dir, "");
  return hash.digest("hex");
}

describe("isolated cache late fs.open race", () => {
  let root: string | undefined;
  let work: string;
  let originalCwd: string;
  let originalHome: string | undefined;
  let originalXdg: string | undefined;
  let originalGigetGithub: string | undefined;
  let originalConfigDir: string | undefined;
  let originalTemp: string | undefined;
  let originalTmp: string | undefined;
  let originalGithubToken: string | undefined;
  let servers: Server[] = [];
  const uncaught: Error[] = [];
  const unhandled: unknown[] = [];
  const onUncaught = (e: Error) => uncaught.push(e);
  const onUnhandled = (e: unknown) => unhandled.push(e);

  let fsCjs: any;
  let originalOpen: any;

  beforeEach(() => {
    process.on("uncaughtException", onUncaught);
    process.on("unhandledRejection", onUnhandled);
    originalCwd = process.cwd();
    originalHome = process.env.HOME;
    originalXdg = process.env.XDG_CACHE_HOME;
    originalGigetGithub = process.env.GIGET_GITHUB_URL;
    originalConfigDir = process.env.SANJING_CLI_CONFIG_DIR;
    originalTemp = process.env.TEMP;
    originalTmp = process.env.TMP;
    originalGithubToken = process.env.GITHUB_TOKEN;

    root = mkdtempSync(join(tmpdir(), "s-cli-race-"));
    work = join(root, "work");
    mkdirSync(work);
    mkdirSync(join(root, "home"));
    const tmpDir = join(root, "tmp");
    mkdirSync(tmpDir);
    process.chdir(work);
    process.env.HOME = join(root, "home");
    process.env.XDG_CACHE_HOME = join(root, "cache-home");
    process.env.SANJING_CLI_CONFIG_DIR = join(root, "config");
    process.env.TEMP = tmpDir;
    process.env.TMP = tmpDir;
    delete process.env.SANJING_CLI_REGISTRY;
    delete process.env.GIGET_GITHUB_URL;
    delete process.env.GITHUB_TOKEN;
    servers = [];
    uncaught.length = 0;
    unhandled.length = 0;

    fsCjs = requireFn("node:fs");
    originalOpen = fsCjs.open;
  });

  afterEach(async () => {
    process.off("uncaughtException", onUncaught);
    process.off("unhandledRejection", onUnhandled);
    if (fsCjs && originalOpen) fsCjs.open = originalOpen;
    for (const server of servers) {
      if (!server.listening) continue;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    servers = [];
    process.chdir(originalCwd);
    restoreEnv("HOME", originalHome);
    restoreEnv("XDG_CACHE_HOME", originalXdg);
    restoreEnv("GIGET_GITHUB_URL", originalGigetGithub);
    restoreEnv("SANJING_CLI_CONFIG_DIR", originalConfigDir);
    restoreEnv("TEMP", originalTemp);
    restoreEnv("TMP", originalTmp);
    restoreEnv("GITHUB_TOKEN", originalGithubToken);
    vi.restoreAllMocks();
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  async function startServer(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ url: string }> {
    const server = createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const address = server.address() as AddressInfo | null;
    if (!address || typeof address === "string") throw new Error("server did not expose a TCP address");
    return { url: `http://127.0.0.1:${address.port}` };
  }

  it("clears isolated cache after late fs.open race", async () => {
    const cacheRoot = gigetCacheRoot(process.env.XDG_CACHE_HOME!);
    const cached = writeCachedGithubTemplate(cacheRoot, "acme/tpl", "v1", templateFiles("old-valid-cache"));
    const target = join(work, "demo");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "old-target-content", "utf8");
    const beforeTargetDigest = treeDigest(target);
    const beforeCacheEntries = readdirSync(cached.dir).sort();
    const beforeCacheDigest = treeDigest(cached.dir);
    const beforeWorkEntries = readdirSync(work).sort();

    const truncatedTarball = buildTemplateTarball(templateFiles("new-broken"));
    const server = await startServer((req, res) => {
      if (req.method === "HEAD") {
        req.socket.destroy();
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200, {
          "content-type": "application/gzip",
          "content-length": String(truncatedTarball.length),
        });
        res.write(truncatedTarball.subarray(0, Math.max(1, Math.floor(truncatedTarball.length / 2))), () => {
          res.destroy();
        });
        return;
      }
      res.writeHead(405);
      res.end();
    });
    process.env.GIGET_GITHUB_URL = server.url;

    const gate = deferred();
    let interceptedCount = 0;
    const openErrorCodes: string[] = [];
    fsCjs.open = (path: any, ...rest: any[]) => {
      if (typeof path === "string" && /scli-tmp-[^/\\]+[/\\]dl\.tar\.gz$/.test(path)) {
        interceptedCount += 1;
        const cb = rest[rest.length - 1];
        const wrappedRest = rest.slice(0, -1).concat((err: any, fd: any) => {
          if (err) openErrorCodes.push(err.code);
          if (typeof cb === "function") cb(err, fd);
        });
        gate.promise.then(() => {
          originalOpen(path, ...wrappedRest);
        });
        return undefined;
      }
      return originalOpen(path, ...rest);
    };

    try {
      const run = createProject("demo", { force: true, template: "github:acme/tpl#v1", skipGitInit: true });
      await expect(run).rejects.toThrow();

      gate.resolve();
      await vi.waitFor(() => {
        expect(openErrorCodes).toEqual(["ENOENT"]);
      }, { timeout: 5000 });

      expect(interceptedCount).toBe(1);

      await new Promise((resolve) => setTimeout(resolve, 60));

      expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("old-target-content");
      expect(treeDigest(target)).toBe(beforeTargetDigest);
      expect(readdirSync(work).sort()).toEqual(beforeWorkEntries);
      expect(readdirSync(cached.dir).sort()).toEqual(beforeCacheEntries);
      expect(treeDigest(cached.dir)).toBe(beforeCacheDigest);
      const providerRoot = join(cacheRoot, "github");
      if (existsSync(providerRoot)) {
        expect(readdirSync(providerRoot).some((name) => name.startsWith("scli-tmp-"))).toBe(false);
      }
      expect(uncaught).toEqual([]);
      expect(unhandled).toEqual([]);
    } finally {
      fsCjs.open = originalOpen;
    }
  });
});
