import { createHash } from "node:crypto";
/* eslint-disable @typescript-eslint/no-misused-promises */
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildTemplateTarball,
  gigetCacheRoot,
  templateFiles,
  writeCachedGithubTemplate,
} from "./helpers/giget-cache.js";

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

describe("isolated cache SIGINT cleanup", () => {
  let root: string | undefined;
  let work: string;
  let originalCwd: string;
  let originalHome: string | undefined;
  let originalXdg: string | undefined;
  let originalGigetGithub: string | undefined;
  let originalConfigDir: string | undefined;
  let originalTemp: string | undefined;
  let originalTmp: string | undefined;
  let originalRegistry: string | undefined;
  let servers: Server[] = [];

  beforeEach(() => {
    originalCwd = process.cwd();
    originalHome = process.env.HOME;
    originalXdg = process.env.XDG_CACHE_HOME;
    originalGigetGithub = process.env.GIGET_GITHUB_URL;
    originalConfigDir = process.env.SANJING_CLI_CONFIG_DIR;
    originalTemp = process.env.TEMP;
    originalTmp = process.env.TMP;
    originalRegistry = process.env.SANJING_CLI_REGISTRY;

    root = mkdtempSync(join(tmpdir(), "s-cli-sigint-"));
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
    servers = [];
  });

  afterEach(async () => {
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
    restoreEnv("SANJING_CLI_REGISTRY", originalRegistry);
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

  it("exits 130 and clears scli-tmp on SIGINT during download", async () => {
    const cacheRoot = gigetCacheRoot(process.env.XDG_CACHE_HOME!);
    writeCachedGithubTemplate(cacheRoot, "acme/tpl", "v1", templateFiles("old-valid-cache"));
    const cachedDir = join(cacheRoot, "github", "acme-tpl");
    const beforeCacheEntries = readdirSync(cachedDir).sort();
    const beforeCacheDigest = treeDigest(cachedDir);

    const tarball = buildTemplateTarball(templateFiles("online-marker"));
    const firstChunk = tarball.subarray(0, Math.max(1, Math.floor(tarball.length / 4)));
    const started = deferred();
    const gate = deferred();

    const server = await startServer(async (req, res) => {
      if (req.method === "HEAD") {
        res.writeHead(200, { etag: '"etag-sigint"' });
        res.end();
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200, {
          "content-type": "application/gzip",
          "content-length": String(tarball.length),
        });
        res.write(firstChunk, () => started.resolve());
        await gate.promise;
        res.destroy();
        return;
      }
      res.writeHead(405);
      res.end();
    });
    process.env.GIGET_GITHUB_URL = server.url;

    const exitCodes: number[] = [];
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exitCodes.push(code ?? 0);
    }) as never);

    const run = createProject("demo", { force: true, template: "github:acme/tpl#v1", skipGitInit: true });

    await started.promise;
    await vi.waitFor(() => {
      const providerRoot = join(cacheRoot, "github");
      expect(readdirSync(providerRoot).some((name) => name.startsWith("scli-tmp-"))).toBe(true);
    }, { timeout: 5000 });

    process.emit("SIGINT");
    await vi.waitFor(() => {
      expect(exitCodes).toEqual([130]);
    }, { timeout: 5000 });

    if (process.platform !== "win32") {
      const providerRoot = join(cacheRoot, "github");
      expect(readdirSync(providerRoot).some((name) => name.startsWith("scli-tmp-"))).toBe(false);
    }

    try {
      gate.resolve();
      await expect(run).rejects.toThrow();
    } finally {
      // ensure gate released
    }

    await new Promise((resolve) => setTimeout(resolve, 60));
    const providerRoot = join(cacheRoot, "github");
    expect(readdirSync(providerRoot).some((name) => name.startsWith("scli-tmp-"))).toBe(false);
    expect(readdirSync(cachedDir).sort()).toEqual(beforeCacheEntries);
    expect(treeDigest(cachedDir)).toBe(beforeCacheDigest);
  });
});
