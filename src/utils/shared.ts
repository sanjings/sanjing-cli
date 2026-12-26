import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join } from "node:path";
import { styleText } from "node:util";

let ownPkg: { version?: string; bin?: Record<string, string>; name?: string } = {};
try {
  ownPkg = createRequire(import.meta.url)("../../package.json") as typeof ownPkg;
} catch {
  /* fallback */
}
export const VERSION: string = ownPkg.version ?? "0.0.0";
export const CLI_BIN_NAME: string = (ownPkg.bin && Object.keys(ownPkg.bin)[0]) || "s-cli";
export const pkgForNotifier = { name: ownPkg.name ?? "sanjing-cli", version: VERSION };
type Color = "red" | "green" | "yellow" | "cyan" | "gray" | "magenta" | "bold";
export const c = (color: Color, text: string): string => styleText(color, text);
export const badge = (s: "pass" | "warn" | "fail"): string =>
  c(s === "pass" ? "green" : s === "warn" ? "yellow" : "red", s.toUpperCase());
const uni = process.platform !== "win32" || Boolean(process.env.WT_SESSION || process.env.TERM_PROGRAM);
export const SYM = { ok: uni ? "✔" : "√", err: uni ? "✖" : "×" } as const;
export const describeError = (e: unknown): string => (e instanceof Error ? e.message : String(e));
export const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
export const isLocalTemplatePath = (s: string): boolean =>
  s === "." || s === ".." || /^\.\.?[\\/]/.test(s) || isAbsolute(s) || /^[a-zA-Z]:[\\/]/.test(s);

export function readJsonObject(filePath: string): Record<string, unknown> | undefined {
  if (!existsSync(filePath)) return undefined;
  try {
    const p: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return isPlainObject(p) ? p : undefined;
  } catch {
    return undefined;
  }
}

export function writeFileAtomicSync(filePath: string, content: string): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true });
  let mode: number | undefined;
  try {
    const st = statSync(filePath);
    if (st.isFile()) mode = st.mode & 0o777;
  } catch {
    /* new file */
  }
  const tmp = join(dir, `.tmp-${String(process.pid)}-${randomBytes(6).toString("hex")}`);
  try {
    writeFileSync(tmp, content, mode !== undefined ? { encoding: "utf8", mode } : "utf8");
    if (mode !== undefined && process.platform !== "win32") chmodSync(tmp, mode);
    renameSync(tmp, filePath);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}
