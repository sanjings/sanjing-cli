import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../src/prompt.js", () => ({
  overwritePrompt: vi.fn(),
  templatePrompt: vi.fn(),
  projectNamePrompt: vi.fn(),
}));

/** 集成测试不需要转圈动画：直接执行被包裹的任务。 */
vi.mock("../src/utils/loading.js", () => ({
  loadingFn: (fn: () => Promise<unknown>) => fn(),
}));

const { createProject } = await import("../src/create.js");
const { overwritePrompt, templatePrompt, projectNamePrompt } = await import("../src/prompt.js");

const overwritePromptMock = overwritePrompt as Mock;
const templatePromptMock = templatePrompt as Mock;
const projectNamePromptMock = projectNamePrompt as Mock;

const originalCwd = process.cwd();
let originalStdinIsTTY: boolean | undefined;

function createTemplate(root: string): string {
  const tpl = join(root, "template");
  mkdirSync(join(tpl, "src"), { recursive: true });
  mkdirSync(join(tpl, "node_modules", "ignored"), { recursive: true });

  writeFileSync(
    join(tpl, "package.json"),
    `${JSON.stringify(
      {
        name: "template-placeholder",
        version: "0.1.0",
        packageManager: "pnpm@9.15.0",
        scripts: { dev: "vite" },
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  writeFileSync(join(tpl, "README.md"), "# {{projectName}}\n\nBy {{author}} ({{year}})\n", "utf8");
  writeFileSync(join(tpl, ".env.example"), "APP_NAME={{projectName}}\n", "utf8");
  writeFileSync(join(tpl, "src", "config.ts"), 'export const appName = "{{projectName}}";\n', "utf8");
  writeFileSync(join(tpl, "node_modules", "ignored", "index.js"), "module.exports = 1;\n", "utf8");

  return tpl;
}

function stagingLeftovers(root: string): string[] {
  return readdirSync(root).filter((name) => name.includes(".staging-") || name.includes(".backup-"));
}

describe("createProject integration pipeline", () => {
  let root: string | undefined;

  beforeEach(() => {
    originalStdinIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    root = mkdtempSync(join(tmpdir(), "s-cli-integration-"));
    process.chdir(root);
    vi.stubEnv("SANJING_CLI_CONFIG_DIR", join(root, "config"));
    vi.stubEnv("SANJING_CLI_REGISTRY", "");
    vi.stubEnv("npm_init_author_name", "Integration Tester");
    overwritePromptMock.mockReset();
    templatePromptMock.mockReset();
    projectNamePromptMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    process.chdir(originalCwd);
    Object.defineProperty(process.stdin, "isTTY", { value: originalStdinIsTTY, configurable: true });
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  it("creates a project from a local template, rendering placeholders and rewriting package.json", async () => {
    const tpl = createTemplate(root!);

    await createProject("my-app", { force: true, template: tpl, skipGitInit: true });

    const target = join(root!, "my-app");
    const pkg = JSON.parse(readFileSync(join(target, "package.json"), "utf8")) as Record<string, unknown>;
    expect(pkg).toEqual({
      name: "my-app",
      version: "0.1.0",
      packageManager: "pnpm@9.15.0",
      scripts: { dev: "vite" },
    });

    const year = String(new Date().getFullYear());
    expect(readFileSync(join(target, "README.md"), "utf8")).toBe(`# my-app\n\nBy Integration Tester (${year})\n`);
    expect(readFileSync(join(target, ".env.example"), "utf8")).toBe("APP_NAME=my-app\n");
    expect(readFileSync(join(target, "src", "config.ts"), "utf8")).toBe('export const appName = "my-app";\n');
    expect(existsSync(join(target, "node_modules"))).toBe(false);
    expect(existsSync(join(target, ".git"))).toBe(false);
    expect(stagingLeftovers(root!)).toEqual([]);
  });

  it("keeps the existing directory when the user declines to overwrite it", async () => {
    const target = join(root!, "my-app");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "old-content", "utf8");
    overwritePromptMock.mockResolvedValue(false);

    await createProject("my-app", { template: createTemplate(root!) });

    expect(overwritePromptMock).toHaveBeenCalledTimes(1);
    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("old-content");
    expect(existsSync(join(target, "package.json"))).toBe(false);
    expect(stagingLeftovers(root!)).toEqual([]);
  });

  it("exits quietly when template selection is cancelled", async () => {
    templatePromptMock.mockRejectedValue(new Error("User cancelled"));

    await createProject("cancelled-app", { skipGitInit: true });

    expect(existsSync(join(root!, "cancelled-app"))).toBe(false);
    expect(stagingLeftovers(root!)).toEqual([]);
  });

  it("rolls back and leaves the existing directory intact when fetching the template fails", async () => {
    const target = join(root!, "my-app");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "old-content", "utf8");

    await expect(createProject("my-app", { force: true, template: join(root!, "missing-template") })).rejects.toThrow();

    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("old-content");
    expect(existsSync(join(target, "package.json"))).toBe(false);
    expect(stagingLeftovers(root!)).toEqual([]);
  });

  it("atomically replaces an existing directory with --force after rendering succeeds", async () => {
    const target = join(root!, "my-app");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "old-content", "utf8");

    await createProject("my-app", { force: true, template: createTemplate(root!), skipGitInit: true });

    expect(existsSync(join(target, "keep.txt"))).toBe(false);
    expect(readFileSync(join(target, "src", "config.ts"), "utf8")).toBe('export const appName = "my-app";\n');
    const pkg = JSON.parse(readFileSync(join(target, "package.json"), "utf8")) as { name: string };
    expect(pkg.name).toBe("my-app");
    expect(stagingLeftovers(root!)).toEqual([]);
  });
});
