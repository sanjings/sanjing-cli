/**
 * `--git` / `protocol: "git"` 通道：用 `git clone --depth=1` 拉模板。
 *
 * 为什么不复用 giget：giget 走平台 API 下压缩包，私有仓库要么给 Token，要么完全拉不动；
 * 走 git 则直接复用本机已有的 SSH Key / credential helper，内网 Git 也能用。
 *
 * 约定：克隆到调用方给的临时目录，克隆成功后由调用方删掉 `.git`，再走 Day 1 的
 * 安全原子替换与 `git init`，这样新项目不会继承模板仓库的历史。
 */
import { spawnSync } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { redactSecrets } from "./auth.js";

export interface GitCloneTarget {
  /** 交给 `git clone` 的地址（https / ssh / 本地路径均可）。 */
  url: string;
  /** `github:owner/repo#v2` 里的 ref，会转成 `--branch v2`。 */
  ref?: string;
}

/** giget 的 provider 前缀 → git 托管域名；只覆盖最常见的三个公开平台。 */
const PROVIDER_HOSTS: Record<string, string> = {
  github: "github.com",
  gitlab: "gitlab.com",
  bitbucket: "bitbucket.org",
};

/**
 * 把模板源转成 git 可用的克隆地址。
 *
 * 支持三类输入：
 * - `github:owner/repo[#ref]`（以及 gitlab / bitbucket）→ `https://<host>/owner/repo.git`；
 * - 现成的 git 地址：`https://`、`ssh://`、`git://`、`git@host:path`；
 * - 本地路径或 `file://`（手工验证与测试用）。
 *
 * 其它形式（例如裸模板名）无法可靠推断仓库地址，直接报错而不是猜。
 */
export function toGitCloneTarget(source: string): GitCloneTarget {
  const trimmed = source.trim();
  if (!trimmed) {
    throw new Error("Template source is empty; cannot clone it with --git");
  }

  const { base, ref } = splitRef(trimmed);

  const providerMatch = /^([a-z][a-z0-9-]*):(.+)$/i.exec(base);
  if (providerMatch) {
    const [, provider, rest] = providerMatch;
    const host = PROVIDER_HOSTS[provider.toLowerCase()];
    if (host) {
      const repoPath = rest.replace(/^\/+/, "").replace(/\.git$/, "");
      return withRef({ url: `https://${host}/${repoPath}.git` }, ref);
    }
  }

  if (isGitUrl(base) || isLocalPath(base)) {
    return withRef({ url: base }, ref);
  }

  throw new Error(
    redactSecrets(
      `--git needs a git URL or a github:/gitlab:/bitbucket: source, but got "${base}". ` +
        "Pass a full clone URL, or drop --git to download a tarball through giget.",
    ),
  );
}

/** 克隆参数单独导出，方便单测核对 `--depth=1` / `--branch` 是否按预期拼装。 */
export function buildCloneArgs(target: GitCloneTarget, destDir: string): string[] {
  return ["clone", "--depth=1", ...(target.ref ? ["--branch", target.ref] : []), target.url, destDir];
}

/**
 * 克隆到 `destDir`（必须是不存在或空的目录）。
 * 失败时把 git 的 stderr 脱敏后抛给上层，并附上可执行的排障方向。
 */
export function cloneTemplateToDir(source: string, destDir: string): void {
  const target = toGitCloneTarget(source);
  const result = spawnSync("git", buildCloneArgs(target, destDir), {
    stdio: ["ignore", "pipe", "pipe"],
    encoding: "utf8",
  });

  if (result.error) {
    throw new Error(
      redactSecrets(
        `git clone failed: ${result.error.message}. ` +
          "Make sure git is installed and your SSH key or Git credentials can access the repository.",
      ),
    );
  }

  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || "").trim();
    throw new Error(
      redactSecrets(
        `git clone failed for ${target.url}: ${detail || `exit code ${String(result.status)}`}. ` +
          "Check that this machine's SSH key or Git credential helper can access the repository " +
          `(try "git clone ${target.url}" manually). For token-based access without SSH, drop --git and set GIGET_AUTH.`,
      ),
    );
  }
}

/** 克隆完成后删除 `.git`，避免新项目继承模板仓库的历史与远端配置。 */
export async function removeGitMetadata(dir: string): Promise<void> {
  await rm(join(dir, ".git"), { recursive: true, force: true });
}

function splitRef(source: string): { base: string; ref?: string } {
  const hashIndex = source.indexOf("#");
  if (hashIndex === -1) return { base: source };
  const base = source.slice(0, hashIndex);
  const ref = source.slice(hashIndex + 1).trim();
  return ref ? { base, ref } : { base };
}

function withRef(target: GitCloneTarget, ref?: string): GitCloneTarget {
  return ref ? { ...target, ref } : target;
}

/** `https://`、`ssh://`、`git://` 等带 scheme 的地址。 */
function isGitUrl(source: string): boolean {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(source)) return true;
  /** scp 形式：`git@github.com:owner/repo.git` */
  return /^[^@\s]+@[^:\s]+:.+$/.test(source);
}

/** 本地路径与 `file://`：主要给单测和离线模板用。 */
function isLocalPath(source: string): boolean {
  if (source.startsWith("file://")) return true;
  if (source.startsWith("./") || source.startsWith("../")) return true;
  if (source.startsWith("/")) return true;
  return /^[a-zA-Z]:[\\/]/.test(source);
}
