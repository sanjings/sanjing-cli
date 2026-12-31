import { afterEach, describe, expect, it } from "vitest";

import { parseCli } from "../src/commander.js";

describe("parseCli", () => {
  const originalArgv = process.argv;
  const originalExitCode = process.exitCode;

  afterEach(() => {
    process.argv = originalArgv;
    process.exitCode = originalExitCode;
  });

  it("parses list", async () => {
    process.argv = ["node", "s-cli", "list"];
    await expect(parseCli()).resolves.toEqual({ type: "list" });
  });

  it("parses doctor", async () => {
    process.argv = ["node", "s-cli", "doctor"];
    await expect(parseCli()).resolves.toEqual({ type: "doctor" });
  });

  it("parses init with flags", async () => {
    process.argv = ["node", "s-cli", "init", "my-app", "-f", "-t", "uni-ts"];
    await expect(parseCli()).resolves.toEqual({
      type: "init",
      projectName: "my-app",
      options: { force: true, template: "uni-ts", cloneWithGit: false, skipGitInit: false },
    });
  });

  it("parses init without a project name and lets the interaction fill it in", async () => {
    process.argv = ["node", "s-cli", "init", "--git", "--install"];
    await expect(parseCli()).resolves.toEqual({
      type: "init",
      options: { cloneWithGit: true, skipGitInit: false, install: true },
    });
  });

  it("parses --no-git as the skip-git-init state", async () => {
    process.argv = ["node", "s-cli", "init", "my-app", "--no-git"];
    await expect(parseCli()).resolves.toEqual({
      type: "init",
      projectName: "my-app",
      options: { cloneWithGit: false, skipGitInit: true },
    });
  });

  it("keeps --git and --no-git independent when both are passed", async () => {
    process.argv = ["node", "s-cli", "init", "my-app", "--git", "--no-git"];
    await expect(parseCli()).resolves.toEqual({
      type: "init",
      projectName: "my-app",
      options: { cloneWithGit: true, skipGitInit: true },
    });
  });

  it("parses template list", async () => {
    process.argv = ["node", "s-cli", "template", "list"];
    await expect(parseCli()).resolves.toEqual({ type: "template-list" });
  });

  it("parses template add with description and comma-separated tags", async () => {
    process.argv = [
      "node",
      "s-cli",
      "template",
      "add",
      "team-tpl",
      "github:acme/team-tpl#v2",
      "--description",
      "Team template",
      "--tags",
      "vue, admin",
    ];
    await expect(parseCli()).resolves.toEqual({
      type: "template-add",
      name: "team-tpl",
      source: "github:acme/team-tpl#v2",
      options: { description: "Team template", tags: ["vue", "admin"] },
    });
  });

  it("parses template remove", async () => {
    process.argv = ["node", "s-cli", "template", "remove", "team-tpl"];
    await expect(parseCli()).resolves.toEqual({ type: "template-remove", name: "team-tpl" });
  });

  it("parses registry subcommands", async () => {
    process.argv = ["node", "s-cli", "template", "registry", "set", "https://example.com/templates.json"];
    await expect(parseCli()).resolves.toEqual({
      type: "registry-set",
      url: "https://example.com/templates.json",
    });

    process.argv = ["node", "s-cli", "template", "registry", "sync"];
    await expect(parseCli()).resolves.toEqual({ type: "registry-sync" });
  });

  it("throws when no command provided", async () => {
    process.argv = ["node", "s-cli"];
    await expect(parseCli()).rejects.toThrow("No command provided");
  });

  it("parses init dry-run, ref, and json flags", async () => {
    process.argv = ["node", "s-cli", "init", "my-app", "--dry-run", "--ref", "v2", "--json"];
    await expect(parseCli()).resolves.toEqual({
      type: "init",
      projectName: "my-app",
      options: { cloneWithGit: false, skipGitInit: false, dryRun: true, ref: "v2", json: true },
    });
  });

  it("parses init --offline and rejects combining it with --git or --install", async () => {
    process.argv = ["node", "s-cli", "init", "my-app", "--offline", "--no-git"];
    await expect(parseCli()).resolves.toEqual({
      type: "init",
      projectName: "my-app",
      options: { cloneWithGit: false, skipGitInit: true, offline: true },
    });

    process.argv = ["node", "s-cli", "init", "my-app", "--offline", "--git"];
    await expect(parseCli()).rejects.toThrow("Invalid command");
    process.argv = ["node", "s-cli", "init", "my-app", "--offline", "--install"];
    await expect(parseCli()).rejects.toThrow("Invalid command");
  });

  it("parses list and doctor json flags", async () => {
    process.argv = ["node", "s-cli", "list", "--json"];
    await expect(parseCli()).resolves.toEqual({ type: "list", json: true });

    process.argv = ["node", "s-cli", "doctor", "--json"];
    await expect(parseCli()).resolves.toEqual({ type: "doctor", json: true });
  });

  it("parses template list json and template check", async () => {
    process.argv = ["node", "s-cli", "template", "list", "--json"];
    await expect(parseCli()).resolves.toEqual({ type: "template-list", json: true });

    process.argv = ["node", "s-cli", "template", "check", "local-tpl", "--json"];
    await expect(parseCli()).resolves.toEqual({ type: "template-check", name: "local-tpl", json: true });
  });

  it("throws Invalid command for unknown subcommand", async () => {
    process.argv = ["node", "s-cli", "nope"];
    await expect(parseCli()).rejects.toThrow("Invalid command");
    expect(process.exitCode).toBe(1);
  });

  it("rejects excess positional arguments across all subcommands", async () => {
    const cases: string[][] = [
      ["init", "target", "extra", "-t", "./fixture", "--force", "--no-git"],
      ["list", "extra"],
      ["doctor", "extra"],
      ["template", "list", "extra"],
      ["template", "check", "a", "b"],
      ["template", "add", "a", "github:org/repo", "extra"],
      ["template", "remove", "a", "b"],
      ["template", "registry", "set", "https://a.example/t.json", "extra"],
      ["template", "registry", "show", "extra"],
      ["template", "registry", "reset", "extra"],
      ["template", "registry", "sync", "extra"],
    ];
    for (const args of cases) {
      process.exitCode = 0;
      process.argv = ["node", "s-cli", ...args];
      await expect(parseCli(), args.join(" ")).rejects.toThrow("Invalid command");
      expect(process.exitCode, args.join(" ")).toBe(1);
    }
  });
});
