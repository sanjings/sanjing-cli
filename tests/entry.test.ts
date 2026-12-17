import { afterEach, describe, expect, it, vi } from "vitest";

describe("library entry (src/index.ts)", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("exports init without running the CLI or registering process hooks on import", async () => {
    const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    const rejectionListeners = process.listenerCount("unhandledRejection");
    const exceptionListeners = process.listenerCount("uncaughtException");

    const mod = await import("../src/index.js");
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 25);
    });

    expect(typeof mod.init).toBe("function");
    expect(process.listenerCount("unhandledRejection")).toBe(rejectionListeners);
    expect(process.listenerCount("uncaughtException")).toBe(exceptionListeners);
    expect(logSpy).not.toHaveBeenCalled();
    expect(errorSpy).not.toHaveBeenCalled();
  });
});
