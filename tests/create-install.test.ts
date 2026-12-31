import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from "vitest";

/**
 * `--install` 会真的开子进程装依赖，单测里只验证「用什么命令、在哪个目录跑」，
 * 因此把 spawnSync 换成可断言的桩，其余子进程 API 保持真实（git init 仍要能跑）。
 */
vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();
  return { ...actual, spawnSync: vi.fn(() => ({ status: 0 })) };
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
const { spawnSync } = await import("node:child_process");

const spawnSyncMock = spawnSync as unknown as Mock;

function createTemplate(root: string, packageJson: Record<string, unknown>): string {
  const tpl = join(root, "tpl");
  mkdirSync(tpl, { recursive: true });
  writeFileSync(join(tpl, "package.json"), JSON.stringify(packageJson), "utf8");
  return tpl;
}

/** 取最后一次 spawnSync 调用；tmpdir 在 macOS 上可能是 /var 软链，只比较结尾段。 */
function lastSpawnCall(): [string, string[], { cwd: string }] {
  const calls = spawnSyncMock.mock.calls as Array<[string, string[], { cwd: string }]>;
  const last = calls[calls.length - 1];
  if (!last) throw new Error("spawnSync was not called");
  return last;
}

describe("createProject --install", () => {
  let root: string | undefined;
  let originalCwd: string;
  let originalConfigDir: string | undefined;
  let originalRegistry: string | undefined;

  beforeEach(() => {
    originalCwd = process.cwd();
    originalConfigDir = process.env.SANJING_CLI_CONFIG_DIR;
    originalRegistry = process.env.SANJING_CLI_REGISTRY;
    root = mkdtempSync(join(tmpdir(), "s-cli-install-"));
    process.chdir(root);
    process.env.SANJING_CLI_CONFIG_DIR = join(root, "config");
    delete process.env.SANJING_CLI_REGISTRY;
    spawnSyncMock.mockReset();
    spawnSyncMock.mockReturnValue({ status: 0 });
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    process.chdir(originalCwd);
    if (originalConfigDir === undefined) {
      delete process.env.SANJING_CLI_CONFIG_DIR;
    } else {
      process.env.SANJING_CLI_CONFIG_DIR = originalConfigDir;
    }
    if (originalRegistry === undefined) {
      delete process.env.SANJING_CLI_REGISTRY;
    } else {
      process.env.SANJING_CLI_REGISTRY = originalRegistry;
    }
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  it("installs with the package manager declared by the template", async () => {
    const tpl = createTemplate(root!, { name: "tpl", packageManager: "pnpm@9.15.0", scripts: { dev: "vite" } });

    await createProject("install-app", { force: true, template: tpl, install: true });

    const [command, args, options] = lastSpawnCall();
    expect(command).toBe("pnpm");
    expect(args).toEqual(["install"]);
    expect(options.cwd.endsWith("install-app")).toBe(true);
  });

  it("falls back to the caller's package manager when the template has no field", async () => {
    vi.stubEnv("npm_config_user_agent", "npm/10.0.0 node/v20");
    const tpl = createTemplate(root!, { name: "tpl", scripts: { serve: "vite" } });

    await createProject("install-app", { force: true, template: tpl, install: true });

    const [command, args, options] = lastSpawnCall();
    expect(command).toBe("npm");
    expect(args).toEqual(["install"]);
    expect(options.cwd.endsWith("install-app")).toBe(true);
  });

  it("fails with the command name when the install exits non-zero", async () => {
    const tpl = createTemplate(root!, { name: "tpl", packageManager: "pnpm@9.15.0" });
    spawnSyncMock.mockReturnValue({ status: 1 });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(createProject("install-app", { force: true, template: tpl, install: true })).rejects.toThrow(
      /pnpm install exited with code 1/,
    );

    const target = join(root!, "install-app");
    expect(existsSync(join(target, "package.json"))).toBe(true);
    const output = consoleError.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(output).toContain("Installation failed. Project kept at");
    expect(output).toContain("Retry: pnpm install");
    consoleError.mockRestore();
  });

  it("keeps the project and reports the retry command when the install command cannot start", async () => {
    const tpl = createTemplate(root!, { name: "tpl", packageManager: "pnpm@9.15.0" });
    spawnSyncMock.mockReturnValue({ error: new Error("spawn pnpm ENOENT") });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(createProject("spawn-fail-app", { force: true, template: tpl, install: true })).rejects.toThrow(
      /Failed to run pnpm install: spawn pnpm ENOENT/,
    );

    expect(existsSync(join(root!, "spawn-fail-app", "package.json"))).toBe(true);
    const output = consoleError.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(output).toContain("Installation failed. Project kept at");
    expect(output).toContain("Retry: pnpm install");
    consoleError.mockRestore();
  });

  it("does not run any install without --install", async () => {
    const tpl = createTemplate(root!, { name: "tpl", packageManager: "pnpm@9.15.0" });

    await createProject("plain-app", { force: true, template: tpl });

    expect(spawnSyncMock).not.toHaveBeenCalled();
  });
});
