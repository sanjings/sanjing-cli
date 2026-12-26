import { spawnSync } from "node:child_process";

import { afterEach, describe, expect, it, vi, type Mock } from "vitest";

import { buildCloneArgs, cloneTemplateToDir, toGitCloneTarget } from "../src/utils/git-clone.js";

vi.mock("node:child_process", () => ({ spawnSync: vi.fn() }));

const spawnSyncMock = spawnSync as unknown as Mock;

/** 取抛出的错误文案；没抛则让测试失败。 */
function captureError(run: () => void): string {
  try {
    run();
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  throw new Error("expected the call to throw");
}

describe("toGitCloneTarget", () => {
  it("converts github shorthand with a ref into an https clone URL", () => {
    expect(toGitCloneTarget("github:acme/tpl#v2")).toEqual({
      url: "https://github.com/acme/tpl.git",
      ref: "v2",
    });
  });

  it("converts gitlab and bitbucket sources", () => {
    expect(toGitCloneTarget("gitlab:acme/tpl")).toEqual({ url: "https://gitlab.com/acme/tpl.git" });
    expect(toGitCloneTarget("bitbucket:acme/tpl")).toEqual({ url: "https://bitbucket.org/acme/tpl.git" });
  });

  it("keeps ssh and https URLs as they are", () => {
    expect(toGitCloneTarget("git@example.com:org/private-template.git")).toEqual({
      url: "git@example.com:org/private-template.git",
    });
    expect(toGitCloneTarget("https://example.com/org/tpl.git#main")).toEqual({
      url: "https://example.com/org/tpl.git",
      ref: "main",
    });
  });

  it("accepts local paths and file URLs for offline testing", () => {
    expect(toGitCloneTarget("/tmp/tpl")).toEqual({ url: "/tmp/tpl" });
    expect(toGitCloneTarget("file:///tmp/tpl")).toEqual({ url: "file:///tmp/tpl" });
  });

  it("rejects sources it cannot turn into a clone URL", () => {
    expect(() => toGitCloneTarget("some-bare-template")).toThrow(/--git needs a git URL/);
  });
});

describe("buildCloneArgs", () => {
  it("always clones shallow, adds --branch for a ref, and terminates options with --", () => {
    expect(buildCloneArgs({ url: "https://github.com/acme/tpl.git" }, "/tmp/dest")).toEqual([
      "clone",
      "--depth=1",
      "--",
      "https://github.com/acme/tpl.git",
      "/tmp/dest",
    ]);

    expect(buildCloneArgs({ url: "https://github.com/acme/tpl.git", ref: "v2" }, "/tmp/dest")).toEqual([
      "clone",
      "--depth=1",
      "--branch",
      "v2",
      "--",
      "https://github.com/acme/tpl.git",
      "/tmp/dest",
    ]);
  });
});

describe("cloneTemplateToDir", () => {
  afterEach(() => {
    spawnSyncMock.mockReset();
  });

  it("surfaces git's failure with a troubleshooting hint", () => {
    spawnSyncMock.mockReturnValue({
      status: 128,
      stderr: "fatal: could not read Username for 'https://github.com': terminal prompts disabled",
    });

    expect(() => cloneTemplateToDir("github:acme/private", "/tmp/dest")).toThrow(
      /git clone failed for https:\/\/github.com\/acme\/private.git.*SSH key/s,
    );
  });

  it("redacts credentials that leak into git's stderr", () => {
    spawnSyncMock.mockReturnValue({
      status: 128,
      stderr: "fatal: unable to access 'https://user:super-secret@example.com/org/tpl.git/'",
    });

    const message = captureError(() =>
      cloneTemplateToDir("https://user:super-secret@example.com/org/tpl.git", "/tmp/dest"),
    );
    expect(message).toMatch(/https:\/\/\*\*\*@example\.com\/org\/tpl\.git/);
    expect(message).not.toContain("super-secret");
  });

  it("reports a missing git binary", () => {
    spawnSyncMock.mockReturnValue({ error: new Error("spawn git ENOENT"), status: null });

    expect(() => cloneTemplateToDir("github:acme/tpl", "/tmp/dest")).toThrow(/git clone failed: spawn git ENOENT/);
  });
});
