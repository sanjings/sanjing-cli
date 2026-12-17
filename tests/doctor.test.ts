import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  createDefaultProbes,
  formatDoctorReport,
  probeCache,
  probeConfig,
  runDoctorChecks,
  type DoctorCheck,
  type DoctorProbes,
  type DoctorReport,
} from "../src/utils/doctor.js";

function makeProbes(overrides: Partial<DoctorProbes> = {}): DoctorProbes {
  return {
    nodeVersion: "22.23.3",
    packageManagers: [{ name: "pnpm", version: "9.15.0" }],
    gitVersion: "2.39.3",
    config: { path: "/tmp/s-cli/config.json", status: "missing" },
    cache: { path: "/tmp/s-cli/registry-cache.json", status: "missing" },
    fetchRegistry: vi.fn().mockResolvedValue([]),
    env: {},
    ...overrides,
  };
}

function getCheck(report: DoctorReport, id: DoctorCheck["id"]): DoctorCheck {
  const found = report.checks.find((check) => check.id === id);
  if (!found) throw new Error(`missing check ${id}`);
  return found;
}

describe("runDoctorChecks", () => {
  it("passes everything on a healthy machine with no config or registry", async () => {
    const report = await runDoctorChecks(makeProbes());

    expect(report.ok).toBe(true);
    expect(report).toMatchObject({ passCount: 6, warnCount: 0, failCount: 0 });
    expect(report.checks.map((check) => check.status)).toEqual(["pass", "pass", "pass", "pass", "pass", "pass"]);
    expect(getCheck(report, "config").detail).toContain("using the default configuration");
    expect(getCheck(report, "registry").detail).toContain("using built-in templates");
  });

  it("fails on Node.js versions below 20 and on unparsable versions", async () => {
    const old = await runDoctorChecks(makeProbes({ nodeVersion: "18.19.0" }));
    expect(old.ok).toBe(false);
    const oldCheck = getCheck(old, "node");
    expect(oldCheck.status).toBe("fail");
    expect(oldCheck.detail).toContain("below the required >=20.0.0");
    expect(oldCheck.suggestion).toContain("Upgrade Node.js");

    const broken = await runDoctorChecks(makeProbes({ nodeVersion: "not-a-version" }));
    expect(getCheck(broken, "node").status).toBe("fail");

    const exact = await runDoctorChecks(makeProbes({ nodeVersion: "20.0.0" }));
    expect(getCheck(exact, "node").status).toBe("pass");

    const withPrefix = await runDoctorChecks(makeProbes({ nodeVersion: "v22.1.0" }));
    expect(getCheck(withPrefix, "node").status).toBe("pass");
  });

  it("fails when no package manager is available", async () => {
    const report = await runDoctorChecks(makeProbes({ packageManagers: [] }));

    expect(report.ok).toBe(false);
    const check = getCheck(report, "package-managers");
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("No package manager found");
    expect(check.suggestion).toContain("pnpm, yarn or npm");
  });

  it("lists every detected package manager with its version", async () => {
    const report = await runDoctorChecks(
      makeProbes({
        packageManagers: [
          { name: "pnpm", version: "9.15.0" },
          { name: "yarn", version: "1.22.22" },
          { name: "npm", version: "10.9.0" },
        ],
      }),
    );

    const check = getCheck(report, "package-managers");
    expect(check.status).toBe("pass");
    expect(check.detail).toContain("pnpm 9.15.0, yarn 1.22.22, npm 10.9.0");
  });

  it("warns without failing when git is missing", async () => {
    const report = await runDoctorChecks(makeProbes({ gitVersion: undefined }));

    expect(report.ok).toBe(true);
    const check = getCheck(report, "git");
    expect(check.status).toBe("warn");
    expect(check.detail).toContain("git was not found");
    expect(check.suggestion).toContain("--git");
    expect(check.suggestion).toContain("git init");
  });

  it("passes a valid config file and reports its local templates", async () => {
    const report = await runDoctorChecks(
      makeProbes({
        config: {
          path: "/home/u/.sanjing-cli/config.json",
          status: "ok",
          templateCount: 2,
          registryUrl: "https://example.com/templates.json",
        },
      }),
    );

    const check = getCheck(report, "config");
    expect(check.status).toBe("pass");
    expect(check.detail).toContain("/home/u/.sanjing-cli/config.json");
    expect(check.detail).toContain("2 local template(s)");
    expect(check.detail).toContain("remote registry configured");
  });

  it("fails on a corrupt config file with the file path and a fix suggestion", async () => {
    const report = await runDoctorChecks(
      makeProbes({
        config: {
          path: "/home/u/.sanjing-cli/config.json",
          status: "invalid",
          error: "Invalid config file /home/u/.sanjing-cli/config.json: Unexpected token",
        },
      }),
    );

    expect(report.ok).toBe(false);
    const check = getCheck(report, "config");
    expect(check.status).toBe("fail");
    expect(check.detail).toContain("/home/u/.sanjing-cli/config.json");
    expect(check.detail).toContain("Unexpected token");
    expect(check.suggestion).toContain("delete the file");
  });

  it("reports a healthy registry cache", async () => {
    const report = await runDoctorChecks(
      makeProbes({
        cache: {
          path: "/home/u/.sanjing-cli/registry-cache.json",
          status: "ok",
          url: "https://example.com/templates.json",
          fetchedAt: "2026-01-01T00:00:00.000Z",
          templateCount: 3,
        },
      }),
    );

    const check = getCheck(report, "registry-cache");
    expect(check.status).toBe("pass");
    expect(check.detail).toContain("3 template(s)");
    expect(check.detail).toContain("2026-01-01T00:00:00.000Z");
  });

  it("warns on a corrupt cache file and keeps the run non-blocking", async () => {
    const report = await runDoctorChecks(
      makeProbes({
        cache: { path: "/home/u/.sanjing-cli/registry-cache.json", status: "invalid", error: "Unexpected token" },
      }),
    );

    expect(report.ok).toBe(true);
    const check = getCheck(report, "registry-cache");
    expect(check.status).toBe("warn");
    expect(check.detail).toContain("unreadable");
    expect(check.suggestion).toContain("registry sync");
  });

  it("warns when the cache belongs to a different registry URL", async () => {
    const report = await runDoctorChecks(
      makeProbes({
        registryUrl: "https://example.com/new.json",
        cache: {
          path: "/home/u/.sanjing-cli/registry-cache.json",
          status: "ok",
          url: "https://example.com/old.json",
          fetchedAt: "2026-01-01T00:00:00.000Z",
          templateCount: 1,
        },
        fetchRegistry: vi.fn().mockResolvedValue([{ name: "team-tpl", source: "github:acme/team-tpl" }]),
      }),
    );

    const check = getCheck(report, "registry-cache");
    expect(check.status).toBe("warn");
    expect(check.detail).toContain("ignored");
    expect(check.detail).toContain("https://example.com/new.json");
  });

  it("passes when the configured remote registry is reachable", async () => {
    const fetchRegistry = vi.fn().mockResolvedValue([{ name: "team-tpl", source: "github:acme/team-tpl" }]);
    const report = await runDoctorChecks(
      makeProbes({ registryUrl: "https://example.com/templates.json", fetchRegistry }),
    );

    expect(fetchRegistry).toHaveBeenCalledWith("https://example.com/templates.json");
    const check = getCheck(report, "registry");
    expect(check.status).toBe("pass");
    expect(check.detail).toContain("reachable");
    expect(check.detail).toContain("1 template(s)");
  });

  it("warns when the remote registry fails and notes the fallback", async () => {
    const fetchRegistry = vi.fn().mockRejectedValue(new Error("HTTP 404 Not Found"));
    const noCache = await runDoctorChecks(
      makeProbes({ registryUrl: "https://example.com/templates.json", fetchRegistry }),
    );

    expect(noCache.ok).toBe(true);
    const noCacheCheck = getCheck(noCache, "registry");
    expect(noCacheCheck.status).toBe("warn");
    expect(noCacheCheck.detail).toContain("HTTP 404 Not Found");
    expect(noCacheCheck.detail).toContain("built-in templates");
    expect(noCacheCheck.suggestion).toContain("registry sync");

    const withCache = await runDoctorChecks(
      makeProbes({
        registryUrl: "https://example.com/templates.json",
        fetchRegistry: vi.fn().mockRejectedValue(new Error("request timed out")),
        cache: {
          path: "/home/u/.sanjing-cli/registry-cache.json",
          status: "ok",
          url: "https://example.com/templates.json",
          fetchedAt: "2026-01-01T00:00:00.000Z",
          templateCount: 2,
        },
      }),
    );
    expect(getCheck(withCache, "registry").detail).toContain("2 cached template(s)");
  });

  it("flags schema errors from the remote registry as a warning with the reason", async () => {
    const fetchRegistry = vi
      .fn()
      .mockRejectedValue(new Error("registry: templates[0].source: expected a non-empty string"));
    const report = await runDoctorChecks(
      makeProbes({ registryUrl: "https://example.com/templates.json", fetchRegistry }),
    );

    const check = getCheck(report, "registry");
    expect(check.status).toBe("warn");
    expect(check.detail).toContain("templates[0].source");
  });

  it("redacts Tokens from the environment and credentials embedded in URLs", async () => {
    const secretUrl = "https://alice:super-pass@example.com/templates.json?access_token=ghp_secret123";
    const fetchRegistry = vi.fn().mockRejectedValue(new Error(`Failed to fetch ${secretUrl} with token ghp_secret123`));
    const report = await runDoctorChecks(
      makeProbes({
        registryUrl: secretUrl,
        fetchRegistry,
        env: { GITHUB_TOKEN: "ghp_secret123", GIGET_AUTH: "giget-secret" },
      }),
    );

    const check = getCheck(report, "registry");
    expect(check.detail).not.toContain("super-pass");
    expect(check.detail).not.toContain("alice:super-pass");
    expect(check.detail).not.toContain("ghp_secret123");
    expect(check.detail).toContain("https://***@example.com/templates.json");
    expect(check.detail).toContain("***");
  });
});

describe("formatDoctorReport", () => {
  it("prints PASS/WARN/FAIL lines, suggestions and a summary", async () => {
    const report = await runDoctorChecks(
      makeProbes({
        nodeVersion: "18.19.0",
        gitVersion: undefined,
      }),
    );

    const text = formatDoctorReport(report).join("\n");
    expect(text).toContain("s-cli doctor");
    expect(text).toContain("PASS Package managers");
    expect(text).toContain("WARN Git");
    expect(text).toContain("FAIL Node.js");
    expect(text).toContain("→");
    expect(text).toContain("Summary: 4 passed, 1 warning(s), 1 failed.");
    expect(text).toContain("Fix the failed check(s)");

    const healthy = await runDoctorChecks(makeProbes());
    const healthyText = formatDoctorReport(healthy).join("\n");
    expect(healthyText).toContain("Summary: 6 passed, 0 warning(s), 0 failed.");
    expect(healthyText).not.toContain("Fix the failed check(s)");
  });
});

describe("default probes", () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it("detects a missing, a valid and a corrupt config file in the config dir", () => {
    dir = mkdtempSync(join(tmpdir(), "s-cli-doctor-"));
    const env = { SANJING_CLI_CONFIG_DIR: dir };

    expect(probeConfig(env)).toMatchObject({ status: "missing", path: join(dir, "config.json") });

    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        registry: { url: "https://example.com/templates.json" },
        templates: [{ name: "local-tpl", source: "github:acme/local-tpl" }],
      }),
      "utf8",
    );
    expect(probeConfig(env)).toMatchObject({
      status: "ok",
      templateCount: 1,
      registryUrl: "https://example.com/templates.json",
    });

    writeFileSync(join(dir, "config.json"), "{ broken", "utf8");
    const corrupt = probeConfig(env);
    expect(corrupt.status).toBe("invalid");
    expect(corrupt.error).not.toContain("Invalid config file");
    expect(corrupt.error).toBeTruthy();
  });

  it("detects a missing, a valid and a corrupt registry cache", () => {
    dir = mkdtempSync(join(tmpdir(), "s-cli-doctor-"));
    const env = { SANJING_CLI_CONFIG_DIR: dir };

    expect(probeCache(env)).toMatchObject({ status: "missing", path: join(dir, "registry-cache.json") });

    writeFileSync(
      join(dir, "registry-cache.json"),
      JSON.stringify({
        url: "https://example.com/templates.json",
        fetchedAt: "2026-01-01T00:00:00.000Z",
        templates: [{ name: "team-tpl", source: "github:acme/team-tpl" }],
      }),
      "utf8",
    );
    expect(probeCache(env)).toMatchObject({
      status: "ok",
      url: "https://example.com/templates.json",
      templateCount: 1,
    });

    writeFileSync(join(dir, "registry-cache.json"), JSON.stringify({ url: "x" }), "utf8");
    const invalid = probeCache(env);
    expect(invalid.status).toBe("invalid");

    mkdirSync(join(dir, "nested"), { recursive: true });
    writeFileSync(join(dir, "registry-cache.json"), "{ broken", "utf8");
    expect(probeCache(env).status).toBe("invalid");
  });

  it("builds probes from the environment and routes registry fetches through the injected fetch", async () => {
    dir = mkdtempSync(join(tmpdir(), "s-cli-doctor-"));
    const fetchImpl = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      statusText: "",
      json: () => Promise.resolve({ templates: [{ name: "team-tpl", source: "github:acme/team-tpl" }] }),
    });
    const probes = createDefaultProbes(
      {
        SANJING_CLI_CONFIG_DIR: dir,
        SANJING_CLI_REGISTRY: "https://example.com/templates.json",
      },
      { fetchImpl: fetchImpl as unknown as typeof fetch },
    );

    expect(probes.nodeVersion).toBe(process.versions.node);
    expect(probes.registryUrl).toBe("https://example.com/templates.json");
    expect(probes.config.path).toBe(join(dir, "config.json"));
    await expect(probes.fetchRegistry("https://example.com/templates.json")).resolves.toEqual([
      { name: "team-tpl", source: "github:acme/team-tpl" },
    ]);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
