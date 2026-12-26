import { writeFileSync } from "node:fs";
import { join } from "node:path";

import { readJsonObject } from "./shared.js";

export function rewritePackageJsonName(projectRoot: string, name: string): boolean {
  const pkgPath = join(projectRoot, "package.json");
  const parsed = readJsonObject(pkgPath);
  if (!parsed) return false;
  parsed.name = name;
  writeFileSync(pkgPath, `${JSON.stringify(parsed, null, 2)}\n`, "utf8");
  return true;
}
