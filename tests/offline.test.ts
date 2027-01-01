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

vi.mock("../src/prompt.js", () => ({
  overwritePrompt: vi.fn(),
  templatePrompt: vi.fn(),
  projectNamePrompt: vi.fn(),
}));

vi.mock("../src/utils/loading.js", () => ({
  loadingFn: (fn: () => Promise<unknown>) => fn(),
}));

const { createProject, offlineHttpProvider } = await import("../src/create.js");

function leftovers(root: string): string[] {
  return readdirSync(root).filter((name) => name.includes(".staging-") || name.includes(".backup-"));
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

describe("createProject --offline template cache", () => {
  let root: string | undefined;
  let cacheRoot: string;
  let repoDirs: string[];
  let originalCwd: string;
  let originalConfigDir: string | undefined;
  let originalRegistry: string | undefined;
  let originalXdgCache: string | undefined;
  let originalStdinIsTTY: boolean | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    originalConfigDir = process.env.SANJING_CLI_CONFIG_DIR;
    originalRegistry = process.env.SANJING_CLI_REGISTRY;
    originalXdgCache = process.env.XDG_CACHE_HOME;
    originalStdinIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    root = mkdtempSync(join(tmpdir(), "s-cli-offline-"));
    const cacheHome = join(root, "cache-home");
    cacheRoot = gigetCacheRoot(cacheHome);
    repoDirs = [];
    process.env.XDG_CACHE_HOME = cacheHome;
    process.env.SANJING_CLI_CONFIG_DIR = join(root, "config");
    delete process.env.SANJING_CLI_REGISTRY;
    process.chdir(root);
  });

  afterEach(() => {
    process.chdir(originalCwd);
    restoreEnv("SANJING_CLI_CONFIG_DIR", originalConfigDir);
    restoreEnv("SANJING_CLI_REGISTRY", originalRegistry);
    restoreEnv("XDG_CACHE_HOME", originalXdgCache);
    Object.defineProperty(process.stdin, "isTTY", { value: originalStdinIsTTY, configurable: true });
    for (const dir of repoDirs) rmSync(dir, { recursive: true, force: true });
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  it("restores the cached template when the exact source and ref are present offline", async () => {
    const cached = writeCachedGithubTemplate(cacheRoot, "acme/tpl", "v1", templateFiles("v1-marker"));
    repoDirs.push(cached.dir);
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await createProject("offline-v1", { force: true, template: "github:acme/tpl#v1", offline: true, skipGitInit: true });

    const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    logSpy.mockRestore();
    expect(output).toContain("Offline mode: no network access.");
    expect(output).toContain("Registry cache: not available");

    const target = join(root!, "offline-v1");
    expect(readFileSync(join(target, "README.md"), "utf8")).toBe(
      `# offline-v1\n\nMarker: v1-marker\n`,
    );
    expect(readFileSync(join(target, "src", "main.ts"), "utf8")).toBe('export const marker = "v1-marker";\n');
    const pkg = JSON.parse(readFileSync(join(target, "package.json"), "utf8")) as { name: string };
    expect(pkg.name).toBe("offline-v1");
    expect(leftovers(root!)).toEqual([]);
  });

  it("restores root and subdirectory requests from one full repository offline cache entry", async () => {
    const cacheRoot = gigetCacheRoot(process.env.XDG_CACHE_HOME!);
    const repoDir = join(cacheRoot, "github", "acme-mono");
    mkdirSync(repoDir, { recursive: true });
    const tarPath = join(repoDir, "v1.tar.gz");
    const pkg = `${JSON.stringify({ name: "template-placeholder", version: "0.1.0" }, null, 2)}\n`;
    const files = {
      "package.json": pkg,
      "README.md": "# {{projectName}}\n\nMarker: root-marker\n",
      "packages/web/package.json": pkg,
      "packages/web/README.md": "# {{projectName}}\n\nMarker: web-marker\n",
      "packages/web/src/main.ts": 'export const marker = "web-marker";\n',
      "packages/api/package.json": pkg,
      "packages/api/README.md": "# {{projectName}}\n\nMarker: api-marker\n",
    };
    const tarball = buildTemplateTarball(files);
    writeFileSync(tarPath, tarball);
    const hash = createHash("sha256").update(tarball).digest("hex");
    writeFileSync(
      `${tarPath}.meta.json`,
      JSON.stringify(
        {
          version: 1,
          provider: "github",
          baseUrl: "https://api.github.com",
          repo: "acme/mono",
          ref: "v1",
          subdir: "/",
          source: "github:acme/mono#v1",
          sha256: hash,
          size: tarball.length,
        },
        null,
        2,
      ),
      "utf8",
    );
    writeFileSync(`${tarPath}.json`, JSON.stringify({ etag: "shared-full-archive" }), "utf8");
    repoDirs.push(repoDir);

    await createProject("root-mono", {
      force: true,
      template: "github:acme/mono#v1",
      offline: true,
      skipGitInit: true,
    });
    await createProject("web-mono", {
      force: true,
      template: "github:acme/mono/packages/web#v1",
      offline: true,
      skipGitInit: true,
    });
    await createProject("api-mono", {
      force: true,
      template: "github:acme/mono/packages/api#v1",
      offline: true,
      skipGitInit: true,
    });

    expect(readFileSync(join(root!, "root-mono", "README.md"), "utf8")).toBe(
      "# root-mono\n\nMarker: root-marker\n",
    );
    expect(readFileSync(join(root!, "web-mono", "README.md"), "utf8")).toBe("# web-mono\n\nMarker: web-marker\n");
    expect(readFileSync(join(root!, "web-mono", "src", "main.ts"), "utf8")).toBe('export const marker = "web-marker";\n');
    expect(readFileSync(join(root!, "api-mono", "README.md"), "utf8")).toBe("# api-mono\n\nMarker: api-marker\n");
    expect(existsSync(tarPath)).toBe(true);
    expect(readFileSync(`${tarPath}.json`, "utf8")).toBe(JSON.stringify({ etag: "shared-full-archive" }));
    expect(leftovers(root!)).toEqual([]);
  });

  it("uses --ref to select the exact cached ref instead of the source ref", async () => {
    const v1 = writeCachedGithubTemplate(cacheRoot, "acme/tpl", "v1", templateFiles("v1-marker"));
    const v2 = writeCachedGithubTemplate(cacheRoot, "acme/tpl", "v2", templateFiles("v2-marker"));
    repoDirs.push(v1.dir);

    await createProject("ref-offline", {
      force: true,
      template: "github:acme/tpl#v1",
      ref: "v2",
      offline: true,
      skipGitInit: true,
    });

    const target = join(root!, "ref-offline");
    expect(readFileSync(join(target, "src", "main.ts"), "utf8")).toBe('export const marker = "v2-marker";\n');
    expect(existsSync(join(v2.file))).toBe(true);
  });

  it("rejects a wrong ref with a clear offline error and leaves no target or staging around", async () => {
    const cached = writeCachedGithubTemplate(cacheRoot, "acme/tpl", "v1", templateFiles("v1-marker"));
    repoDirs.push(cached.dir);

    await expect(
      createProject("wrong-ref-app", { force: true, template: "github:acme/tpl#v9", offline: true, skipGitInit: true }),
    ).rejects.toThrow(/No cached template found for github:acme\/tpl#v9/);

    expect(existsSync(join(root!, "wrong-ref-app"))).toBe(false);
    expect(leftovers(root!)).toEqual([]);
  });

  it("rejects a different source that happens to share a template basename", async () => {
    const cached = writeCachedGithubTemplate(cacheRoot, "acme/tpl", "v1", templateFiles("v1-marker"));
    repoDirs.push(cached.dir);

    await expect(
      createProject("wrong-source-app", { force: true, template: "github:other/tpl#v1", offline: true, skipGitInit: true }),
    ).rejects.toThrow(/No cached template found for github:other\/tpl#v1/);

    expect(existsSync(join(root!, "wrong-source-app"))).toBe(false);
    expect(leftovers(root!)).toEqual([]);
  });

  it("rejects a cache collision from qa/team-repo when qa-team/repo is requested, even with --force", async () => {
    const cached = writeCachedGithubTemplate(cacheRoot, "qa/team-repo", "exact", templateFiles("qa-team-repo-marker"));
    repoDirs.push(cached.dir);
    const target = join(root!, "demo");
    mkdirSync(target);
    writeFileSync(join(target, "old"), "precious", "utf8");

    await expect(
      createProject("demo", {
        force: true,
        template: "github:qa-team/repo#old",
        ref: "exact",
        offline: true,
        skipGitInit: true,
      }),
    ).rejects.toThrow(/Cannot verify[\s\S]*github\/qa-team-repo\/exact\.tar\.gz/);

    expect(readdirSync(target)).toEqual(["old"]);
    expect(readFileSync(join(target, "old"), "utf8")).toBe("precious");
    expect(existsSync(join(target, "README.md"))).toBe(false);
    expect(leftovers(root!)).toEqual([]);
  });

  it("rejects the reverse collision and cannot bless an existing ambiguous cache from the current request", async () => {
    const cached = writeCachedGithubTemplate(cacheRoot, "qa-team/repo", "exact", templateFiles("qa-team-repo-marker"));
    repoDirs.push(cached.dir);

    await expect(
      createProject("reverse-app", {
        force: true,
        template: "github:qa/team-repo#old",
        ref: "exact",
        offline: true,
        skipGitInit: true,
      }),
    ).rejects.toThrow(/Cannot verify[\s\S]*github\/qa-team-repo\/exact\.tar\.gz/);
    expect(existsSync(join(root!, "reverse-app"))).toBe(false);

    await expect(
      createProject("exact-app", {
        force: true,
        template: "github:qa/team-repo#exact",
        offline: true,
        skipGitInit: true,
      }),
    ).rejects.toThrow(/Cannot verify[\s\S]*github\/qa-team-repo\/exact\.tar\.gz/);
    expect(existsSync(join(root!, "exact-app"))).toBe(false);
    expect(leftovers(root!)).toEqual([]);
  });

  it("rejects cache keys that collide through giget's non-alphanumeric normalization", async () => {
    const cached = writeCachedGithubTemplate(cacheRoot, "acme/my-tpl", "v1", templateFiles("dash-marker"));
    repoDirs.push(cached.dir);

    await expect(
      createProject("dot-app", { force: true, template: "github:acme/my.tpl#v1", offline: true, skipGitInit: true }),
    ).rejects.toThrow(/Cannot verify/);
    expect(existsSync(join(root!, "dot-app"))).toBe(false);
    expect(leftovers(root!)).toEqual([]);
  });

  it("does not accept a case-variant cache entry on case-insensitive filesystems", async () => {
    const cached = writeCachedGithubTemplate(cacheRoot, "acme/tpl", "v1", templateFiles("v1-marker"));
    repoDirs.push(cached.dir);

    await expect(
      createProject("case-app", { force: true, template: "github:ACME/tpl#v1", offline: true, skipGitInit: true }),
    ).rejects.toThrow(/No cached template found for github:ACME\/tpl#v1/);
    expect(existsSync(join(root!, "case-app"))).toBe(false);
    expect(leftovers(root!)).toEqual([]);
  });

  it("rejects a ref with relative path segments instead of following a normalized cache path", async () => {
    const cached = writeCachedGithubTemplate(cacheRoot, "acme/tpl", "v1", templateFiles("v1-marker"));
    repoDirs.push(cached.dir);

    await expect(
      createProject("unsafe-ref-app", {
        force: true,
        template: "github:acme/tpl#old",
        ref: "x/../v1",
        offline: true,
        skipGitInit: true,
      }),
    ).rejects.toThrow(/cannot safely map ref/);
    expect(existsSync(join(root!, "unsafe-ref-app"))).toBe(false);
    expect(leftovers(root!)).toEqual([]);
  });

  it("accepts a cache entry for a canonical multi-segment branch ref", async () => {
    const cached = writeCachedGithubTemplate(cacheRoot, "acme/tpl", "release/v1", templateFiles("branch-marker"));
    repoDirs.push(cached.dir);

    await createProject("branch-app", {
      force: true,
      template: "github:acme/tpl#release/v1",
      offline: true,
      skipGitInit: true,
    });

    expect(readFileSync(join(root!, "branch-app", "src", "main.ts"), "utf8")).toBe(
      'export const marker = "branch-marker";\n',
    );
    expect(leftovers(root!)).toEqual([]);
  });

  it("rejects a source that cannot be mapped to a hosted provider cache entry", async () => {
    await expect(
      createProject("scp-app", {
        force: true,
        template: "git@github.com:acme/tpl.git#v1",
        offline: true,
        skipGitInit: true,
      }),
    ).rejects.toThrow(/cannot reliably map template source/);
    expect(existsSync(join(root!, "scp-app"))).toBe(false);
  });

  it("keeps an existing target directory untouched when the offline cache misses", async () => {
    const target = join(root!, "existing-app");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "precious", "utf8");

    await expect(
      createProject("existing-app", { force: true, template: "github:acme/tpl#missing", offline: true, skipGitInit: true }),
    ).rejects.toThrow(/No cached template found/);

    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("precious");
    expect(existsSync(join(target, "package.json"))).toBe(false);
    expect(leftovers(root!)).toEqual([]);
  });

  it("maps raw HTTP(S) templates to a URL-specific provider identity without claiming a cache hit for another source", () => {
    const first = offlineHttpProvider("https://one.example/tpl.tar.gz");
    const same = offlineHttpProvider("https://one.example/tpl.tar.gz");
    const otherHost = offlineHttpProvider("https://two.example/tpl.tar.gz");
    const otherQuery = offlineHttpProvider("https://one.example/tpl.tar.gz?token=abc");

    expect(first.name).toBe(same.name);
    expect(first.version).toBe(same.version);
    expect(first.name).not.toBe(otherHost.name);
    expect(first.version).not.toBe(otherHost.version);
    expect(first.version).not.toBe(otherQuery.version);
    expect(first.name).toMatch(/^tpl\.tar\.gz-[0-9a-f]{12}$/);
    expect(first.version).toMatch(/^[0-9a-f]{64}$/);
    expect(first.tar).toBe("https://one.example/tpl.tar.gz");
  });
});
