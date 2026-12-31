import { existsSync, readdirSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { resolve } from "node:path";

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
  | { status: "unmappable"; reason: string };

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

function candidateRepos(templateName: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < templateName.length; i++) {
    if (templateName[i] === "-") out.push(`${templateName.slice(0, i)}/${templateName.slice(i + 1)}`);
  }
  return out;
}

/** 仅检查本地文件，不访问网络；判断 source 与最终 ref 是否能可靠对应到 giget 离线缓存文件。 */
export function inspectOfflineCache(source: string): OfflineCacheInspection {
  const input = source.trim();
  const proto = SOURCE_PROTO_RE.exec(input);
  const provider = proto ? proto[1] : "github";
  if (!HOSTED_PROVIDERS.has(provider)) {
    return {
      status: "unmappable",
      reason: proto ? `unsupported provider "${provider}"` : "template source is not a hosted provider source",
    };
  }
  const rest = proto ? input.slice(proto[0].length) : input;
  const parsed = GIT_URI_RE.exec(rest);
  if (!parsed || parsed[0] !== rest || !parsed.groups) {
    return { status: "unmappable", reason: "the source cannot be parsed into owner/repo, subdir and ref" };
  }
  const repo = parsed.groups.repo;
  const ref = parsed.groups.ref ? parsed.groups.ref.slice(1) : "main";
  if (!isCanonicalRef(ref)) return { status: "unsafe-ref", ref };
  const templateName = sanitizeTemplateName(repo);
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
  if (candidates.length !== 1) {
    return { status: "ambiguous", provider, repo, ref, tarPath, cacheKey, candidates };
  }
  return { status: "verified", provider, repo, ref, tarPath };
}
