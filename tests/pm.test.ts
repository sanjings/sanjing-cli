import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import {
  detectPackageManager,
  formatDevCommand,
  formatInstallCommand,
  formatScriptCommand,
  installArgs,
  parsePackageManagerField,
  pickStartScript,
  resolveProjectStartHint,
} from "../src/utils/pm.js";

describe("detectPackageManager", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("reads pnpm from user agent", () => {
    vi.stubEnv("npm_config_user_agent", "pnpm/9.0.0 npm/? node/v20.0.0 win32 x64");
    expect(detectPackageManager()).toBe("pnpm");
  });

  it("reads yarn from user agent", () => {
    vi.stubEnv("npm_config_user_agent", "yarn/1.22 npm/? node/v20");
    expect(detectPackageManager()).toBe("yarn");
  });

  it("falls back to npm", () => {
    vi.stubEnv("npm_config_user_agent", "npm/10.0.0 node/v20");
    expect(detectPackageManager()).toBe("npm");
  });

  it("accepts an injected env for tests and subprocesses", () => {
    expect(detectPackageManager({ npm_config_user_agent: "pnpm/9.1.0" })).toBe("pnpm");
    expect(detectPackageManager({})).toBe("npm");
  });
});

describe("parsePackageManagerField", () => {
  it("reads the package manager name out of a versioned field", () => {
    expect(parsePackageManagerField("pnpm@9.15.0")).toBe("pnpm");
    expect(parsePackageManagerField("yarn@4.1.0")).toBe("yarn");
    expect(parsePackageManagerField("npm@10.2.0")).toBe("npm");
  });

  it("ignores unknown or missing values", () => {
    expect(parsePackageManagerField(undefined)).toBeUndefined();
    expect(parsePackageManagerField("")).toBeUndefined();
    expect(parsePackageManagerField("bun@1.1.0")).toBeUndefined();
  });
});

describe("formatInstallCommand", () => {
  it("maps each pm", () => {
    expect(formatInstallCommand("pnpm")).toBe("pnpm install");
    expect(formatInstallCommand("yarn")).toBe("yarn");
    expect(formatInstallCommand("npm")).toBe("npm install");
  });
});

describe("installArgs", () => {
  it("runs install for pnpm and npm, nothing extra for yarn", () => {
    expect(installArgs("pnpm")).toEqual(["install"]);
    expect(installArgs("npm")).toEqual(["install"]);
    expect(installArgs("yarn")).toEqual([]);
  });
});

describe("formatDevCommand", () => {
  it("maps each pm", () => {
    expect(formatDevCommand("pnpm")).toBe("pnpm run dev");
    expect(formatDevCommand("yarn")).toBe("yarn dev");
    expect(formatDevCommand("npm")).toBe("npm run dev");
  });
});

describe("formatScriptCommand", () => {
  it("uses run for pnpm and npm so script names cannot clash with built-ins", () => {
    expect(formatScriptCommand("pnpm", "serve")).toBe("pnpm run serve");
    expect(formatScriptCommand("npm", "start")).toBe("npm run start");
    expect(formatScriptCommand("yarn", "dev")).toBe("yarn dev");
  });
});

describe("pickStartScript", () => {
  it("prefers dev, then serve, then start", () => {
    expect(pickStartScript({ dev: "vite", serve: "vue-cli-service serve", start: "node ." })).toBe("dev");
    expect(pickStartScript({ serve: "vue-cli-service serve", start: "node ." })).toBe("serve");
    expect(pickStartScript({ start: "node ." })).toBe("start");
  });

  it("returns undefined when no start script exists", () => {
    expect(pickStartScript({ build: "tsc" })).toBeUndefined();
    expect(pickStartScript(undefined)).toBeUndefined();
  });
});

describe("resolveProjectStartHint", () => {
  let root: string | undefined;

  afterEach(() => {
    if (root) {
      rmSync(root, { recursive: true, force: true });
      root = undefined;
    }
  });

  it("reads packageManager and scripts from the generated package.json", () => {
    root = mkdtempSync(join(tmpdir(), "s-cli-pm-"));
    writeFileSync(
      join(root, "package.json"),
      JSON.stringify({ packageManager: "pnpm@9.15.0", scripts: { serve: "vite --port 3000" } }),
      "utf8",
    );

    expect(resolveProjectStartHint(root, { npm_config_user_agent: "npm/10.0.0" })).toEqual({
      packageManager: "pnpm",
      script: "serve",
    });
  });

  it("falls back to the caller's package manager when the field is missing", () => {
    root = mkdtempSync(join(tmpdir(), "s-cli-pm-"));
    writeFileSync(join(root, "package.json"), JSON.stringify({ scripts: { dev: "vite" } }), "utf8");

    expect(resolveProjectStartHint(root, { npm_config_user_agent: "yarn/1.22" })).toEqual({
      packageManager: "yarn",
      script: "dev",
    });
  });

  it("handles a missing or broken package.json", () => {
    root = mkdtempSync(join(tmpdir(), "s-cli-pm-"));
    expect(resolveProjectStartHint(root, {})).toEqual({ packageManager: "npm" });

    writeFileSync(join(root, "package.json"), "{ not json", "utf8");
    expect(resolveProjectStartHint(root, {})).toEqual({ packageManager: "npm" });
  });
});
