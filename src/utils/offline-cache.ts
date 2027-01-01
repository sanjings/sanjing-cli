import { createHash, randomBytes } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, resolve, sep } from "node:path";
import { redactSecrets } from "./auth.js";
import { c } from "./shared.js";
import { gunzipSync } from "node:zlib";

/** giget 2.0.0 内置的 hosted provider 名称（大小写敏感）。 */
const HOSTED_PROVIDERS = new Set(["github", "gh", "gitlab", "bitbucket", "sourcehut"]);
const SOURCE_PROTO_RE = /^([\w-.]+):/;
/** 与 giget 2.0.0 parseGitURI 相同的模板输入解析规则。 */
const GIT_URI_RE = /^(?<repo>[\w.-]+\/[\w.-]+)(?<subdir>[^#]+)?(?<ref>#[\w./@-]+)?/;

export type OfflineCacheInspection =
  | { status: "verified"; provider: string; repo: string; ref: string; tarPath: string }
  | { status: "missing"; provider: string; repo: string; ref: string; tarPath: string; cacheKey: string }
  | {
      status: "ambiguous";
      provider: string;
      repo: string;
      ref: string;
      tarPath: string;
      cacheKey: string;
      candidates: string[];
    }
  | { status: "unsafe-ref"; ref: string }
  | { status: "unmappable"; reason: string }
  | { status: "unverified"; provider: string; repo: string; ref: string; tarPath: string; cacheKey: string; reason: string };

export interface TemplateSourceIdentity {
  provider: string;
  baseUrl: string;
  repo: string;
  ref: string;
  subdir: string;
  source: string;
  templateName: string;
  relativePath: string;
  cachePath: string;
}

/** 与 giget 2.0.0 cacheDirectory() 保持一致的缓存根目录。 */
export function gigetCacheDirectory(): string {
  const cacheDir = process.env.XDG_CACHE_HOME
    ? resolve(process.env.XDG_CACHE_HOME, "giget")
    : resolve(homedir(), ".cache/giget");
  if (process.platform === "win32") return resolve(tmpdir(), "giget");
  return cacheDir;
}

function isCanonicalRef(ref: string): boolean {
  if (!ref || ref.includes("\\")) return false;
  if (ref.startsWith("/") || ref.endsWith("/")) return false;
  return ref.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

/** 按磁盘上的真实大小写逐段匹配，避免大小写不敏感文件系统把不同来源/ref 视为同一缓存文件。 */
function existsWithExactCase(root: string, segments: string[]): boolean {
  let current = root;
  if (!existsSync(current)) return false;
  for (let i = 0; i < segments.length; i++) {
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      return false;
    }
    const entry = entries.find((e) => e.name === segments[i]);
    if (!entry) return false;
    const isLast = i === segments.length - 1;
    if (isLast) {
      if (!entry.isFile()) return false;
      return true;
    }
    if (!entry.isDirectory()) return false;
    current = resolve(current, segments[i]);
  }
  return false;
}

/** github/gitlab/bitbucket/sourcehut provider 会把 repo 中的 '/' 替换为 '-'，再由 giget 把非字母数字与 '-' 统一替换为 '-'。 */
function sanitizeTemplateName(repo: string): string {
  return repo.replace("/", "-").replace(/[^\da-z-]/gi, "-");
}

function providerBaseUrl(provider: string): string {
  switch (provider) {
    case "github":
    case "gh":
      return (process.env.GIGET_GITHUB_URL || "https://api.github.com").replace(/\/+$/, "");
    case "gitlab":
      return (process.env.GIGET_GITLAB_URL || "https://gitlab.com").replace(/\/+$/, "");
    case "bitbucket":
      return "https://bitbucket.org";
    case "sourcehut":
      return "https://git.sr.ht";
    case "http":
    case "https":
      return "";
    default:
      return "";
  }
}

function normalizeSubdir(subdir: string | undefined): string {
  const value = (subdir || "/").trim();
  if (!value || value === "/") return "/";
  const normalized = value.startsWith("/") ? value : `/${value}`;
  return normalized.replace(/\/+$/, "") || "/";
}

function sha256Buffer(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

function sha256File(path: string): string {
  return sha256Buffer(readFileSync(path));
}

function parseHostedSource(source: string):
  | { ok: true; provider: string; baseUrl: string; repo: string; ref: string; subdir: string }
  | { ok: false; status: "unmappable"; reason: string }
  | { ok: false; status: "unsafe-ref"; ref: string } {
  const input = source.trim();
  const proto = SOURCE_PROTO_RE.exec(input);
  const provider = proto ? proto[1] : "github";
  if (!HOSTED_PROVIDERS.has(provider)) {
    return {
      ok: false,
      status: "unmappable",
      reason: proto ? `unsupported provider "${provider}"` : "template source is not a hosted provider source",
    };
  }
  const rest = proto ? input.slice(proto[0].length) : input;
  const parsed = GIT_URI_RE.exec(rest);
  if (!parsed || parsed[0] !== rest || !parsed.groups) {
    return { ok: false, status: "unmappable", reason: "the source cannot be parsed into owner/repo, subdir and ref" };
  }
  const repo = parsed.groups.repo;
  const subdir = normalizeSubdir(parsed.groups.subdir);
  const ref = parsed.groups.ref ? parsed.groups.ref.slice(1) : "main";
  if (!isCanonicalRef(ref)) return { ok: false, status: "unsafe-ref", ref };
  return { ok: true, provider, baseUrl: providerBaseUrl(provider), repo, ref, subdir };
}

function candidateRepos(templateName: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < templateName.length; i++) {
    if (templateName[i] === "-") out.push(`${templateName.slice(0, i)}/${templateName.slice(i + 1)}`);
  }
  return out;
}

/** CLI 专属来源元数据文件；giget 自己的 etag 文件（<tar>.json）保持原样，不纳入来源校验。 */
function sidecarCandidates(tarPath: string): string[] {
  return [`${tarPath}.meta.json`];
}

interface SidecarData {
  provider?: string;
  host?: string;
  baseUrl?: string;
  serviceUrl?: string;
  serviceBaseUrl?: string;
  repo?: string;
  ref?: string;
  subdir?: string;
  source?: string;
  sha256?: string;
  size?: number;
  [key: string]: unknown;
}

function readSidecar(path: string): SidecarData | null {
  try {
    const raw = readFileSync(path, "utf8");
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return parsed as SidecarData;
  } catch {
    return null;
  }
}

function redactCredentials(value: string): string {
  let out = value.replace(/([a-z][a-z0-9+.-]*:\/\/)[^/?#\s]*@/gi, "$1***@");
  out = out.replace(/([?&])([^=&#\s"'<>]+)=([^&#\s"<>]+)/g, (m, p, k) => {
    const key = String(k).toLowerCase().replace(/[-_]/g, "");
    const sensitive = new Set(["accesstoken","token","privatetoken","refreshtoken","idtoken","apikey","key","secret","clientsecret","secretkey","privatekey","password","passwd","pwd","passphrase","auth","authorization","credential","credentials","signature","sig","sessiontoken","bearertoken"]);
    return sensitive.has(key) ? `${p}${k}=***` : m;
  });
  return out;
}

function normalizeUrl(value: string | undefined): string {
  const raw = redactCredentials((value || "").trim());
  if (!raw) return "";
  try {
    const url = new URL(raw);
    const protocol = url.protocol.toLowerCase();
    const host = url.hostname.toLowerCase();
    let port = url.port;
    if ((protocol === "http:" && port === "80") || (protocol === "https:" && port === "443")) port = "";
    const origin = port ? `${protocol}//${host}:${port}` : `${protocol}//${host}`;
    const path = url.pathname.replace(/\/+$/, "");
    return `${origin}${path === "/" ? "" : path}${url.search}${url.hash}`.replace(/\/+$/, "");
  } catch {
    return raw.replace(/\/+$/, "");
  }
}

function sidecarHost(sidecar: SidecarData): string {
  return sidecar.baseUrl || sidecar.host || sidecar.serviceBaseUrl || sidecar.serviceUrl || "";
}

function findSidecar(tarPath: string): SidecarData | null {
  for (const candidate of sidecarCandidates(tarPath)) {
    if (!existsSync(candidate)) continue;
    const parsed = readSidecar(candidate);
    if (parsed) return parsed;
  }
  return null;
}

function identityMatches(sidecar: SidecarData, expected: {
  provider: string;
  baseUrl: string;
  repo: string;
  ref: string;
  subdir: string;
}): boolean {
  if (sidecar.provider !== expected.provider) return false;
  if (normalizeUrl(sidecarHost(sidecar)) !== normalizeUrl(expected.baseUrl)) return false;
  if (sidecar.repo !== expected.repo) return false;
  if (sidecar.ref !== expected.ref) return false;
  return true;
}

/** 仅检查本地文件，不访问网络；判断 source 与最终 ref 是否能可靠对应到 giget 离线缓存文件。 */
export function inspectOfflineCache(source: string): OfflineCacheInspection {
  const parsed = parseHostedSource(source);
  if (!parsed.ok) {
    if (parsed.status === "unsafe-ref") return { status: "unsafe-ref", ref: parsed.ref };
    return { status: "unmappable", reason: parsed.reason };
  }
  const { provider, baseUrl, repo, ref, subdir } = parsed;
  const templateName = provider === "http" || provider === "https"
    ? ""
    : sanitizeTemplateName(repo);
  // For http sources, offline cache is not supported via this mapper.
  if (provider === "http" || provider === "https") {
    return { status: "unmappable", reason: "raw HTTP(S) templates cannot be mapped to a verified offline cache" };
  }
  const refParts = ref.split("/");
  const lastTag = `${refParts[refParts.length - 1]}.tar.gz`;
  const tarPath = resolve(gigetCacheDirectory(), provider, templateName, ...refParts.slice(0, -1), lastTag);
  const cacheKey = `${provider}/${templateName}/${ref}.tar.gz`;
  const exists = existsWithExactCase(gigetCacheDirectory(), [
    provider,
    templateName,
    ...refParts.slice(0, -1),
    lastTag,
  ]);
  if (!exists) return { status: "missing", provider, repo, ref, tarPath, cacheKey };
  const candidates = candidateRepos(templateName);
  const sidecar = findSidecar(tarPath);
  if (!sidecar) {
    if (candidates.length !== 1) {
      return { status: "ambiguous", provider, repo, ref, tarPath, cacheKey, candidates };
    }
    return { status: "unverified", provider, repo, ref, tarPath, cacheKey, reason: "no verified cache metadata" };
  }
  const fileHash = sha256File(tarPath);
  const fileSize = statSync(tarPath).size;
  if (sidecar.sha256 !== fileHash || sidecar.size !== fileSize) {
    return { status: "unverified", provider, repo, ref, tarPath, cacheKey, reason: "cache metadata does not match the cached file" };
  }
  if (!identityMatches(sidecar, { provider, baseUrl, repo, ref, subdir })) {
    return { status: "unverified", provider, repo, ref, tarPath, cacheKey, reason: "cache metadata does not match the template source" };
  }
  return { status: "verified", provider, repo, ref, tarPath };
}

export function resolveSourceIdentity(source: string, cacheRoot?: string): TemplateSourceIdentity | { status: "unmappable"; reason: string } | { status: "unsafe-ref"; ref: string } {
  const parsed = parseHostedSource(source);
  if (!parsed.ok) {
    if (parsed.status === "unsafe-ref") return { status: "unsafe-ref", ref: parsed.ref };
    return { status: "unmappable", reason: parsed.reason };
  }
  const root = cacheRoot || gigetCacheDirectory();
  const { provider, baseUrl, repo, ref, subdir } = parsed;
  let templateName = "";
  let relativePath = "";
  if (provider === "http" || provider === "https") {
    const normalizedSource = normalizeUrl(source.trim());
    const url = new URL(normalizedSource || source.trim());
    const name = basename(url.pathname) || "template";
    const identity = createHash("sha256").update(url.href).digest("hex");
    templateName = `${name}-${identity.slice(0, 12)}`.replace(/[^\da-z-]/gi, "-");
    relativePath = `${provider}/${templateName}/${identity}.tar.gz`;
  } else {
    templateName = sanitizeTemplateName(repo);
    const refParts = ref.split("/");
    const lastTag = `${refParts[refParts.length - 1]}.tar.gz`;
    relativePath = [provider, templateName, ...refParts.slice(0, -1), lastTag].join(sep).split(sep).join("/");
  }
  const cachePath = resolve(root, ...relativePath.split("/"));
  return {
    provider,
    baseUrl: redactCredentials(baseUrl),
    repo,
    ref,
    subdir,
    source: redactCredentials(source.trim()),
    templateName,
    relativePath,
    cachePath,
  };
}

export function verifyTarballIntegrity(path: string): void {
  if (!existsSync(path)) throw new Error(`Tarball not found: ${path}`);
  const stat = statSync(path);
  if (!stat.isFile() || stat.size === 0) throw new Error(`Tarball is empty: ${path}`);
  const buffer = readFileSync(path);
  let decompressed: Buffer;
  try {
    decompressed = gunzipSync(buffer);
  } catch {
    throw new Error(`Tarball is corrupt or incomplete: ${path}`);
  }
  if (decompressed.length < 1024) throw new Error(`Tarball is truncated: ${path}`);
}

export function writeVerifiedCacheMetadata(
  tarPath: string,
  identity: TemplateSourceIdentity,
  hash: string,
  size: number,
): void {
  const payload = {
    version: 1,
    provider: identity.provider,
    baseUrl: redactCredentials(identity.baseUrl),
    repo: identity.repo,
    ref: identity.ref,
    subdir: identity.subdir,
    source: redactCredentials(identity.source),
    sha256: hash,
    size,
  };
  const serialized = JSON.stringify(payload, null, 2);
  for (const target of sidecarCandidates(tarPath)) {
    const temp = `${target}.tmp-${process.pid}-${Math.random().toString(16).slice(2)}`;
    try {
      writeFileSync(temp, serialized, "utf8");
      renameSync(temp, target);
    } catch (error) {
      try {
        rmSync(temp, { force: true });
      } catch {
        /* ignore */
      }
      throw error;
    }
  }
}

export function promoteVerifiedCache(
  isolatedTarPath: string,
  identity: TemplateSourceIdentity,
  hash: string,
  size: number,
): void {
  verifyTarballIntegrity(isolatedTarPath);
  const actualHash = sha256File(isolatedTarPath);
  const actualSize = statSync(isolatedTarPath).size;
  if (actualHash !== hash || actualSize !== size) {
    throw new Error("Downloaded template failed integrity verification");
  }
  const targetPath = identity.cachePath;
  const targetMetaPath = `${targetPath}.meta.json`;
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const suffix = randomBytes(6).toString("hex");
  const tempPath = join(dir, `.tmp-${basename(targetPath)}-${suffix}`);
  const backupPath = `${targetPath}.bak-${suffix}`;
  const backupMetaPath = `${targetMetaPath}.bak-${suffix}`;
  let committed = false;
  let metadataWritten = false;
  try {
    copyFileSync(isolatedTarPath, tempPath);
    let hasBackup = false;
    if (existsSync(targetPath)) {
      renameSync(targetPath, backupPath);
      hasBackup = true;
      if (existsSync(targetMetaPath)) renameSync(targetMetaPath, backupMetaPath);
    }
    renameSync(tempPath, targetPath);
    committed = true;
    writeVerifiedCacheMetadata(targetPath, identity, hash, size);
    metadataWritten = true;
    if (hasBackup) {
      if (existsSync(backupPath)) rmSync(backupPath, { recursive: true, force: true });
      if (existsSync(backupMetaPath)) rmSync(backupMetaPath, { recursive: true, force: true });
    }
  } catch (error) {
    if (existsSync(tempPath)) rmSync(tempPath, { force: true });
    if (committed && existsSync(targetPath)) {
      rmSync(targetPath, { recursive: true, force: true });
    }
    if (metadataWritten && existsSync(targetMetaPath)) {
      rmSync(targetMetaPath, { force: true });
    }
    // Restore old package + dedicated metadata as a pair when possible.
    if (existsSync(backupPath) && !existsSync(targetPath)) {
      try {
        renameSync(backupPath, targetPath);
        if (existsSync(backupMetaPath) && !existsSync(targetMetaPath)) {
          renameSync(backupMetaPath, targetMetaPath);
        }
        committed = false;
      } catch {
        console.error(c("red", redactSecrets(`Failed to restore original directory. Backup retained at: ${backupPath}`)));
      }
    } else if (existsSync(backupPath) && existsSync(targetPath)) {
      // target already restored or partial; keep backup
      console.error(c("red", redactSecrets(`Failed to restore original directory. Backup retained at: ${backupPath}`)));
    }
    throw error;
  }
}

/** 供测试或调用方判断 giget 缓存 tarball 是否已通过来源校验。 */
export function isVerifiedOfflineCache(source: string): boolean {
  return inspectOfflineCache(source).status === "verified";
}