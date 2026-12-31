import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fsState = vi.hoisted(() => ({
  actualRename: undefined as ((from: string, to: string) => Promise<void>) | undefined,
  rename: vi.fn<(from: string, to: string) => Promise<void>>(),
}));

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  fsState.actualRename = (from, to) => actual.rename(from, to);
  return { ...actual, rename: (from: string, to: string): Promise<void> => fsState.rename(from, to) };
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

function createLocalTemplate(root: string): string {
  const tpl = join(root, "tpl");
  mkdirSync(join(tpl, "src"), { recursive: true });
  writeFileSync(join(tpl, "package.json"), JSON.stringify({ name: "tpl" }), "utf8");
  writeFileSync(join(tpl, "src", "main.ts"), "export {};\n", "utf8");
  return tpl;
}

function leftovers(root: string): string[] {
  return readdirSync(root).filter((name) => name.includes(".staging-") || name.includes(".backup-"));
}

function restoreEnv(key: string, value: string | undefined): void {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

describe("createProject interrupt and rollback recovery", () => {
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
    root = mkdtempSync(join(tmpdir(), "s-cli-recovery-"));
    process.chdir(root);
    process.env.SANJING_CLI_CONFIG_DIR = join(root, "config");
    delete process.env.SANJING_CLI_REGISTRY;
    fsState.rename.mockImplementation((from: string, to: string) => fsState.actualRename!(from, to));
  });

  afterEach(() => {
    process.chdir(originalCwd);
    restoreEnv("SANJING_CLI_CONFIG_DIR", originalConfigDir);
    restoreEnv("SANJING_CLI_REGISTRY", originalRegistry);
    Object.defineProperty(process.stdin, "isTTY", { value: originalStdinIsTTY, configurable: true });
    fsState.rename.mockReset();
    vi.restoreAllMocks();
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ])("restores the original directory when %s interrupts the target backup rename", async (signal, code) => {
    const target = join(root!, "my-app");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "old-content", "utf8");
    const tpl = createLocalTemplate(root!);
    const started = deferred();
    const gate = deferred();
    fsState.rename.mockImplementation(async (from: string, to: string) => {
      if (basename(to).startsWith(".my-app.backup-")) {
        started.resolve();
        await gate.promise;
      }
      return fsState.actualRename!(from, to);
    });
    const exitCodes: number[] = [];
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exitCodes.push(code ?? 0);
    }) as never);

    const run = createProject("my-app", { force: true, template: tpl, skipGitInit: true });
    await started.promise;
    process.emit(signal);
    gate.resolve();

    await expect(run).rejects.toThrow(/Interrupted/);
    await vi.waitFor(() => {
      expect(exitCodes).toEqual([code]);
    });
    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("old-content");
    expect(existsSync(join(target, "package.json"))).toBe(false);
    expect(leftovers(root!)).toEqual([]);
  });

  it("restores the original directory when SIGINT arrives after the staged target is placed", async () => {
    const target = join(root!, "my-app");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "old-content", "utf8");
    const tpl = createLocalTemplate(root!);
    const started = deferred();
    const gate = deferred();
    fsState.rename.mockImplementation(async (from: string, to: string) => {
      if (basename(from).startsWith(".my-app.staging-") && basename(to) === "my-app") {
        started.resolve();
        await gate.promise;
      }
      return fsState.actualRename!(from, to);
    });
    const exitCodes: number[] = [];
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      exitCodes.push(code ?? 0);
    }) as never);

    const run = createProject("my-app", { force: true, template: tpl, skipGitInit: true });
    await started.promise;
    process.emit("SIGINT");
    gate.resolve();

    await expect(run).rejects.toThrow(/Interrupted/);
    await vi.waitFor(() => {
      expect(exitCodes).toEqual([130]);
    });
    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("old-content");
    expect(existsSync(join(target, "package.json"))).toBe(false);
    expect(leftovers(root!)).toEqual([]);
  });

  it("retains the backup and reports its path when both placement and rollback fail", async () => {
    const target = join(root!, "my-app");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "old-content", "utf8");
    const tpl = createLocalTemplate(root!);
    fsState.rename.mockImplementation(async (from: string, to: string) => {
      if (basename(from).startsWith(".my-app.staging-") && basename(to) === "my-app") {
        throw new Error("commit failed");
      }
      if (basename(from).startsWith(".my-app.backup-") && basename(to) === "my-app") {
        throw new Error("restore failed");
      }
      return fsState.actualRename!(from, to);
    });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});

    await expect(createProject("my-app", { force: true, template: tpl, skipGitInit: true })).rejects.toThrow(
      /commit failed/,
    );

    const output = consoleError.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(output).toMatch(/Failed to restore original directory\. Backup retained at: .*\.my-app\.backup-/);
    const entries = readdirSync(root!);
    const backupName = entries.find((name) => name.startsWith(".my-app.backup-"));
    expect(backupName).toBeDefined();
    expect(entries.some((name) => name.includes(".staging-"))).toBe(false);
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(join(root!, backupName!, "keep.txt"), "utf8")).toBe("old-content");
  });
});
