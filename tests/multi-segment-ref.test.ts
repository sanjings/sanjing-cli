import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import {
  buildTemplateTarball,
  gigetCacheRoot,
  templateFiles,
} from "./helpers/giget-cache.js";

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

describe("multi-segment ref online cache", () => {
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

    root = mkdtempSync(join(tmpdir(), "s-cli-multiseg-"));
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

  it("downloads and caches multi-segment ref without scli-tmp residue", async () => {
    const cacheRoot = gigetCacheRoot(process.env.XDG_CACHE_HOME!);
    const tarball = buildTemplateTarball(templateFiles("multi-marker"));
    const server = await startServer((req, res) => {
      if (req.method === "HEAD") {
        res.writeHead(200, { etag: '"etag-multi"' });
        res.end();
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200, {
          "content-type": "application/gzip",
          "content-length": String(tarball.length),
        });
        res.end(tarball);
        return;
      }
      res.writeHead(405);
      res.end();
    });
    process.env.GIGET_GITHUB_URL = server.url;

    await createProject("multi-app", { force: true, template: "github:acme/tpl#release/v1", skipGitInit: true });

    const cacheFile = join(cacheRoot, "github", "acme-tpl", "release", "v1.tar.gz");
    expect(existsSync(cacheFile)).toBe(true);
    expect(existsSync(`${cacheFile}.meta.json`)).toBe(true);
    expect(readFileSync(join(work, "multi-app", "README.md"), "utf8")).toContain("multi-marker");

    const providerRoot = join(cacheRoot, "github");
    expect(readdirSync(providerRoot).some((name) => name.startsWith("scli-tmp-"))).toBe(false);
  });

  it("rejects truncated multi-segment ref without leaving empty release/ or scli-tmp", async () => {
    const cacheRoot = gigetCacheRoot(process.env.XDG_CACHE_HOME!);
    const tarball = buildTemplateTarball(templateFiles("multi-broken"));
    const server = await startServer((req, res) => {
      if (req.method === "HEAD") {
        req.socket.destroy();
        return;
      }
      if (req.method === "GET") {
        res.writeHead(200, {
          "content-type": "application/gzip",
          "content-length": String(tarball.length),
        });
        res.write(tarball.subarray(0, Math.max(1, Math.floor(tarball.length / 2))), () => {
          res.destroy();
        });
        return;
      }
      res.writeHead(405);
      res.end();
    });
    process.env.GIGET_GITHUB_URL = server.url;

    await expect(
      createProject("multi-fail", { force: true, template: "github:acme/tpl#release/v1", skipGitInit: true }),
    ).rejects.toThrow();

    await new Promise((resolve) => setTimeout(resolve, 60));

    const providerRoot = join(cacheRoot, "github");
    expect(readdirSync(providerRoot).some((name) => name.startsWith("scli-tmp-"))).toBe(false);
    const releaseDir = join(cacheRoot, "github", "acme-tpl", "release");
    expect(existsSync(releaseDir)).toBe(false);
    expect(existsSync(join(cacheRoot, "github", "acme-tpl"))).toBe(false);
  });
});
