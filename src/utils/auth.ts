export type AuthSource = "GIGET_AUTH" | "GITHUB_TOKEN" | "GITLAB_TOKEN";
export interface TemplateAuth {
  token?: string;
  source?: AuthSource;
}
const SECRET_ENV_RE = /^(?:GIGET_AUTH|(?:[A-Z0-9_]*_)?(?:TOKEN|PASSWORD|PASSWD|SECRET|API_?KEY))$/i;
const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)[^/?#\s]*@/gi;
const SCP_USERINFO_RE = /(^|[\s"'(<[,])([^:\s/@"'<>]+:[^\s/"'<>]+)@([a-z0-9.-]+:[^\s"'<>]+)/gi;
const QUERY_PARAM_RE = /([?&])([^=&#\s"'<>]+)=([^&#\s"<>]+)/g;
const REGEX_META_RE = /[.*+?^${}()|[\]\\]/g;
const SENSITIVE = new Set(
  "accesstoken token privatetoken refreshtoken idtoken apikey key secret clientsecret secretkey privatekey password passwd pwd passphrase auth authorization credential credentials signature sig sessiontoken bearertoken".split(
    " ",
  ),
);
let cachedKey = "";
let cachedRe: RegExp | null = null;
export function resolveTemplateAuth(source: string, env: NodeJS.ProcessEnv = process.env): TemplateAuth {
  const order: AuthSource[] = /^gitlab:/i.test(source)
    ? ["GIGET_AUTH", "GITLAB_TOKEN", "GITHUB_TOKEN"]
    : ["GIGET_AUTH", "GITHUB_TOKEN", "GITLAB_TOKEN"];
  for (const key of order) {
    const token = env[key]?.trim();
    if (token) return { token, source: key };
  }
  return {};
}
export function collectEnvSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  for (const key in env) {
    const last = key.charCodeAt(key.length - 1) | 32;
    if ((last !== 104 && last !== 110 && last !== 100 && last !== 116 && last !== 121) || !SECRET_ENV_RE.test(key))
      continue;
    const v = env[key]?.trim();
    if (v) out.push(v);
  }
  return out;
}
function normalizeParam(raw: string): string {
  const s = raw.includes("+") ? raw.replace(/\+/g, " ") : raw;
  try {
    return (s.includes("%") ? decodeURIComponent(s) : s).toLowerCase().replace(/[-_]/g, "");
  } catch {
    return s.toLowerCase().replace(/[-_]/g, "");
  }
}
function compileMatcher(secrets: Array<string | undefined>): RegExp | null {
  const uniq = new Set<string>();
  for (const s of secrets) if (s && s.length >= 4) uniq.add(s);
  if (!uniq.size) return null;
  const sorted = [...uniq].sort((a, b) => b.length - a.length);
  const key = sorted.join("\0");
  if (key === cachedKey && cachedRe) return cachedRe;
  cachedKey = key;
  return (cachedRe = new RegExp(sorted.map((s) => s.replace(REGEX_META_RE, "\\$&")).join("|"), "g"));
}
function apply(text: string, matcher: RegExp | null): string {
  let out = text;
  if (out.includes("@")) {
    if (out.includes("://")) out = out.replace(URL_USERINFO_RE, "$1***@");
    if (out.includes(":")) out = out.replace(SCP_USERINFO_RE, "$1***@$3");
  }
  if (out.includes("=") && (out.includes("?") || out.includes("&"))) {
    out = out.replace(QUERY_PARAM_RE, (m: string, p: string, k: string) =>
      SENSITIVE.has(normalizeParam(k)) ? `${p}${k}=***` : m,
    );
  }
  return matcher ? out.replace(matcher, "***") : out;
}
export function createRedactor(
  secrets: Array<string | undefined> = [],
  env: NodeJS.ProcessEnv = process.env,
): (text: string) => string {
  const matcher = compileMatcher([...collectEnvSecrets(env), ...secrets]);
  return (text: string): string => apply(text, matcher);
}
export const redactSecrets = (
  text: string,
  secrets: Array<string | undefined> = [],
  env: NodeJS.ProcessEnv = process.env,
): string => apply(text, compileMatcher([...collectEnvSecrets(env), ...secrets]));
