import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { getConfigDir, getConfigPath, readUserConfig, writeUserConfig } from "../src/utils/user-config.js";

describe("user config", () => {
  let dir: string | undefined;

  function makeEnv(): NodeJS.ProcessEnv {
    dir = mkdtempSync(join(tmpdir(), "s-cli-config-"));
    return { ...process.env, SANJING_CLI_CONFIG_DIR: dir };
  }

  afterEach(() => {
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
      dir = undefined;
    }
  });

  it("uses SANJING_CLI_CONFIG_DIR when set", () => {
    const env = makeEnv();
    expect(getConfigDir(env)).toBe(dir);
    expect(getConfigPath(env)).toBe(join(dir!, "config.json"));
  });

  it("falls back to ~/.sanjing-cli", () => {
    const env = { HOME: "/tmp/fake-home", APPDATA: "" } as NodeJS.ProcessEnv;
    expect(getConfigDir(env)).toBe(join("/tmp/fake-home", ".sanjing-cli"));
  });

  it("returns defaults when the config file is missing", () => {
    const env = makeEnv();
    expect(readUserConfig(env)).toEqual({ registry: {}, templates: [] });
  });

  it("round-trips templates and registry settings", () => {
    const env = makeEnv();
    const config = {
      registry: { url: "https://example.com/templates.json" },
      templates: [{ name: "team-tpl", source: "github:acme/team-tpl#v2", tags: ["vue"] }],
    };

    writeUserConfig(config, env);

    expect(readUserConfig(env)).toEqual(config);
    expect(readFileSync(join(dir!, "config.json"), "utf8")).toContain("team-tpl");
  });

  it("throws a clear error for malformed JSON", () => {
    const env = makeEnv();
    writeFileSync(join(dir!, "config.json"), "{ not json", "utf8");
    expect(() => readUserConfig(env)).toThrow(/Invalid config file/);
  });

  it("rejects templates without source", () => {
    const env = makeEnv();
    writeFileSync(join(dir!, "config.json"), JSON.stringify({ templates: [{ name: "x" }] }), "utf8");
    expect(() => readUserConfig(env)).toThrow(/source/);
  });

  it("rejects a non-string registry url", () => {
    const env = makeEnv();
    writeFileSync(join(dir!, "config.json"), JSON.stringify({ registry: { url: 42 } }), "utf8");
    expect(() => readUserConfig(env)).toThrow(/registry\.url/);
  });

  it.skipIf(process.platform === "win32")("preserves existing config.json permissions on atomic writes", () => {
    const env = makeEnv();
    const configPath = getConfigPath(env);
    writeUserConfig({ registry: {}, templates: [] }, env);
    chmodSync(configPath, 0o600);

    writeUserConfig({ registry: { url: "https://example.com/t.json" }, templates: [] }, env);
    expect(statSync(configPath).mode & 0o777).toBe(0o600);

    chmodSync(configPath, 0o664);
    writeUserConfig({ registry: {}, templates: [{ name: "a", source: "github:o/r" }] }, env);
    expect(statSync(configPath).mode & 0o777).toBe(0o664);
  });
});
