import { execFile, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { promisify } from "node:util";

import { createRedactor } from "./auth.js";
import { fetchRegistryTemplates, inspectRegistryCache, resolveRegistryUrl } from "./registry.js";
import { badge, c, CLI_BIN_NAME, describeError } from "./shared.js";
import { getConfigPath, getRegistryCachePath, readUserConfig, type TemplateEntry } from "./user-config.js";

const execFileAsync = promisify(execFile);
const PMS = ["pnpm", "yarn", "npm"] as const;
const SEMVER_RE = /^v?(\d+)\.\d+\.\d+(?:[-+][\w.-]+)?$/i;
const RERUN = `re-run "${CLI_BIN_NAME} doctor"`;
const SYNC = `"${CLI_BIN_NAME} template registry sync"`;
const L = {
  node: "Node.js",
  "package-managers": "Package managers",
  git: "Git",
  config: "Config file",
  "registry-cache": "Registry cache",
  registry: "Remote registry",
} as const;
export const MIN_NODE_VERSION = "22.0.0";
export type DoctorCheckStatus = "pass" | "warn" | "fail";
export interface DoctorCheck {
  id: keyof typeof L;
  label: string;
  status: DoctorCheckStatus;
  detail: string;
  suggestion?: string;
}
export interface DoctorReport {
  checks: DoctorCheck[];
  ok: boolean;
  passCount: number;
  warnCount: number;
  failCount: number;
}
export interface DoctorProbes {
  nodeVersion: string;
  packageManagers: Array<{ name: string; version: string }>;
  gitVersion?: string;
  config: {
    path: string;
    status: "missing" | "ok" | "invalid";
    error?: string;
    templateCount?: number;
    registryUrl?: string;
  };
  cache:
    | { path: string; status: "missing" }
    | { path: string; status: "ok"; url: string; fetchedAt: string; templateCount: number }
    | { path: string; status: "invalid"; error: string };
  registryUrl?: string;
  fetchRegistry: (url: string) => Promise<TemplateEntry[]>;
  env?: NodeJS.ProcessEnv;
}
const mk = (id: DoctorCheck["id"], status: DoctorCheckStatus, detail: string, sug?: string): DoctorCheck =>
  sug ? { id, label: L[id], status, detail, suggestion: sug } : { id, label: L[id], status, detail };
export function checkNode(version: string): DoctorCheck {
  const major = SEMVER_RE.exec(version.trim())?.[1];
  const dl = `${MIN_NODE_VERSION} or later from https://nodejs.org, then ${RERUN}.`;
  if (!major) return mk("node", "fail", `Could not parse Node.js version "${version}".`, `Install Node.js ${dl}`);
  if (Number(major) < 22)
    return mk(
      "node",
      "fail",
      `Node.js ${version} is below the required >=${MIN_NODE_VERSION}.`,
      `Upgrade Node.js to ${dl}`,
    );
  return mk("node", "pass", `Node.js ${version} satisfies >=${MIN_NODE_VERSION}.`);
}
export async function runDoctorChecks(probes: DoctorProbes): Promise<DoctorReport> {
  const r = createRedactor([], probes.env ?? {});
  const { config: cfg, cache, registryUrl: regUrl, packageManagers: pms, gitVersion } = probes;
  const pmSug =
    "Install pnpm, yarn or npm and make sure it is on PATH so dependencies can be installed and scripts can be run.";
  const pm = pms.length
    ? mk("package-managers", "pass", `Available: ${pms.map((p) => `${p.name} ${p.version}`).join(", ")}.`)
    : mk("package-managers", "fail", "No package manager found (checked pnpm, yarn, npm).", pmSug);
  const gitSug =
    'Install Git and make sure it is on PATH; "--git" template cloning and automatic "git init" will be unavailable until then.';
  const git = gitVersion
    ? mk("git", "pass", `git ${gitVersion} is available.`)
    : mk("git", "warn", "git was not found in PATH.", gitSug);
  const cp = r(cfg.path);
  let cf: DoctorCheck;
  if (cfg.status === "missing") cf = mk("config", "pass", `No config file at ${cp}; using the default configuration.`);
  else if (cfg.status === "ok") {
    const ext = cfg.registryUrl ? ", remote registry configured" : "";
    cf = mk(
      "config",
      "pass",
      `Config file ${cp} is valid (${String(cfg.templateCount ?? 0)} local template(s)${ext}).`,
    );
  } else {
    const sug = `Fix the JSON in ${cp} or delete the file to reset to defaults, then ${RERUN}.`;
    cf = mk("config", "fail", `Config file ${cp} is invalid: ${r(cfg.error ?? "unknown error")}.`, sug);
  }
  const xp = r(cache.path);
  let ca: DoctorCheck;
  if (cache.status === "missing") ca = mk("registry-cache", "pass", `No registry cache at ${xp} yet.`);
  else if (cache.status === "invalid") {
    const d = `Registry cache ${xp} is unreadable: ${r(cache.error)}.`;
    ca = mk("registry-cache", "warn", d, `Delete ${xp} or run ${SYNC} to rebuild it.`);
  } else if (regUrl && cache.url !== regUrl) {
    const d = `Registry cache at ${xp} holds ${String(cache.templateCount)} template(s) from ${r(cache.url)} and is ignored because the configured registry is ${r(regUrl)}.`;
    ca = mk("registry-cache", "warn", d, `Run ${SYNC} to refresh the cache for the current registry.`);
  } else {
    const d = `Registry cache at ${xp} holds ${String(cache.templateCount)} template(s), fetched at ${cache.fetchedAt}.`;
    ca = mk("registry-cache", "pass", d);
  }
  let reg: DoctorCheck;
  if (!regUrl) reg = mk("registry", "pass", "No remote registry configured; using built-in templates.");
  else {
    const u = r(regUrl);
    try {
      const list = await probes.fetchRegistry(regUrl);
      reg = mk("registry", "pass", `Remote registry ${u} is reachable (${String(list.length)} template(s)).`);
    } catch (e) {
      const fb =
        cache.status === "ok" && cache.url === regUrl
          ? `Falling back to ${String(cache.templateCount)} cached template(s).`
          : "Falling back to built-in templates.";
      const d = `Remote registry ${u} is unreachable or invalid: ${r(describeError(e))}. ${fb}`;
      const sug = `Check the URL with "${CLI_BIN_NAME} template registry show" and retry ${SYNC}.`;
      reg = mk("registry", "warn", d, sug);
    }
  }
  const checks = [checkNode(probes.nodeVersion), pm, git, cf, ca, reg];
  const cnt = (s: DoctorCheckStatus): number => checks.filter((x) => x.status === s).length;
  const failCount = cnt("fail");
  return { checks, ok: failCount === 0, passCount: cnt("pass"), warnCount: cnt("warn"), failCount };
}
export function formatDoctorReport(report: DoctorReport): string[] {
  const lines = [c("cyan", `${CLI_BIN_NAME} doctor`)];
  for (const x of report.checks) {
    lines.push("", `  ${badge(x.status)} ${c("bold", x.label)}`, `      ${x.detail}`);
    if (x.suggestion) lines.push(`      ${c("gray", `→ ${x.suggestion}`)}`);
  }
  const sum = `  Summary: ${String(report.passCount)} passed, ${String(report.warnCount)} warning(s), ${String(report.failCount)} failed.`;
  lines.push("", sum);
  if (!report.ok) lines.push(c("red", `  Fix the failed check(s) above and ${RERUN}.`));
  return lines;
}
export function probeConfig(env: NodeJS.ProcessEnv = process.env): DoctorProbes["config"] {
  const path = getConfigPath(env);
  if (!existsSync(path)) return { path, status: "missing" };
  try {
    const cfg = readUserConfig(env);
    return { path, status: "ok", templateCount: cfg.templates.length, registryUrl: cfg.registry.url };
  } catch (e) {
    const msg = describeError(e);
    const p = `Invalid config file ${path}: `;
    return { path, status: "invalid", error: msg.startsWith(p) ? msg.slice(p.length) : msg };
  }
}
export function probeCache(env: NodeJS.ProcessEnv = process.env): DoctorProbes["cache"] {
  const path = getRegistryCachePath(env);
  const res = inspectRegistryCache(env);
  if (res.status !== "valid")
    return res.status === "missing" ? { path, status: "missing" } : { path, status: "invalid", error: res.reason };
  const { url, fetchedAt, templates } = res.cache;
  return { path, status: "ok", url, fetchedAt, templateCount: templates.length };
}
type ProbeOpts = { fetchImpl?: typeof fetch; timeoutMs?: number };
const shell = process.platform === "win32";
const firstLine = (s: string): string | undefined => s.trim().split(/\r?\n/)[0]?.trim() || undefined;
const toProbes = (
  env: NodeJS.ProcessEnv,
  vers: Array<string | undefined>,
  gitRaw: string | undefined,
  fetchRegistry: (url: string) => Promise<TemplateEntry[]>,
): DoctorProbes => ({
  nodeVersion: process.versions.node,
  packageManagers: PMS.flatMap((name, i) => (vers[i] ? [{ name, version: vers[i] }] : [])),
  gitVersion: gitRaw?.replace(/^git version\s+/i, ""),
  config: probeConfig(env),
  cache: probeCache(env),
  registryUrl: resolveRegistryUrl(env),
  fetchRegistry,
  env,
});
export function createDefaultProbes(env: NodeJS.ProcessEnv = process.env, opts: ProbeOpts = {}): DoctorProbes {
  const run = (cmd: string): string | undefined => {
    const r = spawnSync(cmd, ["--version"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell });
    return r.error || r.status !== 0 ? undefined : firstLine(r.stdout || "");
  };
  return toProbes(env, PMS.map(run), run("git"), (url) => fetchRegistryTemplates(url, { ...opts, env }));
}
export async function runDoctorCommand(probes?: DoctorProbes, json = false): Promise<DoctorReport> {
  let active = probes;
  if (!active) {
    const run = (cmd: string): Promise<string | undefined> =>
      execFileAsync(cmd, ["--version"], { encoding: "utf8", shell }).then(
        ({ stdout }) => firstLine(stdout),
        () => undefined,
      );
    const regUrl = resolveRegistryUrl(process.env);
    const pre = regUrl ? fetchRegistryTemplates(regUrl, { env: process.env }) : undefined;
    pre?.catch(() => {});
    const [vers, gitRaw] = await Promise.all([Promise.all(PMS.map(run)), run("git")]);
    active = toProbes(process.env, vers, gitRaw, (u) => (pre && u === regUrl ? pre : fetchRegistryTemplates(u)));
  }
  const report = await runDoctorChecks(active);
  if (json) console.log(JSON.stringify(report, null, 2));
  else formatDoctorReport(report).forEach((line) => console.log(line));
  return report;
}
