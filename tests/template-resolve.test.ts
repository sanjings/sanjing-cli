import { resolve } from "node:path";

import { describe, expect, it } from "vitest";

import { builtinCatalog, type CatalogTemplate } from "../src/utils/catalog.js";
import { resolveTemplateSpec } from "../src/utils/template-resolve.js";

describe("resolveTemplateSpec", () => {
  const cwd = process.cwd();
  const builtins = builtinCatalog();

  it("matches built-in by display name", () => {
    const r = resolveTemplateSpec("vue3-element-admin", cwd, builtins);
    expect(r).toEqual({
      kind: "remote",
      source: "github:sanjings/vue3-element-admin",
    });
  });

  it("matches built-in by repo slug", () => {
    const r = resolveTemplateSpec("vue3-element-admin", cwd, builtins);
    expect(r).toEqual({
      kind: "remote",
      source: "github:sanjings/vue3-element-admin",
    });
  });

  it("uses the custom source from the catalog, including refs and providers", () => {
    const catalog: CatalogTemplate[] = [
      { name: "team-tpl", source: "github:acme/team-tpl#v2", origin: "registry" },
      { name: "gitlab-tpl", source: "gitlab:acme/tpl", origin: "local" },
    ];

    expect(resolveTemplateSpec("team-tpl", cwd, catalog)).toEqual({
      kind: "remote",
      source: "github:acme/team-tpl#v2",
    });
    expect(resolveTemplateSpec("gitlab-tpl", cwd, catalog)).toEqual({
      kind: "remote",
      source: "gitlab:acme/tpl",
    });
  });

  it("carries the catalog protocol so git-based templates can skip giget", () => {
    const catalog: CatalogTemplate[] = [
      {
        name: "private-tpl",
        source: "git@example.com:org/private-template.git",
        origin: "registry",
        protocol: "git",
      },
    ];

    expect(resolveTemplateSpec("private-tpl", cwd, catalog)).toEqual({
      kind: "remote",
      source: "git@example.com:org/private-template.git",
      protocol: "git",
    });
  });

  it("treats a local catalog source as a local template", () => {
    const catalog: CatalogTemplate[] = [{ name: "my-tpl", source: "./templates/my-tpl", origin: "local" }];
    expect(resolveTemplateSpec("my-tpl", cwd, catalog)).toEqual({
      kind: "local",
      absolutePath: resolve(cwd, "templates/my-tpl"),
    });
  });

  it("treats owner/repo as github shorthand", () => {    const r = resolveTemplateSpec("foo/bar", cwd, builtins);
    expect(r).toEqual({ kind: "remote", source: "github:foo/bar" });
  });

  it("passes through explicit provider", () => {
    const r = resolveTemplateSpec("gitlab:a/b", cwd, builtins);
    expect(r).toEqual({ kind: "remote", source: "gitlab:a/b" });
  });

  it("falls back to the sanjings org for unknown bare names", () => {
    const r = resolveTemplateSpec("some-tpl", cwd, builtins);
    expect(r).toEqual({ kind: "remote", source: "github:sanjings/some-tpl" });
  });

  it("resolves relative local path", () => {
    const r = resolveTemplateSpec("./local-tpl-fixture", cwd, builtins);
    expect(r).toEqual({
      kind: "local",
      absolutePath: resolve(cwd, "local-tpl-fixture"),
    });
  });
});
