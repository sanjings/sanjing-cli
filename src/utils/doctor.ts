/**
 * `s-cli doctor`：环境与模板源体检。
 *
 * 核心检查逻辑只读 DoctorProbes 提供的数据，真实探测集中在 createDefaultProbes：
 * 单测可以注入任意探针结果（Node 版本、缺失的 git、损坏的配置、不可达清单），
 * 不需要真的改本机环境或联网。
 */
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";

import chalk from "chalk";

import { CLI_BIN_NAME } from "../config.js";
import { redactSecrets } from "./auth.js";
import { fetchRegistryTemplates, inspectRegistryCache, resolveRegistryUrl } from "./registry.js";
import type { TemplateEntry } from "./template-schema.js";
import { getConfigPath, getRegistryCachePath, readUserConfig } from "./user-config.js";

export type DoctorCheckStatus = "pass" | "warn" | "fail";

export interface DoctorCheck {
  id: "node" | "package-managers" | "git" | "config" | "registry-cache" | "registry";
  label: string;
  status: DoctorCheckStatus;
  detail: string;
  /** 可执行的下一步；仅 warn / fail 时提供。 */
  suggestion?: string;
}

export interface DoctorReport {
  checks: DoctorCheck[];
  /** 没有任何 fail 项时为 true（只有 warn 不算失败）。 */
  ok: boolean;
  passCount: number;
  warnCount: number;
  failCount: number;
}

export interface PackageManagerInfo {
  name: string;
  version: string;
}

export interface ConfigProbeResult {
  path: string;
  status: "missing" | "ok" | "invalid";
  error?: string;
  templateCount?: number;
  registryUrl?: string;
}

export type CacheProbeResult =
  | { path: string; status: "missing" }
  | { path: string; status: "ok"; url: string; fetchedAt: string; templateCount: number }
  | { path: string; status: "invalid"; error: string };

/**
 * 体检需要的全部外部事实。真实实现见 createDefaultProbes；单测直接构造对象即可。
 */
export interface DoctorProbes {
  nodeVersion: string;
  packageManagers: PackageManagerInfo[];
  /** 可用时为 git 版本号（不含 `git version ` 前缀）。 */
  gitVersion?: string;
  config: ConfigProbeResult;
  cache: CacheProbeResult;
  /** 生效的远端清单地址（环境变量优先于配置文件）；未配置为 undefined。 */
  registryUrl?: string;
  /** 联网拉取并做 schema 校验；失败抛错。 */
  fetchRegistry: (url: string) => Promise<TemplateEntry[]>;
  /** 脱敏用：这些环境变量里的 Token 值不会出现在输出里。 */
  env?: NodeJS.ProcessEnv;
}

/** Node.js 最低版本要求，与 package.json 的 engines 保持一致。 */
export const MIN_NODE_VERSION = "20.0.0";
const MIN_NODE_MAJOR = 20;

const AUTH_ENV_KEYS = ["GIGET_AUTH", "GITHUB_TOKEN", "GITLAB_TOKEN"] as const;

export async function runDoctorChecks(probes: DoctorProbes): Promise<DoctorReport> {
  const secrets = collectSecrets(probes.env);
  const checks: DoctorCheck[] = [
    checkNode(probes.nodeVersion),
    checkPackageManagers(probes.packageManagers),
    checkGit(probes.gitVersion),
    checkConfig(probes.config, secrets),
    checkCache(probes.cache, probes.registryUrl, secrets),
    await checkRegistry(probes, secrets),
  ];

  const passCount = checks.filter((check) => check.status === "pass").length;
  const warnCount = checks.filter((check) => check.status === "warn").length;
  const failCount = checks.filter((check) => check.status === "fail").length;

  return { checks, ok: failCount === 0, passCount, warnCount, failCount };
}

export function checkNode(version: string): DoctorCheck {
  const major = parseMajor(version);
  if (major === undefined) {
    return {
      id: "node",
      label: "Node.js",
      status: "fail",
      detail: `Could not parse Node.js version "${version}".`,
      suggestion: `Install Node.js ${MIN_NODE_VERSION} or later from https://nodejs.org, then re-run "${CLI_BIN_NAME} doctor".`,
    };
  }

  if (major < MIN_NODE_MAJOR) {
    return {
      id: "node",
      label: "Node.js",
      status: "fail",
      detail: `Node.js ${version} is below the required >=${MIN_NODE_VERSION}.`,
      suggestion: `Upgrade Node.js to ${MIN_NODE_VERSION} or later from https://nodejs.org, then re-run "${CLI_BIN_NAME} doctor".`,
    };
  }

  return {
    id: "node",
    label: "Node.js",
    status: "pass",
    detail: `Node.js ${version} satisfies >=${MIN_NODE_VERSION}.`,
  };
}

export function checkPackageManagers(packageManagers: PackageManagerInfo[]): DoctorCheck {
  if (packageManagers.length === 0) {
    return {
      id: "package-managers",
      label: "Package managers",
      status: "fail",
      detail: "No package manager found (checked pnpm, yarn, npm).",
      suggestion:
        "Install pnpm, yarn or npm and make sure it is on PATH so dependencies can be installed and scripts can be run.",
    };
  }

  const available = packageManagers.map((item) => `${item.name} ${item.version}`).join(", ");
  return {
    id: "package-managers",
    label: "Package managers",
    status: "pass",
    detail: `Available: ${available}.`,
  };
}

export function checkGit(gitVersion?: string): DoctorCheck {
  if (!gitVersion) {
    return {
      id: "git",
      label: "Git",
      status: "warn",
      detail: "git was not found in PATH.",
      suggestion:
        'Install Git and make sure it is on PATH; "--git" template cloning and automatic "git init" will be unavailable until then.',
    };
  }

  return {
    id: "git",
    label: "Git",
    status: "pass",
    detail: `git ${gitVersion} is available.`,
  };
}

function checkConfig(config: ConfigProbeResult, secrets: string[]): DoctorCheck {
  const path = redactSecrets(config.path, secrets);

  if (config.status === "missing") {
    return {
      id: "config",
      label: "Config file",
      status: "pass",
      detail: `No config file at ${path}; using the default configuration.`,
    };
  }

  if (config.status === "ok") {
    const details = [`${String(config.templateCount ?? 0)} local template(s)`];
    if (config.registryUrl) details.push("remote registry configured");
    return {
      id: "config",
      label: "Config file",
      status: "pass",
      detail: `Config file ${path} is valid (${details.join(", ")}).`,
    };
  }

  const error = redactSecrets(config.error ?? "unknown error", secrets);
  return {
    id: "config",
    label: "Config file",
    status: "fail",
    detail: `Config file ${path} is invalid: ${error}.`,
    suggestion: `Fix the JSON in ${path} or delete the file to reset to defaults, then re-run "${CLI_BIN_NAME} doctor".`,
  };
}

function checkCache(cache: CacheProbeResult, registryUrl: string | undefined, secrets: string[]): DoctorCheck {
  const path = redactSecrets(cache.path, secrets);

  if (cache.status === "missing") {
    return {
      id: "registry-cache",
      label: "Registry cache",
      status: "pass",
      detail: `No registry cache at ${path} yet.`,
    };
  }

  if (cache.status === "invalid") {
    const error = redactSecrets(cache.error, secrets);
    return {
      id: "registry-cache",
      label: "Registry cache",
      status: "warn",
      detail: `Registry cache ${path} is unreadable: ${error}.`,
      suggestion: `Delete ${path} or run "${CLI_BIN_NAME} template registry sync" to rebuild it.`,
    };
  }

  if (registryUrl && cache.url !== registryUrl) {
    return {
      id: "registry-cache",
      label: "Registry cache",
      status: "warn",
      detail:
        `Registry cache at ${path} holds ${String(cache.templateCount)} template(s) from ${redactSecrets(cache.url, secrets)} ` +
        `and is ignored because the configured registry is ${redactSecrets(registryUrl, secrets)}.`,
      suggestion: `Run "${CLI_BIN_NAME} template registry sync" to refresh the cache for the current registry.`,
    };
  }

  return {
    id: "registry-cache",
    label: "Registry cache",
    status: "pass",
    detail: `Registry cache at ${path} holds ${String(cache.templateCount)} template(s), fetched at ${cache.fetchedAt}.`,
  };
}

async function checkRegistry(probes: DoctorProbes, secrets: string[]): Promise<DoctorCheck> {
  if (!probes.registryUrl) {
    return {
      id: "registry",
      label: "Remote registry",
      status: "pass",
      detail: "No remote registry configured; using built-in templates.",
    };
  }

  const displayUrl = redactSecrets(probes.registryUrl, secrets);

  try {
    const templates = await probes.fetchRegistry(probes.registryUrl);
    return {
      id: "registry",
      label: "Remote registry",
      status: "pass",
      detail: `Remote registry ${displayUrl} is reachable (${String(templates.length)} template(s)).`,
    };
  } catch (error) {
    const reason = redactSecrets(describeError(error), secrets);
    return {
      id: "registry",
      label: "Remote registry",
      status: "warn",
      detail: `Remote registry ${displayUrl} is unreachable or invalid: ${reason}. ${cacheFallbackNote(probes.cache, probes.registryUrl)}`,
      suggestion: `Check the URL with "${CLI_BIN_NAME} template registry show" and retry "${CLI_BIN_NAME} template registry sync".`,
    };
  }
}

function cacheFallbackNote(cache: CacheProbeResult, registryUrl: string): string {
  if (cache.status === "ok" && cache.url === registryUrl) {
    return `Falling back to ${String(cache.templateCount)} cached template(s).`;
  }
  return "Falling back to built-in templates.";
}

/** 按状态渲染一行行体检报告；拆出成数组方便单测直接断言文案。 */
export function formatDoctorReport(report: DoctorReport): string[] {
  const lines: string[] = [];
  lines.push(chalk.cyan(`${CLI_BIN_NAME} doctor`));

  for (const check of report.checks) {
    lines.push("");
    lines.push(`  ${statusBadge(check.status)} ${chalk.bold(check.label)}`);
    lines.push(`      ${check.detail}`);
    if (check.suggestion) {
      lines.push(`      ${chalk.gray(`→ ${check.suggestion}`)}`);
    }
  }

  lines.push("");
  lines.push(
    `  Summary: ${String(report.passCount)} passed, ${String(report.warnCount)} warning(s), ${String(report.failCount)} failed.`,
  );
  if (!report.ok) {
    lines.push(chalk.red(`  Fix the failed check(s) above and re-run "${CLI_BIN_NAME} doctor".`));
  }

  return lines;
}

export function printDoctorReport(report: DoctorReport, log: (line: string) => void = console.log): void {
  for (const line of formatDoctorReport(report)) {
    log(line);
  }
}

function statusBadge(status: DoctorCheckStatus): string {
  if (status === "pass") return chalk.green("PASS");
  if (status === "warn") return chalk.yellow("WARN");
  return chalk.red("FAIL");
}

export interface DefaultProbeOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** 真实探测：读本机 Node / 包管理器 / git / 配置 / 缓存，并用与 CLI 相同的超时和 schema 校验访问清单。 */
export function createDefaultProbes(
  env: NodeJS.ProcessEnv = process.env,
  options: DefaultProbeOptions = {},
): DoctorProbes {
  return {
    nodeVersion: process.versions.node,
    packageManagers: probePackageManagers(),
    gitVersion: probeGitVersion(),
    config: probeConfig(env),
    cache: probeCache(env),
    registryUrl: resolveRegistryUrl(env),
    fetchRegistry: (url) => fetchRegistryTemplates(url, { fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs }),
    env,
  };
}

export function probeConfig(env: NodeJS.ProcessEnv = process.env): ConfigProbeResult {
  const path = getConfigPath(env);
  if (!existsSync(path)) return { path, status: "missing" };

  try {
    const config = readUserConfig(env);
    return {
      path,
      status: "ok",
      templateCount: config.templates.length,
      registryUrl: config.registry.url,
    };
  } catch (error) {
    /** readUserConfig 的错误信息自带「Invalid config file <path>: 」前缀，这里去掉避免和展示文案重复。 */
    const message = describeError(error);
    const prefix = `Invalid config file ${path}: `;
    return { path, status: "invalid", error: message.startsWith(prefix) ? message.slice(prefix.length) : message };
  }
}

export function probeCache(env: NodeJS.ProcessEnv = process.env): CacheProbeResult {
  const path = getRegistryCachePath(env);
  const inspection = inspectRegistryCache(env);

  if (inspection.status === "missing") return { path, status: "missing" };
  if (inspection.status === "corrupt") return { path, status: "invalid", error: inspection.reason };

  const { cache } = inspection;
  return {
    path,
    status: "ok",
    url: cache.url,
    fetchedAt: cache.fetchedAt,
    templateCount: cache.templates.length,
  };
}

const PACKAGE_MANAGERS = ["pnpm", "yarn", "npm"] as const;

function probePackageManagers(): PackageManagerInfo[] {
  const found: PackageManagerInfo[] = [];
  for (const name of PACKAGE_MANAGERS) {
    const version = probeCommandVersion(name, ["--version"]);
    if (version) found.push({ name, version });
  }
  return found;
}

function probeGitVersion(): string | undefined {
  const output = probeCommandVersion("git", ["--version"]);
  return output?.replace(/^git version\s+/i, "");
}

function probeCommandVersion(command: string, args: string[]): string | undefined {
  const result = spawnSync(command, args, {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: process.platform === "win32",
  });
  if (result.error || result.status !== 0) return undefined;

  const firstLine = (result.stdout || "").trim().split(/\r?\n/)[0]?.trim();
  return firstLine ? firstLine : undefined;
}

function parseMajor(version: string): number | undefined {
  const major = version.trim().replace(/^v/i, "").split(".")[0] ?? "";
  if (!/^\d+$/.test(major)) return undefined;
  return Number(major);
}

function collectSecrets(env: NodeJS.ProcessEnv | undefined): string[] {
  if (!env) return [];
  const secrets: string[] = [];
  for (const key of AUTH_ENV_KEYS) {
    const value = env[key]?.trim();
    if (value) secrets.push(value);
  }
  return secrets;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
