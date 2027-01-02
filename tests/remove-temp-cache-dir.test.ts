/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/require-await */
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { removeTempCacheDir } from "../src/create.js";

describe("removeTempCacheDir", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("retries transient EBUSY then ENOTEMPTY and deletes on third attempt", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rmretry-"));
    dirs.push(dir);
    let calls = 0;
    const rmImpl = vi.fn(async (path: string, opts: any) => {
      calls += 1;
      if (calls === 1) {
        const err: any = new Error("busy");
        err.code = "EBUSY";
        throw err;
      }
      if (calls === 2) {
        const err: any = new Error("not empty");
        err.code = "ENOTEMPTY";
        throw err;
      }
      rmSync(path, opts);
    });
    await removeTempCacheDir(dir, rmImpl as any);
    expect(rmImpl).toHaveBeenCalledTimes(3);
    expect(existsSync(dir)).toBe(false);
  });

  it("returns without throwing on permanent EACCES", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rmeacces-"));
    dirs.push(dir);
    const rmImpl = vi.fn(async () => {
      const err: any = new Error("denied");
      err.code = "EACCES";
      throw err;
    });
    await expect(removeTempCacheDir(dir, rmImpl as any, { attempts: 3, delayMs: 1 })).resolves.toBeUndefined();
    expect(rmImpl).toHaveBeenCalledTimes(1);
  });

  it("returns without throwing when transient errors exceed the attempt limit", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rmoverflow-"));
    dirs.push(dir);
    const rmImpl = vi.fn(async () => {
      const err: any = new Error("busy");
      err.code = "EBUSY";
      throw err;
    });
    await expect(removeTempCacheDir(dir, rmImpl as any, { attempts: 2, delayMs: 1 })).resolves.toBeUndefined();
    expect(rmImpl).toHaveBeenCalledTimes(2);
  });
});
