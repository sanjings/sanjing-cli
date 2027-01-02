import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { buildCatalog, builtinCatalog, loadCatalog } from "../src/utils/catalog.js";
import { writeUserConfig } from "../src/utils/user-config.js";

describe("buildCatalog", () => {
  it("exposes built-in templates with their public GitHub sources", () => {
    expect(builtinCatalog()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "vue3-element-admin", source: "github:sanjings/vue3-element-admin", origin: "builtin" }),
      ]),
    );
  });

  it("prefers local over registry over built-in for the same name", () => {
    const catalog = buildCatalog({
      local: [{ name: "vue2-element", source: "github:acme/vue2-fork" }],
      registry: [
        { name: "vue2-element", source: "github:acme/registry-vue2" },
        { name: "team-tpl", source: "github:acme/team-tpl" },
      ],
      builtins: [{ name: "vue2-element", value: "vue2-template" }],
    });

    expect(catalog.map((item) => [item.name, item.source, item.origin])).toEqual([
      ["vue2-element", "github:acme/vue2-fork", "local"],
      ["team-tpl", "github:acme/team-tpl", "registry"],
    ]);
  });
});

describe("loadCatalog", () => {
  let dir: string | undefined;

  function makeEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
    dir = mkdtempSync(join(tmpdir(), "s-cli-catalog-"));
    return { ...process.env, SANJING_CLI_CONFIG_DIR: dir, SANJING_CLI_REGISTRY: "", ...extra };
  }

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it("merges local templates without touching the network", async () => {
    const env = makeEnv();
    writeUserConfig({ registry: {}, templates: [{ name: "team-tpl", source: "github:acme/team-tpl" }] }, env);

    const result = await loadCatalog({
      env,
      fetchImpl: (() => Promise.reject(new Error("network should not be used"))) as unknown as typeof fetch,
    });

    expect(result.warnings).toEqual([]);
    expect(result.templates[0]).toMatchObject({ name: "team-tpl", origin: "local" });
    expect(result.templates.some((item) => item.origin === "builtin")).toBe(true);
  });

  it("keeps working when the local config is broken", async () => {
    const env = makeEnv();
    mkdirSync(env.SANJING_CLI_CONFIG_DIR!, { recursive: true });
    writeFileSync(join(env.SANJING_CLI_CONFIG_DIR!, "config.json"), "{ broken", "utf8");

    const result = await loadCatalog({ env });

    expect(result.templates.some((item) => item.origin === "builtin")).toBe(true);
    expect(result.warnings[0]).toContain("Could not read local template config");
  });

  it("warns and falls back to built-in templates when the registry is unreachable", async () => {
    const env = makeEnv({ SANJING_CLI_REGISTRY: "https://example.com/templates.json" });

    const result = await loadCatalog({
      refreshRegistry: true,
      env,
      fetchImpl: (() => Promise.reject(new Error("offline"))) as unknown as typeof fetch,
    });

    expect(result.templates.some((item) => item.origin === "builtin")).toBe(true);
    expect(result.warnings[0]).toContain("offline");
    expect(result.warnings[0]).toContain("using built-in templates only");
  });
});
