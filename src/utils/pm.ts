import { join } from "node:path";

import { isPlainObject, readJsonObject } from "./shared.js";

export type PackageManagerName = "pnpm" | "yarn" | "npm";
export interface ProjectStartHint {
  packageManager: PackageManagerName;
  script?: string;
}
const START_SCRIPTS = ["dev", "serve", "start"] as const;
export const detectPackageManager = (env: NodeJS.ProcessEnv = process.env): PackageManagerName => {
  const ua = env.npm_config_user_agent ?? "";
  return ua.startsWith("pnpm") ? "pnpm" : ua.startsWith("yarn") ? "yarn" : "npm";
};
export const parsePackageManagerField = (value?: unknown): PackageManagerName | undefined => {
  if (typeof value !== "string" || !value) return undefined;
  const n = value.split("@")[0]?.trim().toLowerCase();
  return n === "pnpm" || n === "yarn" || n === "npm" ? n : undefined;
};
export const formatInstallCommand = (pm: PackageManagerName): string => (pm === "yarn" ? "yarn" : `${pm} install`);
export const installArgs = (pm: PackageManagerName): string[] => (pm === "yarn" ? [] : ["install"]);
export const formatScriptCommand = (pm: PackageManagerName, script: string): string =>
  pm === "yarn" ? `yarn ${script}` : `${pm} run ${script}`;
export const formatDevCommand = (pm: PackageManagerName): string => formatScriptCommand(pm, "dev");
export const pickStartScript = (scripts?: unknown): string | undefined =>
  isPlainObject(scripts) ? START_SCRIPTS.find((n) => typeof scripts[n] === "string") : undefined;
export function resolveProjectStartHint(projectRoot: string, env: NodeJS.ProcessEnv = process.env): ProjectStartHint {
  const pkg = readJsonObject(join(projectRoot, "package.json"));
  const packageManager = parsePackageManagerField(pkg?.packageManager) ?? detectPackageManager(env);
  const script = pickStartScript(pkg?.scripts);
  return script ? { packageManager, script } : { packageManager };
}
