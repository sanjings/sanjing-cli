/**
 * 所有需要用户用键盘选行的交互，都集中在这里，方便以后替换成别的 TUI 或测单测时 mock。
 *
 * 统一使用 @clack/prompts（原来是 inquirer@8）：
 * - Ctrl+C / ESC 时 clack 返回 CANCEL_SYMBOL，这里统一转成 `User cancelled`，
 *   由入口安静退出（退出码 0，不向用户暴露底层栈）。
 * - select 的 value 是模板名，catalog 负责按名字找回 source。
 */
import { confirm, isCancel, select, text } from "@clack/prompts";

import { redactSecrets } from "./utils/auth.js";
import type { CatalogTemplate } from "./utils/catalog.js";

/**
 * 省略 `<project-name>` 时交互式输入（`s-cli init` 直接回车走这里）。
 *
 * 校验交给调用方传入（commander 解析层不该依赖 npm 包名规则），
 * 返回错误文案即可让 clack 原地提示，用户不用重跑命令。
 */
export async function projectNamePrompt(validate: (name: string) => string | undefined): Promise<string> {
  const answer = await text({
    message: "Project name:",
    placeholder: "my-app",
    validate: (value) => validate((value ?? "").trim()),
  });

  if (isCancel(answer)) {
    throw new Error("User cancelled");
  }
  return answer.trim();
}

/**
 * 目标目录已存在且用户 **没有** 传 `-f` 时弹出。
 *
 * 返回值：true = 继续往下走（随后会原子替换）；false = 用户选 No，上层应安静退出。
 */
export async function overwritePrompt(): Promise<boolean> {
  const answer = await confirm({
    message: "Target directory already exists. Overwrite it?",
  });

  if (isCancel(answer)) {
    throw new Error("User cancelled");
  }
  return answer;
}

/**
 * 列出当前可用模板（内置 + 远端清单 + 本地自定义），返回模板名。
 * 标签里带来源，避免同名模板覆盖后用户看不出实际用的是哪一个。
 */
export async function templatePrompt(templates: CatalogTemplate[]): Promise<string> {
  const answer = await select({
    message: "Choose a template:",
    options: templates.map((template) => ({
      value: template.name,
      label: `${redactSecrets(template.name)} (${redactSecrets(formatOrigin(template.origin))})`,
      hint: template.description ? redactSecrets(template.description) : undefined,
    })),
  });

  if (isCancel(answer)) {
    throw new Error("User cancelled");
  }
  return answer;
}

function formatOrigin(origin: CatalogTemplate["origin"]): string {
  return origin === "builtin" ? "built-in" : origin;
}
