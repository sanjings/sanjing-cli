/**
 * 把用户输入的 `-t` 字符串变成两类结果之一：
 * - local：本机目录，走 fs.cp；
 * - remote：giget 认识的「模板源」字符串（如 `github:user/repo`）。
 *
 * 解析顺序（越靠前越优先）：
 * 1. 本地路径（`./x`、绝对路径、Windows 盘符）；
 * 2. 模板目录命中（本地自定义 > 远端清单 > 内置，由 catalog 排好序传入）；
 * 3. 显式 provider 前缀（`gitlab:`、`bitbucket:` …）原样交给 giget；
 * 4. `owner/repo[#ref]` → `github:owner/repo[#ref]`；
 * 5. 其它裸名字 → `github:sanjings/<name>`（兼容老用法）。
 *
 * 典型输入 → 结果对照（便于排查「为什么拉错仓库」）：
 * - `vue3-element-admin`：命中内置表 → `github:sanjings/vue3-element-admin`
 * - `foo/bar`：视为 GitHub 简写 → `github:foo/bar`
 * - `gitlab:org/repo`：含冒号前缀 → 原样交给 giget
 * - `./my-tpl` / `D:\tpl`：本地路径 → { kind: 'local', absolutePath }
 */
import { isAbsolute, resolve } from "node:path";

/** catalog 条目里解析真正用得上的部分（结构兼容，避免 util 反向依赖 catalog 模块）。 */
export interface ResolvableTemplate {
  name: string;
  /** 完整模板源：giget 源或本地路径。 */
  source: string;
  /** 额外可命中的名字，例如内置模板的仓库目录名。 */
  aliases?: string[];
  /** 清单里标注的拉取通道（如 `git`）；命中时 create 会改走 git clone。 */
  protocol?: string;
}

export type ResolvedTemplate =
  | { kind: "local"; absolutePath: string }
  | { kind: "remote"; source: string; protocol?: string };

/** 匹配 `owner/repo` 或带 ref 的 `owner/repo#tag`；不加协议前缀 */
const OWNER_REPO = /^[\w.-]+\/[\w.-]+(?:#[\w.-]+)?$/;

/**
 * @param raw - 来自 `-t` 或交互选择返回的名字
 * @param cwd - 解析相对路径时的基准目录（一般为 process.cwd()）
 * @param catalog - 当前可用模板（catalog 已按本地 > 远端 > 内置排好序），便于测试注入假数据
 */
export function resolveTemplateSpec(raw: string, cwd: string, catalog: ResolvableTemplate[]): ResolvedTemplate {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new Error("Template value is empty");
  }

  if (isLocalTemplatePath(trimmed)) {
    return { kind: "local", absolutePath: resolve(cwd, trimmed) };
  }

  const matched = catalog.find((item) => item.name === trimmed || item.aliases?.includes(trimmed));
  if (matched) {
    /** 自定义模板的 source 可能本身就是本地路径，仍然按本地模板处理。 */
    return resolveSource(matched.source, cwd, matched.protocol);
  }

  if (/^[a-z]+:/i.test(trimmed)) {
    return { kind: "remote", source: trimmed };
  }

  if (OWNER_REPO.test(trimmed)) {
    return { kind: "remote", source: `github:${trimmed}` };
  }

  /** 既不是内置也不是 owner/repo：当作 sanjings 组织下的仓库名（兼容老用法） */
  return { kind: "remote", source: `github:sanjings/${trimmed}` };
}

/** 模板 source 既可能是 giget 源，也可能是本地目录，按同一条本地判定规则分流。 */
function resolveSource(source: string, cwd: string, protocol?: string): ResolvedTemplate {
  if (isLocalTemplatePath(source)) {
    return { kind: "local", absolutePath: resolve(cwd, source) };
  }
  return protocol ? { kind: "remote", source, protocol } : { kind: "remote", source };
}

/**
 * 本地判定要和「两段式远程 id」区分开：
 * - `./foo`、`../foo`、绝对路径、Windows 盘符路径 → 本地
 * - 单独的 `foo/bar` **不算**本地（那是 owner/repo）
 */
function isLocalTemplatePath(input: string): boolean {
  if (input.startsWith(".")) return true;
  if (isAbsolute(input)) return true;
  if (/^[a-zA-Z]:[\\/]/.test(input)) return true;
  return false;
}
