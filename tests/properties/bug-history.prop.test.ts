import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import validateNpmPackageName from "validate-npm-package-name";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";

vi.mock("../../src/prompt.js", () => ({
  overwritePrompt: vi.fn(),
  templatePrompt: vi.fn(),
  projectNamePrompt: vi.fn(),
}));
vi.mock("../../src/utils/loading.js", () => ({
  loadingFn: (fn: () => Promise<unknown>) => fn(),
}));

const { parseCli } = await import("../../src/commander.js");
const { copyLocalTemplate, createProject } = await import("../../src/create.js");
const { overwritePrompt, templatePrompt } = await import("../../src/prompt.js");
const { checkTemplate } = await import("../../src/template-commands.js");
const { collectEnvSecrets, createRedactor, redactSecrets } = await import("../../src/utils/auth.js");
const { builtinCatalog } = await import("../../src/utils/catalog.js");
const { checkNode, MIN_NODE_VERSION, runDoctorChecks } = await import("../../src/utils/doctor.js");
const { buildCloneArgs, toGitCloneTarget, validateRef } = await import("../../src/utils/git-clone.js");
const { rewritePackageJsonName } = await import("../../src/utils/pkg-name.js");
const { resolveProjectStartHint } = await import("../../src/utils/pm.js");
const { normalizeRegistryUrl } = await import("../../src/utils/registry.js");
const { renderTemplatePlaceholders, renderText } = await import("../../src/utils/render.js");
const { resolveTemplateSpec } = await import("../../src/utils/template-resolve.js");
import { arb, checkAsyncProp, checkProp } from "./_pbt.js";

const overwritePromptMock = overwritePrompt as Mock;
const templatePromptMock = templatePrompt as Mock;
const repoRoot = fileURLToPath(new URL("../..", import.meta.url));

const ALNUM = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789";
const SECRET_CHARS = `${ALNUM}-_.$^*+()[]`;
const LOWER = "abcdefghijklmnopqrstuvwxyz0123456789";

function pctEncodeSubset(input: string, mask: number): string {
  let out = "";
  for (let i = 0; i < input.length; i++) {
    const ch = input[i];
    if ((mask >> (i % 16)) & 1) {
      out += `%${ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`;
    } else {
      out += ch;
    }
  }
  return out;
}

describe("Historical bug fixes as property-based tests", () => {
  const dirs: string[] = [];
  const makeTmp = (prefix: string): string => {
    const d = mkdtempSync(join(tmpdir(), prefix));
    dirs.push(d);
    return d;
  };

  afterEach(() => {
    vi.restoreAllMocks();
    process.exitCode = 0;
    while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
  });

  // B1 (v1.0.1 → v1.1.0): 非法字符与 npm 包名校验
  it("B1: rejects Windows-illegal chars and control chars under npm package name validation", () => {
    const badChars = '<>:"\\|?*\x00\x01\x1f\x7f ';
    const badName = arb.tuple(arb.stringOf(LOWER, 1, 5), arb.stringOf(badChars, 1, 2), arb.stringOf(LOWER, 0, 5));
    checkProp(badName, ([a, bad, b]) => {
      expect(validateNpmPackageName(`${a}${bad}${b}`).validForNewPackages).toBe(false);
    });
  });

  // B2 (PR #7 + 12954bf): CI / package.json / doctor Node 版本一致性 + checkNode 属性
  it("B2: keeps CI pnpm/Node requirements consistent and checks arbitrary semver strings accurately", () => {
    const ci = readFileSync(join(repoRoot, ".github", "workflows", "ci.yml"), "utf8");
    const pkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as {
      engines: { node: string };
      packageManager: string;
    };
    expect(pkg.packageManager).toMatch(/^pnpm@/);
    const ciLines = ci.split("\n");
    const pnpmStepIdx = ciLines.findIndex((l) => l.includes("pnpm/action-setup"));
    expect(pnpmStepIdx).toBeGreaterThanOrEqual(0);
    const nextStepIdx = ciLines.findIndex((l, idx) => idx > pnpmStepIdx && /^\s*-\s+/.test(l));
    const pnpmStepBlock = ciLines.slice(pnpmStepIdx, nextStepIdx === -1 ? undefined : nextStepIdx).join("\n");
    expect(pnpmStepBlock).not.toMatch(/^\s+version:/m);
    const engineMajor = Number(/\d+/.exec(pkg.engines.node)?.[0]);
    const doctorMajor = Number(/\d+/.exec(MIN_NODE_VERSION)?.[0]);
    expect(doctorMajor).toBe(engineMajor);

    const semver = arb.tuple(
      arb.bool(),
      arb.int(0, 40),
      arb.int(0, 30),
      arb.int(0, 30),
      arb.constantFrom("", "-rc.1", "+build.5"),
    );
    checkProp(semver, ([vPrefix, maj, min, pat, suf]) => {
      const ver = `${vPrefix ? "v" : ""}${String(maj)}.${String(min)}.${String(pat)}${suf}`;
      expect(checkNode(ver).status).toBe(maj >= doctorMajor ? "pass" : "fail");
    });

    // CE-23 回归：畸形后缀（如 22.garbage）绝不放行
    const malformed = arb.tuple(arb.int(22, 30), arb.constantFrom(".garbage", "", ".1", ".1.x", "abc", ".1.2.3"));
    checkProp(malformed, ([maj, tail]) => {
      expect(checkNode(`${String(maj)}${tail}`).status).toBe("fail");
    });
  });

  // B3 (b6ae7cf): 原子覆盖防旧目录丢失 + scoped 包名回归 (CE-8)
  it("B3: preserves existing target byte-for-byte on failure/cancel and leaves zero staging/backup leftovers", async () => {
    const cwdBefore = process.cwd();
    const cfgBackup = process.env.SANJING_CLI_CONFIG_DIR;
    const regBackup = process.env.SANJING_CLI_REGISTRY;
    const cases = arb.record({
      fileName: arb.stringOf(LOWER, 1, 8),
      fileBody: arb.stringOf(ALNUM, 1, 30),
      mode: arb.constantFrom<"decline" | "cancel-tpl" | "missing-src" | "replace">(
        "decline",
        "cancel-tpl",
        "missing-src",
        "replace",
      ),
      scoped: arb.bool(),
    });

    try {
      await checkAsyncProp(
        cases,
        async ({ fileName, fileBody, mode, scoped }) => {
          const origIsTTY = process.stdin.isTTY;
          Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });
          try {
            const root = makeTmp("scli-b3-");
          process.chdir(root);
          process.env.SANJING_CLI_CONFIG_DIR = join(root, "cfg");
          delete process.env.SANJING_CLI_REGISTRY;
          overwritePromptMock.mockReset();
          templatePromptMock.mockReset();

          const pkgName = scoped ? `@scope/app-${fileName}` : `app-${fileName}`;
          const target = join(root, pkgName);
          mkdirSync(target, { recursive: true });
          writeFileSync(join(target, `${fileName}.txt`), fileBody, "utf8");

          const tpl = join(root, "tpl");
          mkdirSync(tpl);
          writeFileSync(join(tpl, "package.json"), JSON.stringify({ name: "tpl" }), "utf8");
          writeFileSync(join(tpl, "README.md"), "# {{projectName}}\n", "utf8");

          if (mode === "decline") {
            overwritePromptMock.mockResolvedValue(false);
            await createProject(pkgName, { template: tpl, skipGitInit: true });
            expect(readFileSync(join(target, `${fileName}.txt`), "utf8")).toBe(fileBody);
          } else if (mode === "cancel-tpl") {
            overwritePromptMock.mockResolvedValue(true);
            templatePromptMock.mockRejectedValue(new Error("User cancelled"));
            await createProject(pkgName, { skipGitInit: true });
            expect(readFileSync(join(target, `${fileName}.txt`), "utf8")).toBe(fileBody);
          } else if (mode === "missing-src") {
            await expect(
              createProject(pkgName, { force: true, template: "./no-such-tpl", skipGitInit: true }),
            ).rejects.toThrow();
            expect(readFileSync(join(target, `${fileName}.txt`), "utf8")).toBe(fileBody);
          } else {
            await createProject(pkgName, { force: true, template: tpl, skipGitInit: true });
            expect(existsSync(join(target, `${fileName}.txt`))).toBe(false);
            expect(readFileSync(join(target, "README.md"), "utf8")).toBe(`# ${pkgName}\n`);
            const pkg = JSON.parse(readFileSync(join(target, "package.json"), "utf8")) as { name: string };
            expect(pkg.name).toBe(pkgName);
          }

          const parent = scoped ? join(root, "@scope") : root;
          const leftovers = readdirSync(parent).filter((n) => n.includes(".staging-") || n.includes(".backup-"));
          expect(leftovers).toEqual([]);
        } finally {
          Object.defineProperty(process.stdin, "isTTY", { value: origIsTTY, configurable: true });
        }
        },
        { numRuns: 24 },
      );
    } finally {
      process.chdir(cwdBefore);
      Object.defineProperty(process.stdin, "isTTY", { value: undefined, configurable: true });
      if (cfgBackup === undefined) delete process.env.SANJING_CLI_CONFIG_DIR;
      else process.env.SANJING_CLI_CONFIG_DIR = cfgBackup;
      if (regBackup === undefined) delete process.env.SANJING_CLI_REGISTRY;
      else process.env.SANJING_CLI_REGISTRY = regBackup;
    }
  });

  // B4 (3d26ad2): file:// 跨平台构造往返
  it("B4: round-trips arbitrary local directory paths via pathToFileURL into toGitCloneTarget", () => {
    const seg = arb.stringOf("abc123-_ ()中文", 1, 10);
    const ref = arb.stringOf("abc123.-/_", 1, 10);
    checkProp(arb.tuple(seg, ref), ([name, r]) => {
      const cleanName = name.trim() || "dir";
      const cleanRef = r.replace(/^-+/, "v") || "main";
      const fileUrl = pathToFileURL(join(tmpdir(), cleanName)).href;
      expect(toGitCloneTarget(`${fileUrl}#${cleanRef}`)).toEqual({ url: fileUrl, ref: cleanRef });
    });
  });

  // B5 + B6 + B7 + CE-1a/1b: 脱敏非泄漏、顺序安全、含 @ 密码、编码参数名、畸形 % 全函数性、重叠密钥、SCP 凭据
  it("B5/B6/B7/CE-1: guarantees non-leakage, totality, idempotence, overlap safety, and percent-encoded param redaction", () => {
    const sensitiveBase = arb.constantFrom(
      "access_token",
      "private-token",
      "apiKey",
      "password",
      "client_secret",
      "session_token",
      "bearer_token",
    );
    const gen = arb.record({
      user: arb.stringOf(ALNUM, 2, 8),
      passA: arb.stringOf(ALNUM, 3, 8),
      passB: arb.stringOf(ALNUM, 3, 8),
      paramName: sensitiveBase,
      encodeMask: arb.int(0, 65535),
      paramValHead: arb.stringOf(ALNUM, 4, 10),
      paramValTail: arb.stringOf(ALNUM, 4, 8),
      shortEnv: arb.stringOf("abcdef", 1, 3),
      midSecret: arb.stringOf(ALNUM, 4, 7),
      secretPre: arb.stringOf(ALNUM, 2, 5),
      secretSuf: arb.stringOf(ALNUM, 2, 5),
      safeVal: arb.stringOf(LOWER, 3, 8),
    });

    checkProp(
      gen,
      ({
        user,
        passA,
        passB,
        paramName,
        encodeMask,
        paramValHead,
        paramValTail,
        shortEnv,
        midSecret,
        secretPre,
        secretSuf,
        safeVal,
      }) => {
        const longSecret = `${secretPre}${midSecret}${secretSuf}`;
        const env: NodeJS.ProcessEnv = {
          QA_TOKEN: shortEnv,
          A_TOKEN: midSecret,
          B_TOKEN: longSecret,
        };
        expect(collectEnvSecrets(env)).toContain(longSecret);

        const encodedKey = pctEncodeSubset(paramName, encodeMask);
        const paramVal = `${paramValHead})${paramValTail}`;
        const url = `https://${user}:${passA}@${passB}@example.com/tpl?${encodedKey}=${paramVal}&page=${safeVal}`;
        const scp = `${user}:${passA}Secret@git.example.com:org/repo.git`;
        const text = `GET ${url} scp=${scp} raw=${longSecret} ok=git@example.com:org/repo.git`;

        const out = redactSecrets(text, [], env);
        // 1. 不泄漏密码片段、参数值尾段、重叠长密钥、SCP 密码
        expect(out).not.toContain(passA);
        expect(out).not.toContain(passB);
        expect(out).not.toContain(paramValHead);
        expect(out).not.toContain(paramValTail);
        expect(out).not.toContain(longSecret);
        expect(out).not.toContain(`${secretPre}***${secretSuf}`);
        // 2. 保留编码后的参数名、无密码 git@ SSH 地址与非敏感参数
        expect(out).toContain(`${encodedKey}=***`);
        expect(out).toContain("git@example.com:org/repo.git");
        expect(out).toContain(`page=${safeVal}`);
        // 3. 幂等性
        expect(redactSecrets(out, [], env)).toBe(out);
        // 4. createRedactor 与 redactSecrets 结果完全等价
        expect(createRedactor([], env)(text)).toBe(out);
      },
      { numRuns: 200 },
    );

    // 畸形 % 与正则元字符全函数性（永不抛异常）
    const gnarly = arb.tuple(arb.stringOf(`${SECRET_CHARS}%?#&=@:/"'<> `, 0, 40), arb.stringOf(SECRET_CHARS, 4, 10));
    checkProp(gnarly, ([text, secret]) => {
      const out = redactSecrets(text, [secret], {});
      expect(typeof out).toBe("string");
      if (!secret.includes("***")) expect(out).not.toContain(secret);
    });
  });

  // B8 (e2aa93f): dry-run 零落盘+脱敏 JSON、--ref 校验、非对象 package.json
  it("B8a: dry-run --json never writes to disk and never leaks URL credentials in templateInput", async () => {
    const cwdBefore = process.cwd();
    const cfgBackup = process.env.SANJING_CLI_CONFIG_DIR;
    const regBackup = process.env.SANJING_CLI_REGISTRY;
    try {
      await checkAsyncProp(
        arb.tuple(arb.stringOf(LOWER, 2, 8), arb.stringOf(ALNUM, 6, 12)),
        async ([app, secret]) => {
          const root = makeTmp("scli-b8a-");
          process.chdir(root);
          process.env.SANJING_CLI_CONFIG_DIR = join(root, "cfg");
          delete process.env.SANJING_CLI_REGISTRY;
          const logs: string[] = [];
          const spy = vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => logs.push(args.join(" ")));
          try {
            const url = `https://qa:${secret}@example.com/org/tpl?token=${secret}`;
            await createProject(`app-${app}`, { template: url, dryRun: true, json: true });
          } finally {
            spy.mockRestore();
          }
          expect(existsSync(join(root, `app-${app}`))).toBe(false);
          const raw = logs.join("\n");
          expect(raw).not.toContain(secret);
          const parsed = JSON.parse(raw) as { dryRun: boolean; templateInput: string };
          expect(parsed.dryRun).toBe(true);
          expect(parsed.templateInput).toContain("***");
        },
        { numRuns: 20 },
      );
    } finally {
      process.chdir(cwdBefore);
      if (cfgBackup === undefined) delete process.env.SANJING_CLI_CONFIG_DIR;
      else process.env.SANJING_CLI_CONFIG_DIR = cfgBackup;
      if (regBackup === undefined) delete process.env.SANJING_CLI_REGISTRY;
      else process.env.SANJING_CLI_REGISTRY = regBackup;
    }
  });

  it("B8b: validateRef rejects all whitespace/control/#/?/leading-dash refs and accepts valid refs", () => {
    const bad = arb.oneOf(
      arb.map(arb.stringOf(ALNUM, 1, 8), (s) => `-${s}`),
      arb.map(
        arb.tuple(
          arb.stringOf(ALNUM, 1, 5),
          arb.constantFrom(" ", "\t", "\n", "#", "?", "\x00", "\x1f", "\x7f"),
          arb.stringOf(ALNUM, 0, 5),
        ),
        ([a, c, b]) => `${a}${c}${b}`,
      ),
      arb.constantFrom("", "   "),
    );
    checkProp(bad, (ref) => expect(() => validateRef(ref)).toThrow());

    const good = arb.tuple(arb.stringOf(ALNUM, 1, 6), arb.stringOf(`${ALNUM}/._-`, 0, 10));
    checkProp(good, ([head, tail]) => expect(() => validateRef(`${head}${tail}`)).not.toThrow());
  });

  it("B8c: non-plain-object package.json fails checkTemplate and returns false without mutating in rewritePackageJsonName", async () => {
    const nonObjects = arb.oneOf<unknown>(
      arb.constantFrom(null, true, false, 0, 42, "str"),
      arb.array(arb.int(0, 10), 0, 4),
    );
    await checkAsyncProp(
      nonObjects,
      async (val) => {
        const dir = makeTmp("scli-b8c-");
        const raw = JSON.stringify(val);
        writeFileSync(join(dir, "package.json"), raw, "utf8");
        expect(rewritePackageJsonName(dir, "demo-app")).toBe(false);
        expect(readFileSync(join(dir, "package.json"), "utf8")).toBe(raw);
        const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
        try {
          const res = await checkTemplate(dir, true);
          expect(res.ok).toBe(false);
        } finally {
          logSpy.mockRestore();
          process.exitCode = 0;
        }
      },
      { numRuns: 20 },
    );
  });

  // B9: 本次发现的全部新反例属性回归
  it("B9: blocks git option injection, fixes SSH/slash-ref resolution, dist-root copy, self-copy, pm crash, double-interpolation, doctor isolation, CLI flags", async () => {
    // 1. Git option injection (CE-12)
    checkProp(arb.stringOf(ALNUM, 2, 10), (payload) => {
      expect(() => toGitCloneTarget(`--upload-pack=${payload}@host:org/repo.git`)).toThrow();
      expect(() => toGitCloneTarget(`github:acme/tpl#--exec=${payload}`)).toThrow();
      const args = buildCloneArgs({ url: `https://github.com/acme/${payload}.git`, ref: "main" }, "/tmp/dest");
      const sep = args.indexOf("--");
      expect(sep).toBeGreaterThan(0);
      expect(args.slice(sep + 1)).toEqual([`https://github.com/acme/${payload}.git`, "/tmp/dest"]);
    });

    // 2. README SSH URL & owner/repo#feature/branch (CE-16, CE-17)
    checkProp(
      arb.tuple(arb.stringOf(LOWER, 2, 6), arb.stringOf(LOWER, 2, 6), arb.stringOf(LOWER, 2, 6)),
      ([org, repo, br]) => {
        const ssh = `git@example.com:${org}/${repo}.git`;
        expect(resolveTemplateSpec(ssh, "/tmp", builtinCatalog())).toEqual({ kind: "remote", source: ssh });
        const slashRef = `${org}/${repo}#feature/${br}`;
        expect(resolveTemplateSpec(slashRef, "/tmp", builtinCatalog())).toEqual({
          kind: "remote",
          source: `github:${slashRef}`,
        });
      },
    );

    // 3. Root local template named dist/build/coverage + self-dir `-t .` (CE-6, CE-10)
    for (const dirName of ["dist", "build", "coverage"]) {
      const root = makeTmp("scli-ce6-");
      const src = join(root, dirName);
      const dst = join(root, "out");
      mkdirSync(src);
      writeFileSync(join(src, "index.txt"), "ok", "utf8");
      await copyLocalTemplate(src, dst);
      expect(readFileSync(join(dst, "index.txt"), "utf8")).toBe("ok");
    }
    {
      const selfDir = makeTmp("scli-ce10-");
      writeFileSync(join(selfDir, "package.json"), JSON.stringify({ name: "self" }), "utf8");
      const stagingInside = join(selfDir, ".app.staging-123");
      await copyLocalTemplate(selfDir, stagingInside);
      expect(existsSync(join(stagingInside, "package.json"))).toBe(true);
      expect(existsSync(join(stagingInside, ".app.staging-123"))).toBe(false);
    }

    // 4. pm.ts non-string packageManager / malformed scripts never throw (CE-3)
    const badPkgValues = arb.oneOf<unknown>(arb.constantFrom(null, 123, true, [], { a: 1 }), arb.stringOf(ALNUM, 0, 8));
    checkProp(
      badPkgValues,
      (bad) => {
        const dir = makeTmp("scli-ce3-");
        writeFileSync(join(dir, "package.json"), JSON.stringify({ packageManager: bad, scripts: bad }), "utf8");
        const hint = resolveProjectStartHint(dir, {});
        expect(["pnpm", "yarn", "npm"]).toContain(hint.packageManager);
      },
      { numRuns: 20 },
    );

    // 5. renderText single-pass non-double-interpolation (CE-4)
    checkProp(arb.tuple(arb.stringOf(ALNUM, 2, 6), arb.stringOf(ALNUM, 2, 6)), ([p, y]) => {
      const vars = { projectName: p, author: `bob {{year}} {{projectName}}`, year: y };
      expect(renderText("Author: {{author}}", vars)).toBe(`Author: bob {{year}} {{projectName}}`);
    });
    {
      const d = makeTmp("scli-ce4-");
      writeFileSync(join(d, "README.md"), "{{author}}", "utf8");
      await renderTemplatePlaceholders(d, { projectName: "app", author: "bob {{year}}", year: "2026" });
      expect(readFileSync(join(d, "README.md"), "utf8")).toBe("bob {{year}}");
    }

    // 6. doctor.ts probe isolation from global process.env (CE-24)
    const prevToken = process.env.GLOBAL_LEAK_TOKEN;
    process.env.GLOBAL_LEAK_TOKEN = "GlobalSecret9999";
    try {
      const report = await runDoctorChecks({
        nodeVersion: "22.0.0",
        packageManagers: [{ name: "pnpm", version: "9.15.0" }],
        gitVersion: "2.40.0",
        config: { path: "/tmp/GlobalSecret9999/config.json", status: "missing" },
        cache: { path: "/tmp/cache.json", status: "missing" },
        fetchRegistry: () => Promise.resolve([]),
        env: {},
      });
      // probes.env 为空，不受全局 process.env 污染
      expect(report.checks.find((c) => c.id === "config")?.detail).toContain("GlobalSecret9999");
    } finally {
      if (prevToken === undefined) delete process.env.GLOBAL_LEAK_TOKEN;
      else process.env.GLOBAL_LEAK_TOKEN = prevToken;
    }

    // 7. parseCli option value isolation & whitespace --ref preservation (CE-13, CE-14)
    const origArgv = process.argv;
    try {
      process.argv = ["node", "s-cli", "init", "my-app", "--template=--git", "--ref", "   "];
      const parsed = await parseCli();
      expect(parsed).toEqual({
        type: "init",
        projectName: "my-app",
        options: { template: "--git", cloneWithGit: false, skipGitInit: false, ref: "   " },
      });
      process.argv = ["node", "s-cli", "init", "--", "--no-git"];
      const afterSep = await parseCli();
      expect(afterSep).toEqual({
        type: "init",
        projectName: "--no-git",
        options: { cloneWithGit: false, skipGitInit: false },
      });
      process.argv = ["node", "s-cli", "init", "my-app", "--", "--no-git"];
      await expect(parseCli()).rejects.toThrow("Invalid command");
      expect(process.exitCode).toBe(1);
      process.exitCode = 0;
    } finally {
      process.argv = origArgv;
    }

    // 8. template check redacts label and rejects garbage specs + registry rejects non-http(s) (CE-1e-2, CE-19, CE-21)
    {
      const logs: string[] = [];
      const spy = vi.spyOn(console, "log").mockImplementation((...a: unknown[]) => logs.push(a.join(" ")));
      try {
        await checkTemplate("https://u:CHECK_LABEL_SECRET@example.com/org/repo", true);
        expect(logs.join("\n")).not.toContain("CHECK_LABEL_SECRET");
        const badRes = await checkTemplate("bad template!!!", true);
        expect(badRes.ok).toBe(false);
      } finally {
        spy.mockRestore();
        process.exitCode = 0;
      }
      for (const badUrl of ["file:///etc/passwd", "ftp://example.com/t.json", "javascript:alert(1)"]) {
        expect(() => normalizeRegistryUrl(badUrl)).toThrow(/expected http:\/\/ or https:\/\//);
      }
    }
  });
});
