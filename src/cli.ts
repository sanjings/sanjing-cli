import { format } from "node:util";

import { init } from "./index.js";
import { redactSecrets } from "./utils/auth.js";
import { c, SYM } from "./utils/shared.js";

const onFatal = (label: string, ...args: unknown[]): never => {
  console.error(c("red", `\n${SYM.err} ${label}:`), ...args.map((a) => redactSecrets(format(a))));
  process.exit(1);
};
process.on("unhandledRejection", (reason, promise) => onFatal("Unhandled Rejection at", promise, "reason:", reason));
process.on("uncaughtException", (err) => onFatal("Uncaught Exception", err));
void init();
