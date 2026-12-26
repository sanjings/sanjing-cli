import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

const repoRoot = fileURLToPath(new URL("..", import.meta.url));
const binEntry = join(repoRoot, "bin", "cmd");
const distEntry = join(repoRoot, "dist", "cli.js");
const tscBin = join(repoRoot, "node_modules", "typescript", "bin", "tsc");

interface CliResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** 冒烟测试始终基于最新编译产物：先跑一次 tsc，不依赖调用方是否已经 build。 */
beforeAll(() => {
  const compiled = spawnSync(process.execPath, [tscBin], { cwd: repoRoot, encoding: "utf8", timeout: 60000 });
  if (compiled.error) throw compiled.error;
  if (compiled.status !== 0) {
    throw new Error(
      `tsc failed with exit ${String(compiled.status)}\n${compiled.stdout ?? ""}\n${compiled.stderr ?? ""}`,
    );
  }
}, 60000);

function makeEnv(configDir: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.SANJING_CLI_REGISTRY;
  delete env.GIGET_AUTH;
  delete env.GITHUB_TOKEN;
  delete env.GITLAB_TOKEN;
  delete env.npm_config_user_agent;
  delete env.FORCE_COLOR;
  env.SANJING_CLI_CONFIG_DIR = configDir;
  env.NO_COLOR = "1";
  env.NO_UPDATE_NOTIFIER = "1";
  return { ...env, ...extra };
}

function runCli(args: string[], cwd: string, env: NodeJS.ProcessEnv, entry = binEntry): CliResult {
  const result = spawnSync(process.execPath, [entry, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 30000,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

function expectStatus(result: CliResult, expected: number): void {
  if (result.status !== expected) {
    throw new Error(
      `expected exit code ${String(expected)}, got ${String(result.status)}\n` +
        `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
}

function createSmokeTemplate(root: string): string {
  const tpl = join(root, "smoke-template");
  mkdirSync(join(tpl, "src"), { recursive: true });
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
  writeFileSync(join(tpl, "README.md"), "# {{projectName}}\n\nAuthor: {{author}} ({{year}})\n", "utf8");
  writeFileSync(join(tpl, ".env.example"), "APP_NAME={{projectName}}\n", "utf8");
  writeFileSync(join(tpl, "src", "main.ts"), 'export const name = "{{projectName}}";\n', "utf8");
  return tpl;
}

function stagingLeftovers(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.includes(".staging-") || name.includes(".backup-"));
}

describe("compiled CLI subprocess smoke", () => {
  let root: string | undefined;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "s-cli-smoke-"));
  });

  afterEach(() => {
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  it("creates a project from a local template, rendering placeholders and rewriting package.json", () => {
    const tpl = createSmokeTemplate(root!);
    const work = join(root!, "work");
    mkdirSync(work);
    const env = makeEnv(join(root!, "config"), { npm_init_author_name: "Smoke Tester" });

    const result = runCli(["init", "smoke-app", "--template", tpl, "--no-git"], work, env);
    expectStatus(result, 0);

    const target = join(work, "smoke-app");
    const pkg = JSON.parse(readFileSync(join(target, "package.json"), "utf8")) as Record<string, unknown>;
    expect(pkg).toEqual({
      name: "smoke-app",
      version: "0.1.0",
      packageManager: "pnpm@9.15.0",
      scripts: { dev: "vite" },
    });

    const year = String(new Date().getFullYear());
    expect(readFileSync(join(target, "README.md"), "utf8")).toBe(`# smoke-app\n\nAuthor: Smoke Tester (${year})\n`);
    expect(readFileSync(join(target, ".env.example"), "utf8")).toBe("APP_NAME=smoke-app\n");
    expect(readFileSync(join(target, "src", "main.ts"), "utf8")).toBe('export const name = "smoke-app";\n');
    expect(existsSync(join(target, ".git"))).toBe(false);
    expect(result.stdout).toContain("Successfully created project");
  });

  it("overwrites an existing directory with --force and keeps it intact when template creation fails", () => {
    const tpl = createSmokeTemplate(root!);
    const work = join(root!, "work");
    mkdirSync(work);
    const target = join(work, "smoke-app");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "old-content", "utf8");
    const env = makeEnv(join(root!, "config"));

    const failed = runCli(["init", "smoke-app", "--template", join(root!, "missing-template"), "--force"], work, env);
    expectStatus(failed, 1);
    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("old-content");
    expect(existsSync(join(target, "package.json"))).toBe(false);
    expect(stagingLeftovers(work)).toEqual([]);

    const replaced = runCli(["init", "smoke-app", "--template", tpl, "--force", "--no-git"], work, env);
    expectStatus(replaced, 0);
    expect(existsSync(join(target, "keep.txt"))).toBe(false);
    const pkg = JSON.parse(readFileSync(join(target, "package.json"), "utf8")) as { name: string };
    expect(pkg.name).toBe("smoke-app");
    expect(readFileSync(join(target, "README.md"), "utf8")).toContain("# smoke-app");
    expect(stagingLeftovers(work)).toEqual([]);
  });

  it("lists templates and manages local templates and registry settings through template subcommands", () => {
    const work = join(root!, "work");
    mkdirSync(work);
    const configDir = join(root!, "config");
    const env = makeEnv(configDir);

    const list = runCli(["list"], work, env);
    expectStatus(list, 0);
    expect(list.stdout).toContain("Available templates");
    expect(list.stdout).toContain("vue3-element-admin");
    expect(list.stdout).toContain("built-in: github:sanjings/vue3-element-admin");

    const added = runCli(
      [
        "template",
        "add",
        "local-smoke",
        "github:acme/local-smoke",
        "--description",
        "Smoke template",
        "--tags",
        "smoke,test",
      ],
      work,
      env,
    );
    expectStatus(added, 0);
    expect(added.stdout).toContain("Added template local-smoke");

    const templateList = runCli(["template", "list"], work, env);
    expectStatus(templateList, 0);
    expect(templateList.stdout).toContain("local-smoke");
    expect(templateList.stdout).toContain("local: github:acme/local-smoke");
    expect(templateList.stdout).toContain("[smoke, test]");

    const removed = runCli(["template", "remove", "local-smoke"], work, env);
    expectStatus(removed, 0);
    expect(removed.stdout).toContain("Removed template local-smoke");

    const registryUrl = "https://example.com/templates.json";
    const set = runCli(["template", "registry", "set", registryUrl], work, env);
    expectStatus(set, 0);
    expect(set.stdout).toContain(`Registry URL set to ${registryUrl}.`);

    const show = runCli(["template", "registry", "show"], work, env);
    expectStatus(show, 0);
    expect(show.stdout).toContain(registryUrl);

    const reset = runCli(["template", "registry", "reset"], work, env);
    expectStatus(reset, 0);
    expect(reset.stdout).toContain("Registry URL reset");

    const config = JSON.parse(readFileSync(join(configDir, "config.json"), "utf8")) as {
      templates: unknown[];
      registry: Record<string, unknown>;
    };
    expect(config.templates).toEqual([]);
    expect(config.registry.url).toBeUndefined();
  });

  it("runs doctor health checks and exits non-zero on a corrupt config", () => {
    const work = join(root!, "work");
    mkdirSync(work);
    const configDir = join(root!, "config");
    const env = makeEnv(configDir);

    const healthy = runCli(["doctor"], work, env);
    expectStatus(healthy, 0);
    expect(healthy.stdout).toContain("s-cli doctor");
    expect(healthy.stdout).toContain("PASS");
    expect(healthy.stdout).toContain("Node.js");
    expect(healthy.stdout).toContain("0 failed");

    mkdirSync(configDir, { recursive: true });
    writeFileSync(join(configDir, "config.json"), "{ broken", "utf8");

    const corrupt = runCli(["doctor"], work, env);
    expectStatus(corrupt, 1);
    expect(corrupt.stdout).toContain("FAIL Config file");
    expect(corrupt.stdout).toContain("1 failed");
  });

  it("runs through both the bin wrapper and the compiled CLI entry", () => {
    const work = join(root!, "work");
    mkdirSync(work);
    const env = makeEnv(join(root!, "config"));
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { version: string };
    const expected = `v${pkg.version}`;

    const viaBin = runCli(["-v"], work, env);
    expectStatus(viaBin, 0);
    expect(viaBin.stdout.trim()).toBe(expected);

    const viaDist = runCli(["-v"], work, env, distEntry);
    expectStatus(viaDist, 0);
    expect(viaDist.stdout.trim()).toBe(expected);
  });

  it("imports the compiled library entry without side effects", () => {
    const env = makeEnv(join(root!, "config"));
    const entryUrl = pathToFileURL(join(repoRoot, "dist", "index.js")).href;
    const script = [
      'const before = [process.listenerCount("unhandledRejection"), process.listenerCount("uncaughtException")];',
      `const mod = await import(${JSON.stringify(entryUrl)});`,
      'const after = [process.listenerCount("unhandledRejection"), process.listenerCount("uncaughtException")];',
      'if (typeof mod.init !== "function") process.exit(2);',
      "if (before[0] !== after[0] || before[1] !== after[1]) process.exit(3);",
      "await new Promise((resolve) => setTimeout(resolve, 20));",
    ].join(" ");

    const result = spawnSync(process.execPath, ["--input-type=module", "--eval", script], {
      cwd: repoRoot,
      env,
      encoding: "utf8",
      timeout: 15000,
    });
    if (result.error) throw result.error;

    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toBe("");
  });

  it("redacts URL credentials and env tokens in template, registry, and list output through both entries", () => {
    const work = join(root!, "work");
    mkdirSync(work);
    const configDir = join(root!, "config");
    const token = "fixtureToken";
    const password = "fixturePass";
    const url = `http://qa:${password}@127.0.0.1:1/catalog?access_token=${token}`;
    const env = makeEnv(configDir, { GITHUB_TOKEN: token });

    for (const entry of [binEntry, distEntry]) {
      // 每个入口用独立配置目录，避免前一个入口生成的本地模板影响后一个入口的断言
      const entryConfigDir = join(configDir, entry === binEntry ? "bin" : "dist");
      const entryEnv = { ...env, SANJING_CLI_CONFIG_DIR: entryConfigDir };

      const outputs: Array<{ label: string; result: CliResult; expectedStatus: number }> = [];

      const added = runCli(
        ["template", "add", "demo", url, "--description", `Uses ${token} internally`],
        work,
        entryEnv,
        entry,
      );
      expectStatus(added, 0);
      outputs.push({ label: "template add", result: added, expectedStatus: 0 });

      const list = runCli(["list"], work, entryEnv, entry);
      expectStatus(list, 0);
      outputs.push({ label: "list", result: list, expectedStatus: 0 });

      const templateList = runCli(["template", "list"], work, entryEnv, entry);
      expectStatus(templateList, 0);
      outputs.push({ label: "template list", result: templateList, expectedStatus: 0 });

      const set = runCli(["template", "registry", "set", url], work, entryEnv, entry);
      expectStatus(set, 0);
      outputs.push({ label: "template registry set", result: set, expectedStatus: 0 });

      const show = runCli(["template", "registry", "show"], work, entryEnv, entry);
      expectStatus(show, 0);
      outputs.push({ label: "template registry show", result: show, expectedStatus: 0 });

      const listWithRegistry = runCli(["list"], work, entryEnv, entry);
      expectStatus(listWithRegistry, 0);
      outputs.push({ label: "list with registry", result: listWithRegistry, expectedStatus: 0 });

      const templateListWithRegistry = runCli(["template", "list"], work, entryEnv, entry);
      expectStatus(templateListWithRegistry, 0);
      outputs.push({ label: "template list with registry", result: templateListWithRegistry, expectedStatus: 0 });

      const sync = runCli(["template", "registry", "sync"], work, entryEnv, entry);
      expectStatus(sync, 1);
      outputs.push({ label: "template registry sync (failed)", result: sync, expectedStatus: 1 });

      for (const { label, result, expectedStatus } of outputs) {
        const combined = `${result.stdout}\n${result.stderr}`;
        expect(result.status, `${entry} ${label} exit code`).toBe(expectedStatus);
        expect(combined, `${entry} ${label} leaks password`).not.toContain(password);
        expect(combined, `${entry} ${label} leaks token`).not.toContain(token);
        expect(combined, `${entry} ${label} masks URL credentials`).toContain("***@127.0.0.1:1");
      }
      expect(added.stdout, "template add masks credentials").toContain("http://***@127.0.0.1:1");
      expect(`${sync.stdout}\n${sync.stderr}`, "sync failure explains the registry").toContain(
        "Failed to sync template registry",
      );
    }
  }, 30000);

  it("redacts URL credentials across token order, parameter naming, and punctuation boundaries through both entries", () => {
    const work = join(root!, "work");
    mkdirSync(work);
    const cases = [
      {
        label: "short env token does not break access_token",
        extraEnv: { QA_TOKEN: "a" },
        url: "http://127.0.0.1:1/?access_token=ZX98765",
        expected: "access_token=***",
      },
      {
        label: "hyphen and camelCase parameter names",
        extraEnv: { QA_TOKEN: "a" },
        url: "http://127.0.0.1:1/?api-key=ZX98765&accessToken=ZX98765",
        expected: "api-key=***&accessToken=***",
      },
      {
        label: "password containing @ and value containing )",
        extraEnv: {},
        url: "http://qa:p@ssPart@127.0.0.1:1/?password=test)Tail",
        expected: "http://***@127.0.0.1:1/?password=***",
      },
    ];

    for (const entry of [binEntry, distEntry]) {
      cases.forEach((testCase, index) => {
        const entryName = entry === binEntry ? "bin" : "dist";
        const env = makeEnv(join(root!, "config", `${entryName}-${String(index)}`), testCase.extraEnv);
        const result = runCli(["template", "registry", "set", testCase.url], work, env, entry);
        expectStatus(result, 0);

        const combined = `${result.stdout}\n${result.stderr}`;
        expect(combined, `${entryName} ${testCase.label}`).toContain(testCase.expected);
        expect(combined, `${entryName} ${testCase.label}`).not.toContain("ZX98765");
        expect(combined, `${entryName} ${testCase.label}`).not.toContain("ssPart");
        expect(combined, `${entryName} ${testCase.label}`).not.toContain("Tail");
      });
    }
  }, 30000);

  it("init --dry-run writes nothing and emits a parseable JSON plan through both entries", () => {
    const tpl = createSmokeTemplate(root!);
    const work = join(root!, "dry-work");
    mkdirSync(work);
    for (const entry of [binEntry, distEntry]) {
      const env = makeEnv(join(root!, "config", entry === binEntry ? "bin-dry" : "dist-dry"));
      const result = runCli(
        ["init", "dry-app", "--template", tpl, "--dry-run", "--json", "--no-git"],
        work,
        env,
        entry,
      );
      expectStatus(result, 0);
      const plan = JSON.parse(result.stdout) as { dryRun: boolean; downloadChannel: string; targetDir: string };
      expect(plan.dryRun).toBe(true);
      expect(plan.downloadChannel).toBe("giget");
      expect(existsSync(join(work, "dry-app"))).toBe(false);
    }
  });

  it("list --json and doctor --json produce pure parseable JSON through both entries", () => {
    const work = join(root!, "json-work");
    mkdirSync(work);
    for (const entry of [binEntry, distEntry]) {
      const env = makeEnv(join(root!, "config", entry === binEntry ? "bin-json" : "dist-json"));
      const list = runCli(["list", "--json"], work, env, entry);
      expectStatus(list, 0);
      const templates = JSON.parse(list.stdout) as unknown[];
      expect(Array.isArray(templates)).toBe(true);

      const doctor = runCli(["doctor", "--json"], work, env, entry);
      expectStatus(doctor, 0);
      const report = JSON.parse(doctor.stdout) as { ok: boolean; checks: unknown[] };
      expect(typeof report.ok).toBe("boolean");
      expect(Array.isArray(report.checks)).toBe(true);
    }
  });

  it("template check reports failure with non-zero exit through both entries", () => {
    const work = join(root!, "check-work");
    mkdirSync(work);
    for (const entry of [binEntry, distEntry]) {
      const env = makeEnv(join(root!, "config", entry === binEntry ? "bin-check" : "dist-check"));
      const result = runCli(["template", "check", join(root!, "missing-template")], work, env, entry);
      expect(result.status).toBe(1);
      expect(`${result.stdout}\n${result.stderr}`).toContain("FAIL");
    }
  });

  it("redacts percent-encoded query parameter names through both entries and keeps the raw config URL", () => {
    const work = join(root!, "work");
    mkdirSync(work);
    const url = "http://127.0.0.1:1/?access%5Ftoken=EncodedSample";

    for (const entry of [binEntry, distEntry]) {
      const entryName = entry === binEntry ? "bin" : "dist";
      const configDir = join(root!, "config", `encoded-${entryName}`);
      const env = makeEnv(configDir);

      const set = runCli(["template", "registry", "set", url], work, env, entry);
      expectStatus(set, 0);
      const setOutput = `${set.stdout}\n${set.stderr}`;
      expect(setOutput, `${entryName} set output`).toContain("access%5Ftoken=***");
      expect(setOutput, `${entryName} set output`).toContain("***");
      expect(setOutput, `${entryName} set output`).not.toContain("EncodedSample");

      const config = JSON.parse(readFileSync(join(configDir, "config.json"), "utf8")) as {
        registry: { url?: string };
      };
      expect(config.registry.url).toBe(url);

      const sync = runCli(["template", "registry", "sync"], work, env, entry);
      expectStatus(sync, 1);
      const syncOutput = `${sync.stdout}\n${sync.stderr}`;
      expect(syncOutput, `${entryName} sync output`).toContain("access%5Ftoken=***");
      expect(syncOutput, `${entryName} sync output`).toContain("***");
      expect(syncOutput, `${entryName} sync output`).not.toContain("EncodedSample");
    }
  }, 30000);

  it("rejects excess positional args in init and template remove without mutating files or config", () => {
    const tpl = createSmokeTemplate(root!);
    const work = join(root!, "excess-work");
    const target = join(work, "target");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "keep.txt"), "precious", "utf8");
    const configDir = join(root!, "excess-config");
    const env = makeEnv(configDir);

    const initRes = runCli(["init", "target", "extra", "-t", tpl, "--force", "--no-git"], work, env);
    expectStatus(initRes, 1);
    expect(initRes.stderr).toContain("too many arguments");
    expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("precious");
    expect(existsSync(join(target, "package.json"))).toBe(false);

    expectStatus(runCli(["template", "add", "a", tpl], work, env), 0);
    const removeRes = runCli(["template", "remove", "a", "b"], work, env);
    expectStatus(removeRes, 1);
    expect(removeRes.stderr).toContain("too many arguments");
    const listRes = runCli(["template", "list", "--json"], work, env);
    expectStatus(listRes, 0);
    expect(listRes.stdout).toContain('"name": "a"');
  });
});
