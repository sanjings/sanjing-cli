import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { execSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../src/prompt.js", () => ({
  overwritePrompt: vi.fn(),
  templatePrompt: vi.fn(),
  projectNamePrompt: vi.fn(),
}));

/** 测试里不需要转圈动画：直接执行被包裹的任务。 */
vi.mock("../src/utils/loading.js", () => ({
  loadingFn: (fn: () => Promise<unknown>) => fn(),
}));

const { createProject } = await import("../src/create.js");
const { overwritePrompt, templatePrompt, projectNamePrompt } = await import("../src/prompt.js");

const overwritePromptMock = overwritePrompt as Mock;
const templatePromptMock = templatePrompt as Mock;
const projectNamePromptMock = projectNamePrompt as Mock;

/** 生成一个可用于覆盖测试的本地模板目录。 */
function createLocalTemplate(root: string): string {
  const tpl = join(root, "tpl");
  mkdirSync(join(tpl, "src"), { recursive: true });
  writeFileSync(join(tpl, "package.json"), JSON.stringify({ name: "tpl" }), "utf8");
  writeFileSync(join(tpl, "src", "main.ts"), "export {};\n", "utf8");
  return tpl;
}

function stagingLeftovers(root: string): string[] {
  return readdirSync(root).filter((name) => name.includes(".staging-") || name.includes(".backup-"));
}

/** 单测里改过 process.env，收尾时恢复原样（undefined 表示原本就没有）。 */
function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[key];
  } else {
    process.env[key] = value;
  }
}

describe("createProject overwrite safety", () => {
  let root: string | undefined;
  let originalCwd: string;
  let originalConfigDir: string | undefined;
  let originalRegistry: string | undefined;
  let originalStdinIsTTY: boolean | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    originalConfigDir = process.env.SANJING_CLI_CONFIG_DIR;
    originalRegistry = process.env.SANJING_CLI_REGISTRY;
    originalStdinIsTTY = process.stdin.isTTY;
    Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
    root = mkdtempSync(join(tmpdir(), "s-cli-create-"));
    process.chdir(root);
    /** 把配置目录也指向临时目录：不读真实 ~/.sanjing-cli，也不会尝试远端清单。 */
    process.env.SANJING_CLI_CONFIG_DIR = join(root, "config");
    delete process.env.SANJING_CLI_REGISTRY;
    overwritePromptMock.mockReset();
    templatePromptMock.mockReset();
    projectNamePromptMock.mockReset();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    restoreEnv("SANJING_CLI_CONFIG_DIR", originalConfigDir);
    restoreEnv("SANJING_CLI_REGISTRY", originalRegistry);
    Object.defineProperty(process.stdin, "isTTY", { value: originalStdinIsTTY, configurable: true });
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  it("keeps the existing directory when the user cancels template selection", async () => {
    const target = join(root!, "my-app");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "old-content", "utf8");

    overwritePromptMock.mockResolvedValue(true);
    templatePromptMock.mockRejectedValue(new Error("User cancelled"));

    await createProject("my-app", {});

    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("old-content");
    expect(stagingLeftovers(root!)).toEqual([]);
  });

  it("keeps the existing directory when the user answers No to overwrite", async () => {
    const target = join(root!, "my-app");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "old-content", "utf8");

    overwritePromptMock.mockResolvedValue(false);

    await createProject("my-app", {});

    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("old-content");
    expect(templatePromptMock).not.toHaveBeenCalled();
    expect(stagingLeftovers(root!)).toEqual([]);
  });

  it("keeps the existing directory when fetching the template fails", async () => {
    const target = join(root!, "my-app");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "old-content", "utf8");

    await expect(createProject("my-app", { force: true, template: "./missing-template" })).rejects.toThrow();

    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("old-content");
    expect(stagingLeftovers(root!)).toEqual([]);
  });

  it("leaves no target directory behind when fetching fails on a fresh path", async () => {
    await expect(createProject("my-app", { force: true, template: "./missing-template" })).rejects.toThrow();

    expect(existsSync(join(root!, "my-app"))).toBe(false);
    expect(stagingLeftovers(root!)).toEqual([]);
  });

  it("replaces the existing directory only after the template is ready", async () => {
    const target = join(root!, "my-app");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "old-content", "utf8");
    const tpl = createLocalTemplate(root!);

    await createProject("my-app", { force: true, template: tpl });

    expect(existsSync(join(target, "keep.txt"))).toBe(false);
    expect(readFileSync(join(target, "src", "main.ts"), "utf8")).toBe("export {};\n");
    const pkg = JSON.parse(readFileSync(join(target, "package.json"), "utf8")) as { name: string };
    expect(pkg.name).toBe("my-app");
    expect(stagingLeftovers(root!)).toEqual([]);
  });

  it("asks for a project name when it is omitted", async () => {
    const tpl = createLocalTemplate(root!);
    projectNamePromptMock.mockResolvedValue("prompted-app");

    await createProject(undefined, { force: true, template: tpl });

    expect(projectNamePromptMock).toHaveBeenCalledTimes(1);
    expect(existsSync(join(root!, "prompted-app", "src", "main.ts"))).toBe(true);
  });

  it("exits quietly when the project name prompt is cancelled", async () => {
    projectNamePromptMock.mockRejectedValue(new Error("User cancelled"));
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

    await createProject(undefined, {});

    const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(output).toContain("\nOperation cancelled.");
    expect(existsSync(join(root!, "prompted-app"))).toBe(false);
    expect(stagingLeftovers(root!)).toEqual([]);
    logSpy.mockRestore();
  });

  it("does not write anything in dry-run mode", async () => {
    const tpl = createLocalTemplate(root!);
    await createProject("dry-run-app", { force: true, template: tpl, dryRun: true });

    expect(existsSync(join(root!, "dry-run-app"))).toBe(false);
    expect(stagingLeftovers(root!)).toEqual([]);
  });

  it("rejects --ref on local templates", async () => {
    const tpl = createLocalTemplate(root!);
    await expect(createProject("ref-app", { force: true, template: tpl, ref: "v2" })).rejects.toThrow(/--ref can only be used with remote templates/);
  });

  it("rejects illegal --ref values", async () => {
    await expect(createProject("ref-app", { force: true, template: "github:acme/tpl", ref: "-x" })).rejects.toThrow(/must not start with/);
    await expect(createProject("ref-app", { force: true, template: "github:acme/tpl", ref: "a b" })).rejects.toThrow(/whitespace/);
    await expect(createProject("ref-app", { force: true, template: "github:acme/tpl", ref: "a#b" })).rejects.toThrow(/must not contain/);
  });

  it("overrides #ref with --ref in dry-run output", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await createProject("ref-app", { force: true, template: "github:acme/tpl#v1", ref: "v2", dryRun: true });
    const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(output).toContain("github:acme/tpl#v2");
    logSpy.mockRestore();
  });

  it("includes offline mode details in the dry-run JSON plan", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    await createProject("offline-plan-app", {
      force: true,
      template: "github:acme/tpl#v1",
      dryRun: true,
      offline: true,
      json: true,
    });
    const output = logSpy.mock.calls.map((call) => call.join(" ")).join("\n");
    const plan = JSON.parse(output) as Record<string, unknown>;
    expect(plan.offline).toBe(true);
    expect(plan.registryCacheAge).toBeNull();
    expect(plan.registryCacheFetchedAt).toBeNull();
    expect(plan.downloadChannel).toBe("giget");
    expect(plan.catalogSource).toContain("offline mode");
    logSpy.mockRestore();
  });

  it("requires a project name in non-interactive mode", async () => {
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    const tpl = createLocalTemplate(root!);
    await expect(createProject(undefined, { template: tpl })).rejects.toThrow(/Project name is required/);
  });

  it("requires a template in non-interactive mode", async () => {
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    await expect(createProject("no-tpl-app", {})).rejects.toThrow(/Template is required/);
  });

  it("rejects an existing target directory in non-interactive mode without -f", async () => {
    Object.defineProperty(process.stdin, "isTTY", { value: false, configurable: true });
    const target = join(root!, "existing-app");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "old-content", "utf8");
    const tpl = createLocalTemplate(root!);

    await expect(createProject("existing-app", { template: tpl })).rejects.toThrow(
      /already exists\. Use -f to overwrite/,
    );

    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("old-content");
    expect(existsSync(join(target, "package.json"))).toBe(false);
    expect(overwritePromptMock).not.toHaveBeenCalled();
    expect(stagingLeftovers(root!)).toEqual([]);
  });

  it("rejects raw HTTP(S) templates in offline mode", async () => {
    await expect(
      createProject("http-offline-app", { force: true, template: "https://example.com/tpl.tar.gz", offline: true }),
    ).rejects.toThrow(/raw HTTP/);
    await expect(
      createProject("http-offline-app", { force: true, template: "http:example.com/tpl.tar.gz", offline: true }),
    ).rejects.toThrow(/raw HTTP/);
  });

  it("rejects --offline combined with --git or --install", async () => {
    await expect(createProject("offline-git-app", { offline: true, cloneWithGit: true })).rejects.toThrow(
      /--offline cannot be combined with --git/,
    );
    await expect(createProject("offline-install-app", { offline: true, install: true })).rejects.toThrow(
      /--offline cannot be combined with --install/,
    );
  });

  it("skips git init with --no-git", async () => {
    const tpl = createLocalTemplate(root!);

    await createProject("no-git-app", { force: true, template: tpl, skipGitInit: true });

    expect(existsSync(join(root!, "no-git-app", "package.json"))).toBe(true);
    expect(existsSync(join(root!, "no-git-app", ".git"))).toBe(false);
  });

  it("clones through git when --git is passed and drops the template history", async () => {
    const repo = join(root!, "git-template");
    mkdirSync(join(repo, "src"), { recursive: true });
    writeFileSync(join(repo, "package.json"), JSON.stringify({ name: "git-tpl", scripts: { dev: "vite" } }), "utf8");
    writeFileSync(join(repo, "src", "main.ts"), "export {};\n", "utf8");
    execSync(
      "git init -q && git add -A && git -c user.email=test@example.com -c user.name=test commit -qm init",
      { cwd: repo, stdio: "ignore" },
    );

    await createProject("cloned-app", { force: true, template: pathToFileURL(repo).href, cloneWithGit: true });

    const target = join(root!, "cloned-app");
    const pkg = JSON.parse(readFileSync(join(target, "package.json"), "utf8")) as { name: string };
    expect(pkg.name).toBe("cloned-app");
    expect(existsSync(join(target, "src", "main.ts"))).toBe(true);
    /** 克隆后删掉 .git 并重新 init：目录里没有模板的提交历史。 */
    expect(() => execSync("git log", { cwd: target, stdio: "ignore" })).toThrow();
    expect(stagingLeftovers(root!)).toEqual([]);
  });
});
