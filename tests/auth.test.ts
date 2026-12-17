import { describe, expect, it } from "vitest";

import { collectEnvSecrets, redactSecrets, resolveTemplateAuth } from "../src/utils/auth.js";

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

  it("masks user info and sensitive query params in URLs", () => {
    const text =
      "GET http://qa:fixturePass@127.0.0.1:1/catalog?access_token=abc123&private_token=glpat-1&key=keyval&secret=s3cr3t&password=pw&page=2";
    expect(redactSecrets(text, [], {})).toBe(
      "GET http://***@127.0.0.1:1/catalog?access_token=***&private_token=***&key=***&secret=***&password=***&page=2",
    );
  });

  it("masks known token values from the environment", () => {
    const env = {
      GIGET_AUTH: "giget-token-value",
      GITHUB_TOKEN: "fixtureToken",
      GITLAB_TOKEN: "glpat-fixture",
      NPM_TOKEN: "npm-secret-123",
      CORP_PASSWORD: "corp-pass-456",
      PATH: "/usr/bin",
    };
    expect(collectEnvSecrets(env)).toEqual(
      expect.arrayContaining(["giget-token-value", "fixtureToken", "glpat-fixture", "npm-secret-123", "corp-pass-456"]),
    );
    expect(collectEnvSecrets(env)).not.toContain("/usr/bin");

    const text = "auth giget-token-value/fixtureToken/glpat-fixture/npm-secret-123/corp-pass-456";
    expect(redactSecrets(text, [], env)).toBe("auth ***/***/***/***/***");
  });

  it("redacts URL structure before replacing short env values", () => {
    expect(redactSecrets("http://127.0.0.1:1/?access_token=ZX98765", [], { QA_TOKEN: "a" })).toBe(
      "http://127.0.0.1:1/?access_token=***",
    );
    expect(redactSecrets("a template added", [], { QA_TOKEN: "a" })).toBe("a template added");
  });

  it("normalizes parameter names for hyphen and camelCase spellings", () => {
    const text =
      "http://127.0.0.1:1/?api-key=ZX98765&accessToken=ZX98765&apiKey=ZX98765&private-token=ZX98765&AcCeSs_ToKeN=ZX98765&page=2";
    expect(redactSecrets(text, [], { QA_TOKEN: "a" })).toBe(
      "http://127.0.0.1:1/?api-key=***&accessToken=***&apiKey=***&private-token=***&AcCeSs_ToKeN=***&page=2",
    );
  });

  it("masks user info containing @ and query values containing punctuation", () => {
    const text = "http://qa:p@ssPart@127.0.0.1:1/?password=test)Tail&note=te'st)Done";
    expect(redactSecrets(text)).toBe("http://***@127.0.0.1:1/?password=***&note=te'st)Done");
    expect(redactSecrets("http://qa:p@ssPart@127.0.0.1:1/?password=test)Tail")).not.toMatch(/ssPart|Tail/);
  });

  it("decodes percent-encoded and plus-encoded query parameter names before matching", () => {
    const text =
      "http://127.0.0.1:1/?access%5Ftoken=EncodedSample&access%2Dtoken=EncodedSample&api%5Fkey=EncodedSample&%61ccess_token=EncodedSample&page=2";
    expect(redactSecrets(text, [], { QA_TOKEN: "a" })).toBe(
      "http://127.0.0.1:1/?access%5Ftoken=***&access%2Dtoken=***&api%5Fkey=***&%61ccess_token=***&page=2",
    );
    expect(redactSecrets("http://127.0.0.1:1/?password+hash=EncodedSample")).toBe(
      "http://127.0.0.1:1/?password+hash=EncodedSample",
    );
  });

  it("does not throw on malformed percent-encoding in query parameter names", () => {
    expect(redactSecrets("http://127.0.0.1:1/?bad%ZZname=EncodedSample&access_token=EncodedSample")).toBe(
      "http://127.0.0.1:1/?bad%ZZname=EncodedSample&access_token=***",
    );
    expect(redactSecrets("http://127.0.0.1:1/?access%5Ftoken%ZZ=EncodedSample")).toBe(
      "http://127.0.0.1:1/?access%5Ftoken%ZZ=EncodedSample",
    );
  });

  it("masks percent-encoded values entirely", () => {
    expect(redactSecrets("http://127.0.0.1:1/?password=Enc%40Sample")).toBe("http://127.0.0.1:1/?password=***");
  });

  it("still masks real token values inside percent-encoded credentials", () => {
    const text = "http://qa:p%40ss@127.0.0.1:1/?access_token=ZX98765";
    expect(redactSecrets(text)).toBe("http://***@127.0.0.1:1/?access_token=***");
  });

  it("uses process env when no env is supplied", () => {
    const previous = process.env.GITHUB_TOKEN;
    process.env.GITHUB_TOKEN = "process-token-fixture";
    try {
      expect(collectEnvSecrets()).toContain("process-token-fixture");
      expect(redactSecrets("failed with process-token-fixture")).toBe("failed with ***");
    } finally {
      if (previous === undefined) {
        delete process.env.GITHUB_TOKEN;
      } else {
        process.env.GITHUB_TOKEN = previous;
      }
    }
  });
});
