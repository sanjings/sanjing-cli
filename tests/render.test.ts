import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { copyAndRenderDir, isTextFile, renderTemplatePlaceholders } from "../src/utils/render.js";

describe("isTextFile", () => {
  it("accepts common text extensions", () => {
    expect(isTextFile("readme.md")).toBe(true);
    expect(isTextFile("app.vue")).toBe(true);
    expect(isTextFile("config.toml")).toBe(true);
    expect(isTextFile("note.txt")).toBe(true);
  });

  it("accepts .env family and known dotfiles", () => {
    expect(isTextFile(".env")).toBe(true);
    expect(isTextFile(".env.example")).toBe(true);
    expect(isTextFile(".gitignore")).toBe(true);
    expect(isTextFile(".npmrc")).toBe(true);
  });

  it("rejects binary-ish extensions", () => {
    expect(isTextFile("logo.png")).toBe(false);
    expect(isTextFile("font.woff2")).toBe(false);
  });
});

describe("renderTemplatePlaceholders", () => {
  let dir: string | undefined;

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it("replaces placeholders in text files including .env.example", async () => {
    dir = mkdtempSync(join(tmpdir(), "s-cli-render-"));
    writeFileSync(join(dir, "README.md"), "# {{projectName}} by {{author}} ({{year}})\n", "utf8");
    writeFileSync(join(dir, ".env.example"), "APP_NAME={{projectName}}\n", "utf8");
    writeFileSync(join(dir, "plain.txt"), "hello {{projectName}}\n", "utf8");

    await renderTemplatePlaceholders(dir, {
      projectName: "demo-app",
      author: "alice",
      year: "2026",
    });

    expect(readFileSync(join(dir, "README.md"), "utf8")).toBe("# demo-app by alice (2026)\n");
    expect(readFileSync(join(dir, ".env.example"), "utf8")).toBe("APP_NAME=demo-app\n");
    expect(readFileSync(join(dir, "plain.txt"), "utf8")).toBe("hello demo-app\n");
  });

  it("skips node_modules and does not rewrite files there", async () => {
    dir = mkdtempSync(join(tmpdir(), "s-cli-render-skip-"));
    const nm = join(dir, "node_modules", "pkg");
    mkdirSync(nm, { recursive: true });
    writeFileSync(join(nm, "index.js"), "export const n = '{{projectName}}';\n", "utf8");
    writeFileSync(join(dir, "app.js"), "const n = '{{projectName}}';\n", "utf8");

    await renderTemplatePlaceholders(dir, {
      projectName: "demo-app",
      author: "alice",
      year: "2026",
    });

    expect(readFileSync(join(dir, "app.js"), "utf8")).toBe("const n = 'demo-app';\n");
    expect(readFileSync(join(nm, "index.js"), "utf8")).toBe("export const n = '{{projectName}}';\n");
  });

  it.skipIf(process.platform === "win32")(
    "copyAndRenderDir preserves executable and restrictive permissions for both untouched and rendered text files",
    async () => {
      dir = mkdtempSync(join(tmpdir(), "s-cli-render-mode-"));
      const src = join(dir, "src");
      const dst = join(dir, "dst");
      mkdirSync(join(src, "scripts"), { recursive: true });

      const pkg = join(src, "package.json");
      const scriptStatic = join(src, "scripts", "static.mjs");
      const scriptRendered = join(src, "scripts", "rendered.mjs");
      const envStatic = join(src, ".env");
      const envRendered = join(src, ".env.local");

      writeFileSync(pkg, JSON.stringify({ name: "tpl", version: "1.0.0" }), "utf8");
      writeFileSync(scriptStatic, "#!/usr/bin/env node\nconsole.log('ok');\n", "utf8");
      writeFileSync(scriptRendered, "#!/usr/bin/env node\nconsole.log('{{projectName}}');\n", "utf8");
      writeFileSync(envStatic, "SECRET=static\n", "utf8");
      writeFileSync(envRendered, "APP={{projectName}}\n", "utf8");

      chmodSync(pkg, 0o640);
      chmodSync(scriptStatic, 0o755);
      chmodSync(scriptRendered, 0o755);
      chmodSync(envStatic, 0o600);
      chmodSync(envRendered, 0o600);

      await copyAndRenderDir(src, dst, {
        vars: { projectName: "demo-app", author: "alice", year: "2026" },
        packageName: "demo-app",
      });

      expect(statSync(join(dst, "package.json")).mode & 0o777).toBe(0o640);
      expect(statSync(join(dst, "scripts", "static.mjs")).mode & 0o777).toBe(0o755);
      expect(statSync(join(dst, "scripts", "rendered.mjs")).mode & 0o777).toBe(0o755);
      expect(statSync(join(dst, ".env")).mode & 0o777).toBe(0o600);
      expect(statSync(join(dst, ".env.local")).mode & 0o777).toBe(0o600);

      expect(JSON.parse(readFileSync(join(dst, "package.json"), "utf8"))).toMatchObject({ name: "demo-app" });
      expect(readFileSync(join(dst, "scripts", "rendered.mjs"), "utf8")).toContain("demo-app");
      expect(readFileSync(join(dst, ".env.local"), "utf8")).toBe("APP=demo-app\n");
    },
  );
});
