/**
 * 包管理器与「下一步命令」推导。
 *
 * 用途有两处：生成完成后的提示文案，以及 `--install` 时真正执行安装。
 * 优先级：模板 `package.json` 的 `packageManager` 字段 > 当前进程的
 * `npm_config_user_agent`（谁调用我们） > npm 兜底。
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

export type PackageManagerName = "pnpm" | "yarn" | "npm";

/** 模板里常见的启动脚本，按优先级取第一个存在的。 */
const START_SCRIPT_CANDIDATES = ["dev", "serve", "start"] as const;

export interface ProjectStartHint {
  packageManager: PackageManagerName;
  /** 命中的脚本名；模板里一个都没有时为 undefined（此时不打印启动命令）。 */
  script?: string;
}

/**
 * 读 `npm_config_user_agent`：npm / yarn / pnpm 在调用子进程时都会注入。
 *
 * 为什么默认回落到 npm：纯 node dist/index.js、或未设置 UA 时，至少给出一套通用命令，
 * 而不是瞎猜 pnpm。
 */
export function detectPackageManager(env: NodeJS.ProcessEnv = process.env): PackageManagerName {
  const ua = env.npm_config_user_agent ?? "";
  if (ua.startsWith("pnpm")) return "pnpm";
  if (ua.startsWith("yarn")) return "yarn";
  return "npm";
}

/**
 * 解析 `package.json` 的 `packageManager` 字段（`pnpm@9.15.0` 这种带版本的形式）。
 * 字段缺失或不是已知的三种包管理器时返回 undefined，让调用方继续回退。
 */
export function parsePackageManagerField(value?: string): PackageManagerName | undefined {
  if (!value) return undefined;
  const name = value.split("@")[0]?.trim().toLowerCase();
  if (name === "pnpm" || name === "yarn" || name === "npm") return name;
  return undefined;
}

/** 与 Yarn v1 习惯一致：`yarn` 不带 install 子命令也能装依赖 */
export function formatInstallCommand(pm: PackageManagerName): string {
  if (pm === "pnpm") return "pnpm install";
  if (pm === "yarn") return "yarn";
  return "npm install";
}

/** 执行安装时的参数；与 formatInstallCommand 保持一致。 */
export function installArgs(pm: PackageManagerName): string[] {
  return pm === "yarn" ? [] : ["install"];
}

/** 运行某个脚本的命令。用 `run` 形式，避免脚本名和包管理器的内置命令撞名。 */
export function formatScriptCommand(pm: PackageManagerName, script: string): string {
  if (pm === "yarn") return `yarn ${script}`;
  return `${pm} run ${script}`;
}

/**
 * 假定模板使用 `dev` 脚本；保留给只需要「默认启动命令」的调用方。
 * 新代码请用 resolveProjectStartHint，它能读到模板真实的脚本名。
 */
export function formatDevCommand(pm: PackageManagerName): string {
  return formatScriptCommand(pm, "dev");
}

/** 从 scripts 里挑启动脚本：dev > serve > start。 */
export function pickStartScript(scripts?: Record<string, unknown>): string | undefined {
  if (!scripts) return undefined;
  return START_SCRIPT_CANDIDATES.find((name) => typeof scripts[name] === "string");
}

/**
 * 读生成目录里的 package.json，得到真实的包管理器与启动脚本。
 * 文件缺失或损坏时按「当前进程环境 + 无脚本」处理，不阻断成功流程。
 */
export function resolveProjectStartHint(projectRoot: string, env: NodeJS.ProcessEnv = process.env): ProjectStartHint {
  const pkg = readPackageJson(projectRoot);
  const packageManager = parsePackageManagerField(pkg?.packageManager) ?? detectPackageManager(env);
  const script = pickStartScript(pkg?.scripts);
  return script ? { packageManager, script } : { packageManager };
}

interface PackageJsonShape {
  packageManager?: string;
  scripts?: Record<string, unknown>;
}

function readPackageJson(projectRoot: string): PackageJsonShape | undefined {
  const pkgPath = join(projectRoot, "package.json");
  if (!existsSync(pkgPath)) return undefined;

  try {
    const parsed: unknown = JSON.parse(readFileSync(pkgPath, "utf8"));
    return isPackageJson(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isPackageJson(value: unknown): value is PackageJsonShape {
  return typeof value === "object" && value !== null;
}
