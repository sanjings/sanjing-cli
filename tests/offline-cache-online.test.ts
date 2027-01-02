import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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

const fsState = vi.hoisted(() => ({
  captureMetadata: false,
  metaWrites: [] as string[],
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const actualWrite = actual.writeFileSync as unknown as (
    path: string,
    data: string | Uint8Array,
    options?: unknown,
  ) => void;
  return {
    ...actual,
    writeFileSync: (path: string, data: string | Uint8Array, options?: unknown): void => {
      if (fsState.captureMetadata && typeof path === "string" && path.includes(".meta.json")) {
        fsState.metaWrites.push(typeof data === "string" ? data : Buffer.from(data).toString("utf8"));
      }
      actualWrite(path, data, options);
    },
  };
});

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

function stagingLeftovers(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.includes(".staging-") || name.includes(".backup-"));
}

function filesContaining(dir: string, needle: string): string[] {
  const hits: string[] = [];
  const walk = (current: string): void => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && readFileSync(full, "utf8").includes(needle)) hits.push(full);
    }
  };
  walk(dir);
  return hits.sort();
}

describe("online template downloads keep offline cache safe", () => {
  let root: string | undefined;
  let work: string;
  let originalCwd: string;
  let originalHome: string | undefined;
  let originalXdg: string | undefined;
  let originalGigetGithub: string | undefined;
  let originalGigetRegistry: string | undefined;
  let originalGigetAuth: string | undefined;
  let originalGithubToken: string | undefined;
  let originalGitlabToken: string | undefined;
  let originalConfigDir: string | undefined;
  let originalRegistry: string | undefined;
  let originalTemp: string | undefined;
  let originalTmp: string | undefined;
  let servers: Server[] = [];

  beforeEach(() => {
    originalCwd = process.cwd();
    originalHome = process.env.HOME;
    originalXdg = process.env.XDG_CACHE_HOME;
    originalGigetGithub = process.env.GIGET_GITHUB_URL;
    originalGigetRegistry = process.env.GIGET_REGISTRY;
    originalGigetAuth = process.env.GIGET_AUTH;
    originalGithubToken = process.env.GITHUB_TOKEN;
    originalGitlabToken = process.env.GITLAB_TOKEN;
    originalConfigDir = process.env.SANJING_CLI_CONFIG_DIR;
    originalRegistry = process.env.SANJING_CLI_REGISTRY;
    originalTemp = process.env.TEMP;
    originalTmp = process.env.TMP;

    root = mkdtempSync(join(tmpdir(), "s-cli-online-"));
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
    delete process.env.GIGET_REGISTRY;
    delete process.env.GIGET_AUTH;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GITLAB_TOKEN;
    fsState.captureMetadata = false;
    fsState.metaWrites = [];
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
    restoreEnv("GIGET_REGISTRY", originalGigetRegistry);
    restoreEnv("GIGET_AUTH", originalGigetAuth);
    restoreEnv("GITHUB_TOKEN", originalGithubToken);
    restoreEnv("GITLAB_TOKEN", originalGitlabToken);
    restoreEnv("SANJING_CLI_CONFIG_DIR", originalConfigDir);
    restoreEnv("SANJING_CLI_REGISTRY", originalRegistry);
    restoreEnv("TEMP", originalTemp);
    restoreEnv("TMP", originalTmp);
    vi.restoreAllMocks();
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  async function startServer(
    handler: (req: IncomingMessage, res: ServerResponse) => void,
  ): Promise<{ url: string }> {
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

  it("never persists a synthetic percent-encoded token from GIGET_GITHUB_URL in cache metadata", async () => {
    const synthetic = "QA_SYNTHETIC_TOKEN_7C1D9A";
    const tarball = buildTemplateTarball(templateFiles("leak-marker"));
    const server = await startServer((req, res) => {
      if (req.method === "HEAD") {
        res.writeHead(200, { etag: '"etag-leak-test"' });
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
    process.env.GIGET_GITHUB_URL = `${server.url}/?%74oken=${synthetic}`;

    fsState.metaWrites = [];
    fsState.captureMetadata = true;
    await createProject("leak-app", { force: true, template: "github:acme/tpl#v1", skipGitInit: true });
    fsState.captureMetadata = false;

    expect(readFileSync(join(work, "leak-app", "README.md"), "utf8")).toContain("leak-marker");

    const cacheRoot = gigetCacheRoot(process.env.XDG_CACHE_HOME!);
    const metaPath = join(cacheRoot, "github", "acme-tpl", "v1.tar.gz.meta.json");
    expect(fsState.metaWrites.length, "metadata writes were intercepted").toBeGreaterThan(0);
    expect(existsSync(metaPath), "verified metadata was persisted").toBe(true);

    for (const captured of fsState.metaWrites) {
      expect.soft(captured, "metadata write payload leaks the token").not.toContain(synthetic);
    }
    const finalMeta = readFileSync(metaPath, "utf8");
    expect.soft(finalMeta, "final metadata file leaks the token").not.toContain(synthetic);
    expect.soft(filesContaining(cacheRoot, synthetic), "cache files leak the token").toEqual([]);
    expect.soft(filesContaining(join(work, "leak-app"), synthetic), "project files leak the token").toEqual([]);
  });

  it("keeps online raw HTTP tarballs, JSON descriptors, and local non-hosted templates working", async () => {
    const tarball = buildTemplateTarball(templateFiles("online-http-marker"));
    let baseUrl = "";
    const server = await startServer((req, res) => {
      const url = new URL(req.url ?? "/", baseUrl || "http://127.0.0.1");
      if (url.pathname === "/descriptor.json") {
        if (req.method === "GET") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              name: "descriptor-template",
              version: "v1",
              tar: `${baseUrl}/archive.tar.gz`,
            }),
          );
        } else {
          res.writeHead(405);
          res.end();
        }
        return;
      }
      if (url.pathname === "/archive.tar.gz" || url.pathname === "/tarball.tar.gz") {
        if (req.method === "HEAD") {
          res.writeHead(200, { "content-type": "application/octet-stream" });
          res.end();
          return;
        }
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": String(tarball.length),
        });
        res.end(tarball);
        return;
      }
      res.writeHead(404);
      res.end("not found");
    });
    baseUrl = server.url;

    await createProject("raw-http-app", {
      force: true,
      template: `${server.url}/tarball.tar.gz`,
      skipGitInit: true,
    });
    await createProject("json-desc-app", {
      force: true,
      template: `${server.url}/descriptor.json`,
      skipGitInit: true,
    });

    const localTemplate = join(root!, "local-online-template");
    mkdirSync(join(localTemplate, "src"), { recursive: true });
    writeFileSync(join(localTemplate, "package.json"), JSON.stringify({ name: "placeholder", version: "0.1.0" }), "utf8");
    writeFileSync(join(localTemplate, "README.md"), "# {{projectName}}\n\nMarker: local-online\n", "utf8");
    writeFileSync(join(localTemplate, "src", "main.ts"), 'export const marker = "local-online";\n', "utf8");
    await createProject("local-online-app", {
      force: true,
      template: localTemplate,
      skipGitInit: true,
    });

    expect(readFileSync(join(work, "raw-http-app", "README.md"), "utf8")).toContain("online-http-marker");
    expect(readFileSync(join(work, "json-desc-app", "README.md"), "utf8")).toContain("online-http-marker");
    const rawPkg = JSON.parse(readFileSync(join(work, "raw-http-app", "package.json"), "utf8")) as { name: string };
    const descPkg = JSON.parse(readFileSync(join(work, "json-desc-app", "package.json"), "utf8")) as { name: string };
    const localPkg = JSON.parse(readFileSync(join(work, "local-online-app", "package.json"), "utf8")) as {
      name: string;
    };
    expect(rawPkg.name).toBe("raw-http-app");
    expect(descPkg.name).toBe("json-desc-app");
    expect(localPkg.name).toBe("local-online-app");
    expect(readFileSync(join(work, "local-online-app", "README.md"), "utf8")).toContain("# local-online-app");
    expect(stagingLeftovers(work)).toEqual([]);
  });

  it("keeps target, valid cache, and metadata intact when HEAD fails and GET returns a truncated 200 stream with --force", async () => {
    const cacheRoot = gigetCacheRoot(process.env.XDG_CACHE_HOME!);
    const cached = writeCachedGithubTemplate(cacheRoot, "acme/tpl", "v1", templateFiles("old-valid-cache"));
    const target = join(work, "demo");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "old-target-content", "utf8");
    const beforeWorkEntries = readdirSync(work);
    const beforeCacheEntries = readdirSync(cached.dir).sort();
    const beforeTargetDigest = treeDigest(target);
    const beforeCacheDigest = treeDigest(cached.dir);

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

    await expect(
      createProject("demo", { force: true, template: "github:acme/tpl#v1", skipGitInit: true }),
    ).rejects.toThrow();

    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("old-target-content");
    expect(treeDigest(target)).toBe(beforeTargetDigest);
    expect(readdirSync(work)).toEqual(beforeWorkEntries);
    expect(stagingLeftovers(work)).toEqual([]);
    expect(readdirSync(cached.dir).sort()).toEqual(beforeCacheEntries);
    expect(treeDigest(cached.dir)).toBe(beforeCacheDigest);
    expect(readdirSync(cached.dir).some((name) => name.includes(".tmp-") || name.includes(".bak-"))).toBe(false);
    const providerRoot = join(cacheRoot, "github");
    if (existsSync(providerRoot)) {
      expect(readdirSync(providerRoot).some((name) => name.startsWith("scli-tmp-"))).toBe(false);
    }
  });
});
