import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { checkTemplate } from "../src/template-commands.js";

describe("checkTemplate", () => {
  let root: string;
  let originalCwd: string;
  let originalConfigDir: string | undefined;
  let originalRegistry: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    originalConfigDir = process.env.SANJING_CLI_CONFIG_DIR;
    originalRegistry = process.env.SANJING_CLI_REGISTRY;
    root = mkdtempSync(join(tmpdir(), "s-cli-check-"));
    process.chdir(root);
    process.env.SANJING_CLI_CONFIG_DIR = join(root, "config");
    delete process.env.SANJING_CLI_REGISTRY;
  });

  afterEach(() => {
    process.chdir(originalCwd);
    if (originalConfigDir === undefined) delete process.env.SANJING_CLI_CONFIG_DIR;
    else process.env.SANJING_CLI_CONFIG_DIR = originalConfigDir;
    if (originalRegistry === undefined) delete process.env.SANJING_CLI_REGISTRY;
    else process.env.SANJING_CLI_REGISTRY = originalRegistry;
    rmSync(root, { recursive: true, force: true });
  });

  it("passes a valid local template directory", async () => {
    const dir = join(root, "tpl");
    mkdirSync(dir);
    writeFileSync(join(dir, "package.json"), JSON.stringify({ name: "tpl" }), "utf8");
    const result = await checkTemplate(dir);
    expect(result.ok).toBe(true);
    expect(result.checks[0]?.status).toBe("pass");
  });

  it("fails when the directory is missing", async () => {
    const result = await checkTemplate(join(root, "missing"));
    expect(result.ok).toBe(false);
    expect(process.exitCode).toBe(1);
    process.exitCode = 0;
  });

  it("fails when package.json is missing", async () => {
    const dir = join(root, "tpl");
    mkdirSync(dir);
    const result = await checkTemplate(dir);
    expect(result.ok).toBe(false);
    process.exitCode = 0;
  });

  it("fails when package.json is not an object", async () => {
    const dir = join(root, "tpl");
    mkdirSync(dir);
    for (const value of ["null", "[]", "123"]) {
      writeFileSync(join(dir, "package.json"), value, "utf8");
      const result = await checkTemplate(dir);
      expect(result.ok).toBe(false);
      process.exitCode = 0;
    }
  });

  it("emits JSON and sets exit code on failure", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const dir = join(root, "missing");
    const result = await checkTemplate(dir, true);
    expect(result.ok).toBe(false);
    const parsed = JSON.parse(logSpy.mock.calls.map((call) => call.join(" ")).join("\n")) as { ok: boolean; checks: unknown[] };
    expect(parsed.ok).toBe(false);
    expect(Array.isArray(parsed.checks)).toBe(true);
    logSpy.mockRestore();
    process.exitCode = 0;
  });

  it("fails when the registry is unreachable", async () => {
    process.env.SANJING_CLI_REGISTRY = "http://127.0.0.1:1/templates.json";
    const result = await checkTemplate();
    expect(result.ok).toBe(false);
    process.exitCode = 0;
  });
});
