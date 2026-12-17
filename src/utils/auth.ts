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

/** URL 里常见的敏感查询参数名（统一归一化为小写并去掉 `-` / `_` 后匹配）。 */
const SENSITIVE_QUERY_PARAMS = new Set([
  "accesstoken",
  "token",
  "privatetoken",
  "refreshtoken",
  "idtoken",
  "apikey",
  "key",
  "secret",
  "clientsecret",
  "secretkey",
  "privatekey",
  "password",
  "passwd",
  "pwd",
  "passphrase",
  "auth",
  "authorization",
  "credential",
  "credentials",
  "signature",
  "sig",
  "sessiontoken",
  "bearertoken",
]);

/** 用户信息允许包含 `@`（如 `user:p@ss@host`），因此贪心匹配到 host 前的最后一个 `@`。 */
const URL_USERINFO_RE = /([a-z][a-z0-9+.-]*:\/\/)[^/?#\s]*@/gi;
/** 参数值以 `&` / `#` / 空白 / 双引号 / `<` / `>` 为界；`(`、`)`、`'` 等按值内容继续遮盖。 */
const QUERY_PARAM_RE = /([?&])([^=&#\s"'<>]+)=([^&#\s"<>]+)/g;

/**
 * 参数名按 URL 语义解码后再归一化匹配：`%5F` / `%2D` 等编码与 `+`（表单空格）
 * 都先还原；非法百分号编码不能抛异常，退回原始名字继续匹配。输出中的参数名保持原样。
 */
function normalizeQueryParamName(rawName: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawName.replace(/\+/g, " "));
  } catch {
    decoded = rawName.replace(/\+/g, " ");
  }
  return decoded.toLowerCase().replace(/[-_]/g, "");
}

/** 只遮盖敏感查询参数的值，其余查询参数原样保留。 */
function redactUrlQueryParams(text: string): string {
  return text.replace(QUERY_PARAM_RE, (match: string, prefix: string, rawName: string) =>
    SENSITIVE_QUERY_PARAMS.has(normalizeQueryParamName(rawName)) ? `${prefix}${rawName}=***` : match,
  );
}

/**
 * 统一脱敏：任何要打印到终端 / CI 日志 / 错误消息的文本都应经过这里。
 *
 * 顺序很重要：先做 URL 结构脱敏（userinfo、敏感查询参数），最后再做已知凭据值的精确替换。
 * 否则像 `QA_TOKEN=a` 这类极短环境值会先把参数名 `access_token` 改成 `***ccess_token`，
 * 导致后续查询参数规则失效而漏出明文。极短（长度 < 4）的已知值会跳过精确替换，
 * 避免把正文/参数名改坏；真实 Token 场景由 URL 结构脱敏与长 Token 精确替换覆盖。
 */
export function redactSecrets(
  text: string,
  secrets: Array<string | undefined> = [],
  env: NodeJS.ProcessEnv = process.env,
): string {
  let result = text.replace(URL_USERINFO_RE, "$1***@");
  result = redactUrlQueryParams(result);

  for (const secret of [...collectEnvSecrets(env), ...secrets]) {
    if (!secret || secret.length < 4) continue;
    result = result.split(secret).join("***");
  }

  return result;
}

function readEnv(env: NodeJS.ProcessEnv, key: AuthSource): string | undefined {
  const value = env[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}
