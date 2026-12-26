import { chmod, copyFile, mkdir, readdir, readFile, readlink, stat, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { redactSecrets } from "./auth.js";
import { isPlainObject } from "./shared.js";

export const SKIP_DIR_NAMES = new Set(["node_modules", ".git", "dist", "build", "coverage"]);
const TEXT_EXT = new Set(
  ".md .html .htm .vue .ts .tsx .js .mjs .cjs .json .css .scss .less .yaml .yml .txt .toml .svg .xml".split(" "),
);
const DOTFILES = new Set([".gitignore", ".npmrc", ".editorconfig", ".prettierignore", ".prettierrc"]);
const PLACEHOLDER_RE = /\{\{(projectName|author|year)\}\}/g;
export interface RenderVars {
  projectName: string;
  author: string;
  year: string;
}
export const isTextFile = (name: string): boolean => {
  const dot = name.lastIndexOf(".");
  return (dot > 0 && TEXT_EXT.has(name.slice(dot).toLowerCase())) || name.startsWith(".env") || DOTFILES.has(name);
};
export const renderText = (content: string, vars: RenderVars): string =>
  content.includes("{{") ? content.replace(PLACEHOLDER_RE, (_, k: keyof RenderVars) => vars[k]) : content;
export async function renderTemplatePlaceholders(rootDir: string, vars: RenderVars): Promise<void> {
  const walk = async (dir: string): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    await Promise.all(
      entries.map(async (e) => {
        if (SKIP_DIR_NAMES.has(e.name)) return;
        const full = join(dir, e.name);
        if (e.isDirectory()) return walk(full);
        if (!e.isFile() || !isTextFile(e.name)) return;
        const text = await readFile(full, "utf8").catch(() => undefined);
        const next = text === undefined ? undefined : renderText(text, vars);
        if (next !== undefined && next !== text) await writeFile(full, next, "utf8");
      }),
    );
  };
  await walk(rootDir);
}
export async function copyAndRenderDir(
  src: string,
  dest: string,
  opts?: { vars?: RenderVars; packageName?: string },
): Promise<void> {
  if (!(await stat(src)).isDirectory()) throw new Error(redactSecrets(`Local template is not a directory: ${src}`));
  const destAbs = resolve(dest);
  await mkdir(destAbs, { recursive: true });
  const walk = async (sDir: string, dDir: string, isRoot: boolean): Promise<void> => {
    const entries = await readdir(sDir, { withFileTypes: true });
    await Promise.all(
      entries.map(async (e) => {
        if (SKIP_DIR_NAMES.has(e.name)) return;
        const from = join(sDir, e.name);
        if (resolve(from) === destAbs) return;
        const to = join(dDir, e.name);
        if (e.isDirectory()) return (await mkdir(to, { recursive: true }), walk(from, to, false));
        if (e.isSymbolicLink()) return symlink(await readlink(from), to);
        if (!e.isFile()) return;
        if (!opts?.vars || !isTextFile(e.name)) return copyFile(from, to);
        const raw = await readFile(from, "utf8");
        let next = raw;
        if (isRoot && e.name === "package.json" && opts.packageName) {
          try {
            const p: unknown = JSON.parse(raw);
            if (isPlainObject(p)) next = `${JSON.stringify({ ...p, name: opts.packageName }, null, 2)}\n`;
          } catch {
            /* keep raw */
          }
        }
        next = renderText(next, opts.vars);
        if (next === raw) return copyFile(from, to);
        const mode = (await stat(from)).mode & 0o777;
        await writeFile(to, next, { encoding: "utf8", mode });
        if (process.platform !== "win32") await chmod(to, mode);
      }),
    );
  };
  await walk(resolve(src), destAbs, true);
}
