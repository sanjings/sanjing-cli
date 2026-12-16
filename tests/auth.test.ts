import { describe, expect, it } from "vitest";

import { redactSecrets, resolveTemplateAuth } from "../src/utils/auth.js";

describe("resolveTemplateAuth", () => {
  it("prefers GIGET_AUTH over platform tokens", () => {
    expect(
      resolveTemplateAuth("github:acme/private", {
        GIGET_AUTH: "giget-token",
        GITHUB_TOKEN: "github-token",
        GITLAB_TOKEN: "gitlab-token",
      }),
    ).toEqual({ token: "giget-token", source: "GIGET_AUTH" });
  });

  it("uses GITHUB_TOKEN for github sources", () => {
    expect(resolveTemplateAuth("github:acme/private", { GITHUB_TOKEN: "github-token" })).toEqual({
      token: "github-token",
      source: "GITHUB_TOKEN",
    });
  });

  it("uses GITLAB_TOKEN for gitlab sources", () => {
    expect(resolveTemplateAuth("gitlab:acme/private", { GITHUB_TOKEN: "gh", GITLAB_TOKEN: "gl" })).toEqual({
      token: "gl",
      source: "GITLAB_TOKEN",
    });
  });

  it("falls back to the other platform token when only that one is set", () => {
    expect(resolveTemplateAuth("gitlab:acme/private", { GITHUB_TOKEN: "gh" })).toEqual({
      token: "gh",
      source: "GITHUB_TOKEN",
    });
    expect(resolveTemplateAuth("github:acme/private", { GITLAB_TOKEN: "gl" })).toEqual({
      token: "gl",
      source: "GITLAB_TOKEN",
    });
  });

  it("returns no token when nothing is configured", () => {
    expect(resolveTemplateAuth("github:acme/public", {})).toEqual({});
  });

  it("ignores blank values", () => {
    expect(resolveTemplateAuth("github:acme/private", { GIGET_AUTH: "   ", GITHUB_TOKEN: "\n" })).toEqual({});
  });
});

describe("redactSecrets", () => {
  it("masks every occurrence of a known token", () => {
    const text = "GET https://api.example.com/tpl?token=secret-token failed; retry secret-token";
    expect(redactSecrets(text, ["secret-token"])).toBe("GET https://api.example.com/tpl?token=*** failed; retry ***");
  });

  it("masks credentials embedded in URLs", () => {
    expect(redactSecrets("fatal: clone https://x-access-token:ghp_abc@github.com/acme/tpl.git")).toBe(
      "fatal: clone https://***@github.com/acme/tpl.git",
    );
    expect(redactSecrets("ssh://git:pass@example.com/org/repo.git")).toBe("ssh://***@example.com/org/repo.git");
  });

  it("leaves ordinary messages untouched", () => {
    const text = "git clone failed for https://github.com/acme/tpl.git: repository not found";
    expect(redactSecrets(text)).toBe(text);
  });
});
