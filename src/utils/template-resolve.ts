import { resolve } from "node:path";

import { isLocalTemplatePath } from "./shared.js";

export interface ResolvableTemplate {
  name: string;
  source: string;
  aliases?: string[];
  protocol?: string;
}
export type ResolvedTemplate =
  | { kind: "local"; absolutePath: string }
  | { kind: "remote"; source: string; protocol?: string };
const OWNER_REPO_RE = /^[\w.-]+\/[\w.-]+(?:#[^\s#?]+)?$/;
const REMOTE_DIRECT_RE = /^(?:[a-z][a-z0-9+.-]*:|(?!-)[^@\s/:]+@[^:\s/]+:.+$)/i;
export function resolveTemplateSpec(raw: string, cwd: string, catalog: ResolvableTemplate[]): ResolvedTemplate {
  const s = raw.trim();
  if (!s) throw new Error("Template value is empty");
  if (isLocalTemplatePath(s)) return { kind: "local", absolutePath: resolve(cwd, s) };
  const hit = catalog.find((x) => x.name === s || x.aliases?.includes(s));
  if (hit) {
    if (isLocalTemplatePath(hit.source)) return { kind: "local", absolutePath: resolve(cwd, hit.source) };
    return hit.protocol
      ? { kind: "remote", source: hit.source, protocol: hit.protocol }
      : { kind: "remote", source: hit.source };
  }
  if (REMOTE_DIRECT_RE.test(s)) return { kind: "remote", source: s };
  return { kind: "remote", source: OWNER_REPO_RE.test(s) ? `github:${s}` : `github:sanjings/${s}` };
}
