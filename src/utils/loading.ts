import { redactSecrets } from "./auth.js";
import { c, describeError } from "./shared.js";

export async function loadingFn<T extends unknown[] = unknown[], R = unknown>(
  fn: (...args: T) => Promise<R>,
  message = "Loading...",
  ...args: T
): Promise<R> {
  const spinner = process.stderr.isTTY && !process.env.CI ? (await import("ora")).default(message).start() : undefined;
  try {
    const result = await fn(...args);
    spinner?.succeed();
    return result;
  } catch (error) {
    spinner?.fail();
    console.log(`${c("red", "Failed:")} ${redactSecrets(describeError(error))}`);
    throw error;
  }
}
