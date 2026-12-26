import { confirm, isCancel, select, text } from "@clack/prompts";

import { createRedactor } from "./utils/auth.js";
import type { CatalogTemplate } from "./utils/catalog.js";

function unwrap<T>(answer: T): Exclude<T, symbol> {
  if (isCancel(answer)) throw new Error("User cancelled");
  return answer as Exclude<T, symbol>;
}
export const projectNamePrompt = async (validate: (name: string) => string | undefined): Promise<string> =>
  unwrap(
    await text({ message: "Project name:", placeholder: "my-app", validate: (v) => validate((v ?? "").trim()) }),
  ).trim();
export const overwritePrompt = async (): Promise<boolean> =>
  unwrap(await confirm({ message: "Target directory already exists. Overwrite it?" }));
export async function templatePrompt(templates: CatalogTemplate[]): Promise<string> {
  const r = createRedactor([], process.env);
  const options = templates.map((t) => ({
    value: t.name,
    label: `${r(t.name)} (${t.origin === "builtin" ? "built-in" : t.origin})`,
    hint: t.description ? r(t.description) : undefined,
  }));
  return unwrap(await select({ message: "Choose a template:", options }));
}
