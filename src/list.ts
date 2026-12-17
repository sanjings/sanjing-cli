/**
 * `s-cli list` / `s-cli template list` 的终端输出。
 *
 * 数据来自 catalog（内置 + 远端清单 + 本地自定义，已按优先级去重），
 * 这里只负责排版：名字、来源、tags、描述。
 */
import chalk from "chalk";

import { redactSecrets } from "./utils/auth.js";
import type { CatalogTemplate, TemplateOrigin } from "./utils/catalog.js";

const ORIGIN_LABELS: Record<TemplateOrigin, string> = {
  local: "local",
  registry: "registry",
  builtin: "built-in",
};

/** 终端友好打印：绿色短名 + 灰色「来源: 源地址」+ 紫色 tags + 可选说明 */
export function printTemplateCatalog(templates: CatalogTemplate[], title = "Available templates"): void {
  console.log(chalk.cyan(`${title}:\n`));

  if (templates.length === 0) {
    console.log(chalk.gray("  No templates available."));
    console.log();
    return;
  }

  for (const item of templates) {
    const origin = chalk.gray(`(${ORIGIN_LABELS[item.origin]}: ${redactSecrets(item.source)})`);
    const tags = item.tags?.length ? chalk.magenta(` [${redactSecrets(item.tags.join(", "))}]`) : "";
    const description = item.description ? chalk.gray(` — ${redactSecrets(item.description)}`) : "";
    console.log(`  ${chalk.green(redactSecrets(item.name))}  ${origin}${tags}${description}`);
  }

  console.log();
}
