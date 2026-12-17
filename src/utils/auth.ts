/**
 * 模板拉取的凭据处理。
 *
 * 两个职责：
 * 1. 从环境变量里挑一个 Token 交给 giget（私有仓库用）；
 * 2. 把可能混进报错/日志的 Token、URL 内嵌账号密码替换成 `***`。
 *
 * 为什么单独成文件：Token 只在这一处读取，脱敏函数也只在这一处实现，
 * 避免「某个分支自己拼错误信息」时把明文带出去。
 */
export type AuthSource = "GIGET_AUTH" | "GITHUB_TOKEN" | "GITLAB_TOKEN";

export interface TemplateAuth {
  token?: string;
  /** Token 来自哪个环境变量；排障时可以说明来源，但不能输出值。 */
  source?: AuthSource;
}

/**
 * Token 解析优先级：`GIGET_AUTH` 显式指定最高；其次按模板来源选对应平台的 Token
 * （`gitlab:` → `GITLAB_TOKEN`，其余 → `GITHUB_TOKEN`）；最后才用另一个平台的 Token 兜底，
 * 这样用户只配了一个 Token 也能拉到自己仓库。
 */
export function resolveTemplateAuth(source: string, env: NodeJS.ProcessEnv = process.env): TemplateAuth {
  const gigetAuth = readEnv(env, "GIGET_AUTH");
  if (gigetAuth) return { token: gigetAuth, source: "GIGET_AUTH" };

  const isGitLab = /^gitlab:/i.test(source);
  const preferred: AuthSource = isGitLab ? "GITLAB_TOKEN" : "GITHUB_TOKEN";
  const fallback: AuthSource = isGitLab ? "GITHUB_TOKEN" : "GITLAB_TOKEN";

  const preferredToken = readEnv(env, preferred);
  if (preferredToken) return { token: preferredToken, source: preferred };

  const fallbackToken = readEnv(env, fallback);
  if (fallbackToken) return { token: fallbackToken, source: fallback };

  return {};
}

/** 环境变量里可能携带 Token 的常见名字；`GIGET_AUTH` 是显式覆盖项，其余按后缀识别同类变量。 */
const SECRET_ENV_NAME = /^(?:GIGET_AUTH|(?:[A-Z0-9]+_)*(?:TOKEN|PASSWORD|PASSWD|SECRET|API_KEY))$/i;

/** 收集当前环境中已知的 Token/凭据值，供统一脱敏复用（doctor 等自定义 env 也可显式传入）。 */
export function collectEnvSecrets(env: NodeJS.ProcessEnv = process.env): string[] {
  const secrets: string[] = [];
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== "string" || !SECRET_ENV_NAME.test(key)) continue;
    const trimmed = value.trim();
    if (trimmed) secrets.push(trimmed);
  }
  return secrets;
}

/** URL 里常见的敏感查询参数名（含 access_token、private_token、key、secret、password 等）。 */
const SENSITIVE_QUERY_PARAMS = [
  "access_token",
  "token",
  "private_token",
  "refresh_token",
  "id_token",
  "key",
  "api_key",
  "apikey",
  "secret",
  "client_secret",
  "password",
  "passwd",
  "pwd",
  "auth",
  "authorization",
  "credential",
  "credentials",
  "signature",
  "sig",
];

const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)[^/@\s]+@/gi;
const SENSITIVE_QUERY_RE = new RegExp(`([?&](?:${SENSITIVE_QUERY_PARAMS.join("|")})=)[^&#\\s"'<>)]+`, "gi");

/**
 * 统一脱敏：任何要打印到终端 / CI 日志 / 错误消息的文本都应经过这里。
 *
 * 依次处理三类敏感信息：
 * 1. 当前环境变量中的已知 Token/凭据值（以及调用方显式传入的 secrets）；
 * 2. URL 内嵌用户信息（`https://user:pass@host` → `https://***@host`）；
 * 3. 敏感查询参数值（`?access_token=xxx` → `?access_token=***`）。
 */
export function redactSecrets(
  text: string,
  secrets: Array<string | undefined> = [],
  env: NodeJS.ProcessEnv = process.env,
): string {
  let result = text;

  for (const secret of [...collectEnvSecrets(env), ...secrets]) {
    if (!secret) continue;
    result = result.split(secret).join("***");
  }

  return result.replace(URL_USERINFO_RE, "$1***@").replace(SENSITIVE_QUERY_RE, "$1***");
}

function readEnv(env: NodeJS.ProcessEnv, key: AuthSource): string | undefined {
  const value = env[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}
