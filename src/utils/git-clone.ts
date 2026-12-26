import { spawnSync } from "node:child_process";
import { rm } from "node:fs/promises";
import { join } from "node:path";

import { redactSecrets } from "./auth.js";
import { isLocalTemplatePath } from "./shared.js";

export interface GitCloneTarget {
  url: string;
  ref?: string;
}
const HOSTS: Record<string, string> = { github: "github.com", gitlab: "gitlab.com", bitbucket: "bitbucket.org" };
const GIT_URL_RE = /^(?:[a-z][a-z0-9+.-]*:\/\/|(?!-)[^@\s/:]+@[^:\s/]+:.+$)/i;
export function validateRef(ref: string): void {
  if (!ref || ref !== ref.trim()) throw new Error("--ref must not be empty or contain leading/trailing whitespace");
  if (/\s/.test(ref)) throw new Error("--ref must not contain whitespace");
  if ([...ref].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f)) {
    throw new Error("--ref must not contain control characters");
  }
  if (ref.includes("#") || ref.includes("?")) throw new Error("--ref must not contain '#' or '?'");
  if (ref.startsWith("-")) throw new Error("--ref must not start with '-'");
}
export function toGitCloneTarget(source: string): GitCloneTarget {
  const s = source.trim();
  if (!s) throw new Error("Template source is empty; cannot clone it with --git");
  const hash = s.indexOf("#");
  const base = hash === -1 ? s : s.slice(0, hash);
  const ref = hash === -1 ? undefined : s.slice(hash + 1).trim() || undefined;
  if (ref) validateRef(ref);
  const m = /^([a-z][a-z0-9-]*):(.+)$/i.exec(base);
  const host = m ? HOSTS[m[1].toLowerCase()] : undefined;
  if (m && host) {
    const url = `https://${host}/${m[2].replace(/^\/+/, "").replace(/\.git$/, "")}.git`;
    return ref ? { url, ref } : { url };
  }
  if ((!base.startsWith("-") && GIT_URL_RE.test(base)) || base.startsWith("file://") || isLocalTemplatePath(base)) {
    return ref ? { url: base, ref } : { url: base };
  }
  const msg = `--git needs a git URL or a github:/gitlab:/bitbucket: source, but got "${base}". Pass a full clone URL, or drop --git to download a tarball through giget.`;
  throw new Error(redactSecrets(msg));
}
export const buildCloneArgs = (t: GitCloneTarget, dest: string): string[] => [
  "clone",
  "--depth=1",
  ...(t.ref ? ["--branch", t.ref] : []),
  "--",
  t.url,
  dest,
];
export function cloneTemplateToDir(source: string, destDir: string): void {
  const t = toGitCloneTarget(source);
  const r = spawnSync("git", buildCloneArgs(t, destDir), { stdio: ["ignore", "pipe", "pipe"], encoding: "utf8" });
  if (r.error) {
    const msg = `git clone failed: ${r.error.message}. Make sure git is installed and your SSH key or Git credentials can access the repository.`;
    throw new Error(redactSecrets(msg));
  }
  if (r.status !== 0) {
    const d = (r.stderr || r.stdout || "").trim() || `exit code ${String(r.status)}`;
    const hint = `Check that this machine's SSH key or Git credential helper can access the repository (try "git clone ${t.url}" manually). For token-based access without SSH, drop --git and set GIGET_AUTH.`;
    throw new Error(redactSecrets(`git clone failed for ${t.url}: ${d}. ${hint}`));
  }
}
export const removeGitMetadata = async (dir: string): Promise<void> =>
  rm(join(dir, ".git"), { recursive: true, force: true });
