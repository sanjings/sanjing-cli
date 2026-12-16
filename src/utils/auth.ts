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

/**
 * 脱敏：先按已知 Token 值精确替换，再兜底处理 URL 里内嵌的账号密码
 * （`https://x-access-token:ghp_xxx@github.com/...` 这类最常见）。
 */
export function redactSecrets(text: string, secrets: Array<string | undefined> = []): string {
  let result = text;

  for (const secret of secrets) {
    if (!secret) continue;
    result = result.split(secret).join("***");
  }

  return result.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/@\s]+)@/gi, "$1***@");
}

function readEnv(env: NodeJS.ProcessEnv, key: AuthSource): string | undefined {
  const value = env[key];
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}
