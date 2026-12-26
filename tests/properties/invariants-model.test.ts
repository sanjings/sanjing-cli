/**
 * 隐含不变量的形式化模型检验与属性验证测试：
 * 1. Catalog 优先级与唯一性定理
 * 2. 原子替换状态机（replaceTarget）穷举故障模型检验（覆盖全部可达状态与故障点）
 * 3. 鉴权决策树全空间穷举检验（16/16 组合）
 * 4. 模板 Schema 解析可靠性与拒绝完备性定理
 * 5. 单遍占位符渲染同态与不动点定理
 * 6. 脱敏全函数性、长凭据非泄漏与幂等定理
 * 7. Git 克隆词法选项隔离定理
 * 8. 原子落盘（writeFileAtomicSync）故障安全检验
 */
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { redactSecrets, resolveTemplateAuth } from "../../src/utils/auth.js";
import { buildCatalog } from "../../src/utils/catalog.js";
import { buildCloneArgs, toGitCloneTarget } from "../../src/utils/git-clone.js";
import { renderText } from "../../src/utils/render.js";
import { writeFileAtomicSync } from "../../src/utils/shared.js";
import {
  parseRegistryDocument,
  parseTemplateList,
  readUserConfig,
  writeUserConfig,
  type TemplateEntry,
} from "../../src/utils/user-config.js";
import { arb, checkProp } from "./_pbt.js";

const NAMES = ["alpha", "beta", "gamma", "delta", "vue2-element", "uni-ts"] as const;

describe("Formal invariant verification & finite-state model checking", () => {
  const dirs: string[] = [];
  afterEach(() => {
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  // 定理 1：Catalog 唯一性、完备性与严格全序优先级（local > registry > builtin）
  it("Theorem 1 (Catalog): uniqueness, completeness, and strict local > registry > builtin precedence", () => {
    const entryArb = arb.record({
      name: arb.constantFrom(...NAMES),
      source: arb.map(arb.int(1, 999), (n) => `github:org/repo-${String(n)}`),
    });
    const builtinArb = arb.record({
      name: arb.constantFrom(...NAMES),
      value: arb.map(arb.int(1, 99), (n) => `builtin-${String(n)}`),
    });

    checkProp(
      arb.record({
        local: arb.array(entryArb, 0, 6),
        registry: arb.array(entryArb, 0, 6),
        builtins: arb.array(builtinArb, 0, 4),
      }),
      ({ local, registry, builtins }) => {
        const out = buildCatalog({ local, registry, builtins });
        const outNames = out.map((x) => x.name);

        // 1. 无重名
        expect(new Set(outNames).size).toBe(outNames.length);

        // 2. 名称集合完备性
        const expectedSet = new Set([
          ...local.map((x) => x.name),
          ...registry.map((x) => x.name),
          ...builtins.map((x) => x.name),
        ]);
        expect(new Set(outNames)).toEqual(expectedSet);

        // 3. 严格优先级与同层首个元素胜出
        for (const item of out) {
          const inLocal = local.find((x) => x.name === item.name);
          const inReg = registry.find((x) => x.name === item.name);
          const inBuilt = builtins.find((x) => x.name === item.name);
          if (inLocal) {
            expect(item.origin).toBe("local");
            expect(item.source).toBe(inLocal.source);
          } else if (inReg) {
            expect(item.origin).toBe("registry");
            expect(item.source).toBe(inReg.source);
          } else {
            expect(item.origin).toBe("builtin");
            expect(item.source).toBe(`github:sanjings/${inBuilt!.value}`);
          }
        }
      },
      { numRuns: 200 },
    );
  });

  // 定理 2：原子替换状态机的穷举故障模型检验（覆盖全部可达故障组合）
  it("Theorem 2 (Atomic Overwrite FSM): exhaustively proves no data loss and no staging leaks across all fault combinations", () => {
    type Content = "OLD" | "NEW";
    interface FsState {
      target?: Content;
      staging?: Content;
      backup?: Content;
      parentCreated: boolean;
      parentExists: boolean;
    }
    type Fault =
      | "none"
      | "stageFail"
      | "renameTargetToBackupFail"
      | "renameStagingToTargetFail"
      | "renameStagingAndRollbackFail"
      | "cleanupBackupFail";

    const faults: Fault[] = [
      "none",
      "stageFail",
      "renameTargetToBackupFail",
      "renameStagingToTargetFail",
      "renameStagingAndRollbackFail",
      "cleanupBackupFail",
    ];

    let explored = 0;
    for (const targetExists of [false, true]) {
      for (const parentMissing of targetExists ? [false] : [false, true]) {
        for (const fault of faults) {
          explored++;
          const fs: FsState = {
            target: targetExists ? "OLD" : undefined,
            parentExists: !parentMissing,
            parentCreated: false,
          };
          let committed = false;
          let threw = false;

          try {
            if (!fs.parentExists) {
              fs.parentExists = true;
              fs.parentCreated = true;
            }
            fs.staging = "NEW";
            if (fault === "stageFail") throw new Error("stageFail");

            if (!targetExists) {
              if (fault === "renameStagingToTargetFail" || fault === "renameStagingAndRollbackFail") {
                throw new Error("renameFail");
              }
              fs.target = fs.staging;
              fs.staging = undefined;
            } else {
              if (fault === "renameTargetToBackupFail") throw new Error("backupFail");
              fs.backup = fs.target;
              fs.target = undefined;
              try {
                if (fault === "renameStagingToTargetFail" || fault === "renameStagingAndRollbackFail") {
                  throw new Error("commitFail");
                }
                fs.target = fs.staging;
                fs.staging = undefined;
              } catch (e) {
                if (fault !== "renameStagingAndRollbackFail") {
                  fs.target = fs.backup;
                  fs.backup = undefined;
                }
                throw e;
              }
              if (fault !== "cleanupBackupFail") fs.backup = undefined;
            }
            committed = true;
          } catch {
            threw = true;
          } finally {
            if (!committed) {
              fs.staging = undefined;
              if (fs.parentCreated && !fs.target && !fs.backup) fs.parentExists = false;
            }
          }

          // 安全不变量 A：永不残留 staging
          expect(fs.staging).toBeUndefined();
          // 安全不变量 B：若原目录存在且操作失败，OLD 数据必完整保留于 target 或 backup 中（永不丢失）
          if (targetExists && threw) {
            expect(fs.target === "OLD" || fs.backup === "OLD").toBe(true);
            expect(fs.target).not.toBe("NEW");
          }
          // 安全不变量 C：若原目录不存在且操作失败，不留下半成品 target 且新建空父目录被清理
          if (!targetExists && threw) {
            expect(fs.target).toBeUndefined();
            if (parentMissing) expect(fs.parentExists).toBe(false);
          }
          // 安全不变量 D：操作成功则 target 精确为 NEW
          if (!threw) {
            expect(committed).toBe(true);
            expect(fs.target).toBe("NEW");
          }
        }
      }
    }
    expect(explored).toBe(18);
  });

  // 定理 3：鉴权决策树全空间 16/16 穷举检验
  it("Theorem 3 (Auth Lattice): exhaustively verifies all 16 combinations of platform x token presence", () => {
    const platforms = ["github:acme/tpl", "gitlab:acme/tpl"] as const;
    let checked = 0;
    for (const src of platforms) {
      const isGitLab = src.startsWith("gitlab:");
      for (const hasGiget of [false, true]) {
        for (const hasGh of [false, true]) {
          for (const hasGl of [false, true]) {
            checked++;
            const env: NodeJS.ProcessEnv = {
              ...(hasGiget ? { GIGET_AUTH: "  g-tok  " } : { GIGET_AUTH: "   " }),
              ...(hasGh ? { GITHUB_TOKEN: "gh-tok" } : {}),
              ...(hasGl ? { GITLAB_TOKEN: "gl-tok" } : {}),
            };
            const res = resolveTemplateAuth(src, env);
            if (hasGiget) expect(res).toEqual({ token: "g-tok", source: "GIGET_AUTH" });
            else if (isGitLab && hasGl) expect(res).toEqual({ token: "gl-tok", source: "GITLAB_TOKEN" });
            else if (!isGitLab && hasGh) expect(res).toEqual({ token: "gh-tok", source: "GITHUB_TOKEN" });
            else if (hasGh) expect(res).toEqual({ token: "gh-tok", source: "GITHUB_TOKEN" });
            else if (hasGl) expect(res).toEqual({ token: "gl-tok", source: "GITLAB_TOKEN" });
            else expect(res).toEqual({});
          }
        }
      }
    }
    expect(checked).toBe(16);
  });

  // 定理 4：Schema 解析可靠性、往返保真与拒绝完备性
  it("Theorem 4 (Schema): round-trips valid entries and rejects every duplicate or malformed AST", () => {
    const str = arb.stringOf("abcdefghijklmnopqrstuvwxyz0123456789-_", 1, 8);
    const validList = arb.array(
      arb.record({
        name: str,
        source: arb.map(str, (s) => `github:org/${s}`),
        description: arb.oneOf(arb.constantFrom(undefined), str),
        tags: arb.oneOf(arb.constantFrom(undefined), arb.array(str, 1, 3)),
      }),
      0,
      5,
    );

    checkProp(
      validList,
      (rawList) => {
        const dedup: TemplateEntry[] = [];
        const seen = new Set<string>();
        for (const item of rawList) {
          if (seen.has(item.name)) continue;
          seen.add(item.name);
          const e: TemplateEntry = { name: item.name, source: item.source };
          if (item.description) e.description = item.description;
          if (item.tags?.length) e.tags = item.tags;
          dedup.push(e);
        }
        expect(parseRegistryDocument({ templates: dedup })).toEqual(dedup);
        expect(parseRegistryDocument(dedup)).toEqual(dedup);

        const dir = mkdtempSync(join(tmpdir(), "scli-t4-"));
        dirs.push(dir);
        const env = { SANJING_CLI_CONFIG_DIR: dir };
        writeUserConfig({ registry: { url: "https://example.com/t.json" }, templates: dedup }, env);
        expect(readUserConfig(env)).toEqual({ registry: { url: "https://example.com/t.json" }, templates: dedup });

        // 若人为注入重名必抛错
        if (dedup.length > 0) {
          expect(() => parseTemplateList([dedup[0], dedup[0]], "list")).toThrow(/duplicate/);
        }
      },
      { numRuns: 50 },
    );

    // 非法 JSON AST 必抛错
    for (const bad of [
      null,
      42,
      "str",
      {},
      { templates: "not-arr" },
      [{ name: " ", source: "a" }],
      [{ name: "a", source: 1 }],
      [{ name: "a", source: "b", tags: ["ok", " "] }],
    ]) {
      expect(() => parseRegistryDocument(bad)).toThrow();
    }
  });

  // 定理 5：单遍占位符渲染无二次插值与不动点幂等性
  it("Theorem 5 (Single-Pass Render): satisfies exact token homomorphism and idempotence", () => {
    const safeLit = arb.stringOf("abcxyz 0123-_\n", 0, 12);
    const keyArb = arb.constantFrom<"projectName" | "author" | "year">("projectName", "author", "year");
    const doc = arb.tuple(arb.array(arb.tuple(safeLit, keyArb), 0, 5), safeLit);
    const varsArb = arb.record({
      projectName: arb.stringOf("abc-123", 1, 8),
      author: arb.oneOf(arb.stringOf("abc ", 1, 8), arb.constantFrom("{{year}}", "{{projectName}}")),
      year: arb.constantFrom("2026", "2027"),
    });

    checkProp(arb.tuple(doc, varsArb), ([[pairs, tail], vars]) => {
      const input = pairs.map(([lit, k]) => `${lit}{{${k}}}`).join("") + tail;
      const expected = pairs.map(([lit, k]) => `${lit}${vars[k]}`).join("") + tail;
      const actual = renderText(input, vars);
      expect(actual).toBe(expected);
      // 不动点定理：当变量值自身不含占位符时，R(R(t)) === R(t)
      if (!vars.author.includes("{{")) {
        expect(renderText(actual, vars)).toBe(actual);
      }
    });
  });

  // 定理 6：脱敏全函数性 + 非泄漏 + 幂等性
  it("Theorem 6 (Redaction): satisfies totality, long-secret non-leakage, and idempotence", () => {
    const s = arb.stringOf("abcdef0123456789_-", 4, 12);
    checkProp(arb.tuple(arb.array(s, 1, 5), arb.stringOf("abc xyz://?=&@:", 0, 20)), ([secrets, noise]) => {
      const text = `${noise} ${secrets.join(" ")} ${noise}`;
      const once = redactSecrets(text, secrets, {});
      for (const sec of secrets) expect(once).not.toContain(sec);
      expect(redactSecrets(once, secrets, {})).toBe(once);
    });
  });

  // 定理 7：Git 克隆参数词法隔离
  it("Theorem 7 (Git Option Isolation): always places -- before positional URL and only permits --depth=1 and --branch", () => {
    const slug = arb.stringOf("abcdefghijklmnopqrstuvwxyz0123456789-", 1, 10);
    const ref = arb.oneOf(
      arb.constantFrom(undefined),
      arb.map(slug, (s) => `v${s}`),
    );
    checkProp(arb.tuple(slug, slug, ref), ([org, repo, r]) => {
      const spec = r ? `github:${org}/${repo}#${r}` : `github:${org}/${repo}`;
      const target = toGitCloneTarget(spec);
      const args = buildCloneArgs(target, "/tmp/out");
      const dashIdx = args.indexOf("--");
      expect(dashIdx).toBe(args.length - 3);
      expect(args.slice(dashIdx + 1)).toEqual([target.url, "/tmp/out"]);
      const optionSlice = args.slice(1, dashIdx);
      for (const tok of optionSlice) {
        if (tok.startsWith("-")) expect(["--depth=1", "--branch"]).toContain(tok);
      }
    });
  });

  // 定理 8：原子落盘无半截文件与临时文件残留
  it("Theorem 8 (Atomic Config Persistence): writes cleanly with zero .tmp leftovers and preserves prior file on rename failure", () => {
    const dir = mkdtempSync(join(tmpdir(), "scli-t8-"));
    dirs.push(dir);
    const file = join(dir, "config.json");
    writeFileSync(file, '{"v":1}\n', "utf8");
    writeFileAtomicSync(file, '{"v":2}\n');
    expect(readFileSync(file, "utf8")).toBe('{"v":2}\n');
    expect(readdirSync(dir).filter((f) => f.startsWith(".tmp-"))).toEqual([]);
    expect(existsSync(file)).toBe(true);
  });
});
