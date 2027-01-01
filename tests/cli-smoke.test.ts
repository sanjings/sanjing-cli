import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import {
  buildTemplateTarball,
  gigetCacheRoot,
  templateFiles,
  writeCachedGithubTemplate,
} from "./helpers/giget-cache.js";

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
  delete env.GIGET_REGISTRY;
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

interface OpenStdinResult extends CliResult {
  timedOut: boolean;
}

/** 启动 CLI 并保持 stdin 管道打开、不写入也不关闭，模拟非 TTY 等待输入的场景。 */
function runCliWithOpenStdin(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 8000,
): Promise<OpenStdinResult> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [binEntry, ...args], {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    let settled = false;
    const timer = setTimeout(() => {
      settled = true;
      child.kill("SIGKILL");
      resolve({ status: null, stdout, stderr, timedOut: true });
    }, timeoutMs);
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.destroy();
      resolve({ status, stdout, stderr, timedOut: false });
    });
  });
}

/** 预加载到 CLI 进程：记录并拒绝任何网络尝试或子进程调用。 */
const NET_GUARD_SCRIPT = `
import { appendFileSync } from "node:fs";
import net from "node:net";
import tls from "node:tls";
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

const logFile = process.env.SANJING_NET_GUARD_LOG;
const blocked = (label) => {
  if (logFile) appendFileSync(logFile, label + "\\n");
  throw new Error("NETWORK_GUARD_BLOCKED: " + label);
};
globalThis.fetch = function (...args) {
  const target = typeof args[0] === "string" ? args[0] : String(args[0]);
  if (logFile) appendFileSync(logFile, "fetch:" + target + "\\n");
  return Promise.reject(new Error("NETWORK_GUARD_BLOCKED: fetch"));
};
net.Socket.prototype.connect = function () { return blocked("socket.connect"); };
net.connect = net.createConnection = function () { return blocked("net.connect"); };
tls.connect = function () { return blocked("tls.connect"); };
http.request = http.get = function () { return blocked("http.request"); };
https.request = https.get = function () { return blocked("https.request"); };
dns.lookup = function () { return blocked("dns.lookup"); };
if (dns.promises) dns.promises.lookup = function () { return blocked("dns.promises.lookup"); };
for (const name of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
  childProcess[name] = function (...args) {
    const target = typeof args[0] === "string" ? args[0] : String(args[0]);
    return blocked("child_process." + name + ":" + target);
  };
}
syncBuiltinESMExports();
`;

function runCliGuarded(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  guardPath: string,
  entry = binEntry,
): CliResult {
  const result = spawnSync(process.execPath, ["--import", pathToFileURL(guardPath).href, entry, ...args], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 30000,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

/** 预加载到 CLI 子进程：人为放慢复制、卡住备份 rename 或让替换/回滚 rename 失败，用于真实信号与恢复测试。 */
const SLOW_FS_SCRIPT = `
import { existsSync, writeFileSync } from "node:fs";
import fsPromises from "node:fs/promises";
import { syncBuiltinESMExports } from "node:module";
import { basename } from "node:path";

const copyMarker = process.env.SLOW_COPY_MARKER;
if (copyMarker) {
  const realCopy = fsPromises.copyFile;
  fsPromises.copyFile = async function (...args) {
    writeFileSync(copyMarker, "copy-started");
    await new Promise((resolve) => setTimeout(resolve, 3000));
    return realCopy.apply(this, args);
  };
}

const renameMarker = process.env.SLOW_RENAME_MARKER;
const renameRelease = process.env.SLOW_RENAME_RELEASE;
const renameMatch = process.env.SLOW_RENAME_MATCH || "demo";
const failMatch = process.env.FAIL_RENAME_MATCH;
if (renameMarker || failMatch) {
  const realRename = fsPromises.rename;
  fsPromises.rename = async function (from, to) {
    const fromName = basename(String(from));
    const toName = basename(String(to));
    if (fromName.startsWith("." + renameMatch + ".staging-") && toName === renameMatch) {
      if (failMatch) throw new Error("simulated commit rename failure");
      if (renameMarker && renameRelease && !existsSync(renameRelease)) {
        writeFileSync(renameMarker, "rename-waiting");
        await new Promise((resolve) => {
          const timer = setInterval(() => {
            if (existsSync(renameRelease)) {
              clearInterval(timer);
              resolve();
            }
          }, 5);
        });
      }
    }
    if (fromName.startsWith("." + renameMatch + ".backup-") && toName === renameMatch) {
      if (failMatch) throw new Error("simulated restore rename failure");
    }
    return realRename(from, to);
  };
}
syncBuiltinESMExports();
`;

interface SpawnedCli {
  child: ReturnType<typeof spawn>;
  done: Promise<CliResult>;
}

function spawnCliPrefixed(args: string[], cwd: string, env: NodeJS.ProcessEnv, preloadPath?: string, timeoutMs = 15000): SpawnedCli {
  const argv = [
    ...(preloadPath ? ["--import", pathToFileURL(preloadPath).href] : []),
    binEntry,
    ...args,
  ];
  const child = spawn(process.execPath, argv, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const done = new Promise<CliResult>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      resolve({ status: null, stdout, stderr });
    }, timeoutMs);
    child.on("error", (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(error);
    });
    child.on("close", (status) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.destroy();
      resolve({ status, stdout, stderr });
    });
  });
  return { child, done };
}

async function waitForFile(path: string, timeoutMs = 8000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (existsSync(path)) return true;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return false;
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

  it("fails fast in non-interactive mode with an open stdin pipe without prompting or touching the target", async () => {
    const tpl = createSmokeTemplate(root!);
    const work = join(root!, "non-tty-work");
    mkdirSync(work);
    const demo = join(work, "demo");
    mkdirSync(demo);
    writeFileSync(join(demo, "keep.txt"), "old-content", "utf8");
    const env = makeEnv(join(root!, "non-tty-config"));

    const missingName = await runCliWithOpenStdin(["init", "-t", tpl, "--offline"], work, env);
    expect(missingName.timedOut).toBe(false);
    expect(missingName.status).toBe(1);
    expect(missingName.stderr).toContain("Project name is required in non-interactive mode");
    expect(readdirSync(work)).toEqual(["demo"]);

    const missingTemplate = await runCliWithOpenStdin(["init", "untemplated-app", "--offline"], work, env);
    expect(missingTemplate.timedOut).toBe(false);
    expect(missingTemplate.status).toBe(1);
    expect(missingTemplate.stderr).toContain("Template is required in non-interactive mode");
    expect(existsSync(join(work, "untemplated-app"))).toBe(false);
    expect(readFileSync(join(demo, "keep.txt"), "utf8")).toBe("old-content");
    expect(existsSync(join(demo, "package.json"))).toBe(false);

    const existingTarget = await runCliWithOpenStdin(["init", "demo", "--offline", "-t", tpl], work, env);
    expect(existingTarget.timedOut).toBe(false);
    expect(existingTarget.status).toBe(1);
    expect(existingTarget.stderr).toContain("already exists. Use -f to overwrite");
    expect(readFileSync(join(demo, "keep.txt"), "utf8")).toBe("old-content");
    expect(existsSync(join(demo, "package.json"))).toBe(false);
    expect(stagingLeftovers(work)).toEqual([]);

    const fullArgs = await runCliWithOpenStdin(
      ["init", "fresh-app", "--template", tpl, "--offline", "--no-git", "--force"],
      work,
      env,
    );
    expect(fullArgs.timedOut).toBe(false);
    expect(fullArgs.status).toBe(0);
    expect(fullArgs.stdout).toContain("Successfully created project");
    expect(readFileSync(join(work, "fresh-app", "README.md"), "utf8")).toContain("# fresh-app");
    expect(readFileSync(join(demo, "keep.txt"), "utf8")).toBe("old-content");
    expect(stagingLeftovers(work)).toEqual([]);
  });

  it("makes zero network or child-process attempts for --offline cached and local templates", () => {
    const tpl = createSmokeTemplate(root!);
    const guardPath = join(root!, "net-guard.mjs");
    writeFileSync(guardPath, NET_GUARD_SCRIPT, "utf8");
    const probeLog = join(root!, "net-guard-probe.log");
    const probe = spawnSync(
      process.execPath,
      [
        "--import",
        pathToFileURL(guardPath).href,
        "--input-type=module",
        "--eval",
        'const net = (await import("node:net")).default; try { await fetch("http://127.0.0.1:9/"); } catch {} try { net.connect(9, "127.0.0.1"); } catch {}',
      ],
      {
        env: { ...makeEnv(join(root!, "guard-probe-config")), SANJING_NET_GUARD_LOG: probeLog },
        encoding: "utf8",
        timeout: 10000,
      },
    );
    if (probe.error) throw probe.error;
    expect(probe.status).toBe(0);
    const probeOutput = readFileSync(probeLog, "utf8");
    expect(probeOutput).toContain("fetch:http://127.0.0.1:9/");
    expect(probeOutput).toContain("net.connect");

    const netLog = join(root!, "net-guard.log");
    const work = join(root!, "guarded-work");
    mkdirSync(work);
    const cacheHome = join(root!, "guarded-cache-home");
    const cached = writeCachedGithubTemplate(
      gigetCacheRoot(cacheHome),
      "netdemo/tpl",
      "v1",
      templateFiles("guarded-marker"),
    );

    try {
      for (const entry of [binEntry, distEntry]) {
        const label = entry === binEntry ? "bin" : "dist";
        const env = makeEnv(join(root!, "guarded-config", label), {
          XDG_CACHE_HOME: cacheHome,
          SANJING_NET_GUARD_LOG: netLog,
        });

        const cachedRun = runCliGuarded(
          ["init", `cached-app-${label}`, "--template", "github:netdemo/tpl#v1", "--offline", "--no-git"],
          work,
          env,
          guardPath,
          entry,
        );
        expectStatus(cachedRun, 0);
        expect(readFileSync(join(work, `cached-app-${label}`, "README.md"), "utf8")).toContain("guarded-marker");

        const localRun = runCliGuarded(
          ["init", `local-app-${label}`, "--template", tpl, "--offline", "--no-git"],
          work,
          env,
          guardPath,
          entry,
        );
        expectStatus(localRun, 0);
        expect(readFileSync(join(work, `local-app-${label}`, "README.md"), "utf8")).toContain(`# local-app-${label}`);

        const missRun = runCliGuarded(
          ["init", `miss-app-${label}`, "--template", "github:netdemo/tpl#v2", "--offline", "--no-git"],
          work,
          env,
          guardPath,
          entry,
        );
        expectStatus(missRun, 1);
        expect(`${missRun.stdout}\n${missRun.stderr}`).toContain("No cached template found");
        expect(existsSync(join(work, `miss-app-${label}`))).toBe(false);
      }

      expect(existsSync(netLog)).toBe(false);
      expect(stagingLeftovers(work)).toEqual([]);
    } finally {
      rmSync(cached.dir, { recursive: true, force: true });
    }
  });

  it("rejects ambiguous offline cache collisions in both directions without network, target changes, or leftovers", () => {
    const guardPath = join(root!, "collision-guard.mjs");
    writeFileSync(guardPath, NET_GUARD_SCRIPT, "utf8");
    const netLog = join(root!, "collision-net-guard.log");
    const work = join(root!, "collision-work");
    const target = join(work, "demo");
    mkdirSync(target, { recursive: true });
    writeFileSync(join(target, "old"), "precious-original", "utf8");
    writeFileSync(join(target, "keep.md"), "# old sentinel\n", "utf8");
    const before = treeDigest(target);
    const cases = [
      { label: "forward", cachedRepo: "qa/team-repo", request: "github:qa-team/repo#old" },
      { label: "reverse", cachedRepo: "qa-team/repo", request: "github:qa/team-repo#old" },
    ];
    for (const testCase of cases) {
      const cacheHome = join(root!, `collision-cache-${testCase.label}`);
      const cached = writeCachedGithubTemplate(
        gigetCacheRoot(cacheHome),
        testCase.cachedRepo,
        "exact",
        templateFiles(`${testCase.label}-marker`),
      );
      try {
        for (const entry of [binEntry, distEntry]) {
          const label = entry === binEntry ? "bin" : "dist";
          const env = makeEnv(join(root!, `collision-config-${testCase.label}-${label}`), {
            XDG_CACHE_HOME: cacheHome,
            SANJING_NET_GUARD_LOG: netLog,
          });
          const run = runCliGuarded(
            ["init", "demo", "-t", testCase.request, "--ref", "exact", "--offline", "--no-git", "-f"],
            work,
            env,
            guardPath,
            entry,
          );
          expectStatus(run, 1);
          expect(run.stderr).toContain("Cannot verify");
          expect(run.stderr).toContain("github/qa-team-repo/exact.tar.gz");
          expect(treeDigest(target)).toBe(before);
          expect(readdirSync(work)).toEqual(["demo"]);
          expect(stagingLeftovers(work)).toEqual([]);
        }
      } finally {
        rmSync(cached.dir, { recursive: true, force: true });
      }
    }
    expect(existsSync(netLog)).toBe(false);
  });

  it.skipIf(process.platform === "win32")(
    "downloads three built-in templates from an empty cache through the real CLI and reuses them offline in fresh processes without network",
    async () => {
      const builtins = [
        { name: "vue2-element", repo: "sanjings/vue2-template", marker: "vue2-first-download" },
        { name: "vue3-element-admin", repo: "sanjings/vue3-element-admin", marker: "vue3-first-download" },
        { name: "uni-ts", repo: "sanjings/uni-vscode-ts-template", marker: "uni-first-download" },
      ] as const;
      const tarballs = new Map(builtins.map((b) => [b.repo, buildTemplateTarball(templateFiles(b.marker))]));
      const server = createServer((req, res) => {
        const url = new URL(req.url ?? "/", "http://127.0.0.1");
        const match = /^\/repos\/([^/]+\/[^/]+)\/tarball\/.+$/.exec(url.pathname);
        const repo = match?.[1];
        const body = repo ? tarballs.get(repo) : undefined;
        if (!body) {
          res.writeHead(404);
          res.end("not found");
          return;
        }
        if (req.method === "HEAD") {
          res.writeHead(200, { etag: `"etag-${repo}"` });
          res.end();
          return;
        }
        res.writeHead(200, {
          "content-type": "application/gzip",
          "content-length": String(body.length),
        });
        res.end(body);
      });
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(0, "127.0.0.1", () => resolve());
      });
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("test server did not expose a TCP address");
      const serverUrl = `http://127.0.0.1:${address.port}`;
      const home = join(root!, "builtin-home");
      const work = join(root!, "builtin-work");
      mkdirSync(home);
      mkdirSync(work);
      const expectedCacheRoot = join(home, ".cache", "giget");
      try {
        expect(existsSync(expectedCacheRoot)).toBe(false);
        for (const [index, b] of builtins.entries()) {
          const env = makeEnv(join(root!, `builtin-config-${index}`), {
            HOME: home,
            USERPROFILE: home,
            GIGET_GITHUB_URL: serverUrl,
          });
          delete env.XDG_CACHE_HOME;
          const result = await spawnCliPrefixed(
            ["init", `online-${index}`, "-t", b.name, "--no-git", "--force"],
            work,
            env,
            undefined,
            30000,
          ).done;
          expectStatus(result, 0);
          expect(readFileSync(join(work, `online-${index}`, "README.md"), "utf8")).toContain(b.marker);
          const tarPath = join(expectedCacheRoot, "github", b.repo.replace("/", "-"), "main.tar.gz");
          expect(existsSync(tarPath), `downloaded cache for ${b.name}`).toBe(true);
          expect(existsSync(`${tarPath}.meta.json`), `generated provenance for ${b.name}`).toBe(true);
          const meta = JSON.parse(readFileSync(`${tarPath}.meta.json`, "utf8")) as {
            provider: string;
            repo: string;
            ref: string;
          };
          expect(meta.provider).toBe("github");
          expect(meta.repo).toBe(b.repo);
          expect(meta.ref).toBe("main");
        }
        expect(readdirSync(work).sort()).toEqual(["online-0", "online-1", "online-2"]);
        const cacheDigestBefore = treeDigest(expectedCacheRoot);

        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));

        const guardPath = join(root!, "builtin-net-guard.mjs");
        writeFileSync(guardPath, NET_GUARD_SCRIPT, "utf8");
        const netLog = join(root!, "builtin-net-guard.log");
        for (const [index, b] of builtins.entries()) {
          for (const [entryLabel, entry] of [
            ["bin", binEntry],
            ["dist", distEntry],
          ] as const) {
            const env = makeEnv(join(root!, `builtin-offline-config-${index}-${entryLabel}`), {
              HOME: home,
              USERPROFILE: home,
              GIGET_GITHUB_URL: serverUrl,
              SANJING_NET_GUARD_LOG: netLog,
            });
            delete env.XDG_CACHE_HOME;
            const result = runCliGuarded(
              ["init", `offline-${entryLabel}-${index}`, "-t", b.name, "--offline", "--no-git", "--force"],
              work,
              env,
              guardPath,
              entry,
            );
            expectStatus(result, 0);
            expect(
              readFileSync(join(work, `offline-${entryLabel}-${index}`, "README.md"), "utf8"),
            ).toContain(b.marker);
          }
        }
        expect(existsSync(netLog)).toBe(false);
        expect(treeDigest(expectedCacheRoot)).toBe(cacheDigestBefore);
        expect(stagingLeftovers(work)).toEqual([]);
      } finally {
        if (server.listening) {
          server.closeAllConnections();
          await new Promise<void>((resolve) => server.close(() => resolve()));
        }
      }
    },
    60000,
  );

  it.skipIf(process.platform === "win32")(
    "cleans up staging and exits 130 when SIGINT interrupts template copy",
    async () => {
      const tpl = createSmokeTemplate(root!);
      writeFileSync(join(tpl, "src", "raw.bin"), "binary-data", "utf8");
      const preload = join(root!, "slow-fs-copy.mjs");
      writeFileSync(preload, SLOW_FS_SCRIPT, "utf8");
      const work = join(root!, "sig-stage-work");
      mkdirSync(work);
      const target = join(work, "demo");
      mkdirSync(target);
      writeFileSync(join(target, "keep.txt"), "old-content", "utf8");
      const marker = join(work, "copy-marker");
      const env = makeEnv(join(root!, "sig-stage-config"), { SLOW_COPY_MARKER: marker });

      const started = spawnCliPrefixed(
        ["init", "demo", "-t", tpl, "--offline", "--force", "--no-git"],
        work,
        env,
        preload,
      );
      expect(await waitForFile(marker)).toBe(true);
      started.child.kill("SIGINT");
      const result = await started.done;

      expect(result.status).toBe(130);
      expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("old-content");
      expect(existsSync(join(target, "package.json"))).toBe(false);
      expect(stagingLeftovers(work)).toEqual([]);
    },
    15000,
  );

  it.skipIf(process.platform === "win32")(
    "restores the original directory and exits 130 when SIGINT interrupts target replacement",
    async () => {
      const tpl = createSmokeTemplate(root!);
      const preload = join(root!, "slow-fs-rename.mjs");
      writeFileSync(preload, SLOW_FS_SCRIPT, "utf8");
      const work = join(root!, "sig-replace-work");
      mkdirSync(work);
      const target = join(work, "demo");
      mkdirSync(target);
      writeFileSync(join(target, "keep.txt"), "old-content", "utf8");
      const marker = join(work, "rename-marker");
      const release = join(work, "rename-release");
      const env = makeEnv(join(root!, "sig-replace-config"), {
        SLOW_RENAME_MARKER: marker,
        SLOW_RENAME_RELEASE: release,
        SLOW_RENAME_MATCH: "demo",
      });

      const started = spawnCliPrefixed(
        ["init", "demo", "-t", tpl, "--offline", "--force", "--no-git"],
        work,
        env,
        preload,
      );
      expect(await waitForFile(marker)).toBe(true);
      started.child.kill("SIGINT");
      await new Promise((resolve) => setTimeout(resolve, 250));
      writeFileSync(release, "release", "utf8");
      const result = await started.done;

      expect(result.status).toBe(130);
      expect(readFileSync(join(target, "keep.txt"), "utf8")).toBe("old-content");
      expect(existsSync(join(target, "package.json"))).toBe(false);
      expect(stagingLeftovers(work)).toEqual([]);
    },
    15000,
  );

  it("keeps the backup and reports its path when replacement and rollback renames both fail", () => {
    const tpl = createSmokeTemplate(root!);
    const preload = join(root!, "slow-fs-fail.mjs");
    writeFileSync(preload, SLOW_FS_SCRIPT, "utf8");
    const work = join(root!, "double-failure-work");
    mkdirSync(work);
    const target = join(work, "demo");
    mkdirSync(target);
    writeFileSync(join(target, "keep.txt"), "old-content", "utf8");
    const env = makeEnv(join(root!, "double-failure-config"), {
      FAIL_RENAME_MATCH: "1",
      SLOW_RENAME_MATCH: "demo",
    });

    const result = spawnSync(
      process.execPath,
      ["--import", pathToFileURL(preload).href, binEntry, "init", "demo", "-t", tpl, "--offline", "--force", "--no-git"],
      { cwd: work, env, encoding: "utf8", timeout: 30000 },
    );
    if (result.error) throw result.error;
    expect(result.status).toBe(1);
    const combined = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
    expect(combined).toContain("Failed to restore original directory. Backup retained at:");
    const entries = readdirSync(work);
    const backupName = entries.find((name) => name.startsWith(".demo.backup-"));
    expect(backupName).toBeDefined();
    expect(entries.some((name) => name.includes(".demo.staging-"))).toBe(false);
    expect(existsSync(target)).toBe(false);
    expect(readFileSync(join(work, backupName!, "keep.txt"), "utf8")).toBe("old-content");
  });

  it("keeps the created project and prints the retry command when --install fails", () => {
    const tpl = createSmokeTemplate(root!);
    const work = join(root!, "install-failure-work");
    mkdirSync(work);
    const emptyBin = join(root!, "empty-bin");
    mkdirSync(emptyBin);
    const env = makeEnv(join(root!, "install-failure-config"), {
      PATH: emptyBin,
      npm_config_user_agent: "npm/10.0.0 node/v24",
    });

    const result = runCli(["init", "install-fail-app", "-t", tpl, "--force", "--no-git", "--install"], work, env);
    expectStatus(result, 1);
    const combined = `${result.stdout}\n${result.stderr}`;
    expect(combined).toContain("Installation failed. Project kept at");
    expect(combined).toContain("Retry: pnpm install");
    expect(existsSync(join(work, "install-fail-app", "package.json"))).toBe(true);
    expect(stagingLeftovers(work)).toEqual([]);
  });
});
