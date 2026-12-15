import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../src/prompt.js", () => ({
  overwritePrompt: vi.fn(),
  templatePrompt: vi.fn(),
}));

/** 测试里不需要转圈动画：直接执行被包裹的任务。 */
vi.mock("../src/utils/loading.js", () => ({
  loadingFn: (fn: () => Promise<unknown>) => fn(),
}));

const { createProject } = await import("../src/create.js");
const { overwritePrompt, templatePrompt } = await import("../src/prompt.js");

const overwritePromptMock = overwritePrompt as Mock;
const templatePromptMock = templatePrompt as Mock;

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

  beforeEach(() => {
    originalCwd = process.cwd();
    originalConfigDir = process.env.SANJING_CLI_CONFIG_DIR;
    originalRegistry = process.env.SANJING_CLI_REGISTRY;
    root = mkdtempSync(join(tmpdir(), "s-cli-create-"));
    process.chdir(root);
    /** 把配置目录也指向临时目录：不读真实 ~/.sanjing-cli，也不会尝试远端清单。 */
    process.env.SANJING_CLI_CONFIG_DIR = join(root, "config");
    delete process.env.SANJING_CLI_REGISTRY;
    overwritePromptMock.mockReset();
    templatePromptMock.mockReset();
  });

  afterEach(() => {
    process.chdir(originalCwd);
    restoreEnv("SANJING_CLI_CONFIG_DIR", originalConfigDir);
    restoreEnv("SANJING_CLI_REGISTRY", originalRegistry);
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
});
