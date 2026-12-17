/**
 * CLI 进程引导入口（bin/cmd 加载编译后的 dist/cli.js）。
 *
 * 所有进程级副作用集中在这里：全局未捕获异常兜底与顶层调用 init()。
 * 业务入口在 src/index.ts，导入它不会触发任何执行，方便测试与复用。
 */
import { format } from "node:util";

import chalk from "chalk";
import symbol from "log-symbols";

import { init } from "./index.js";
import { redactSecrets } from "./utils/auth.js";

process.on("unhandledRejection", (reason, promise) => {
  console.error(
    chalk.red(`\n${symbol.error} Unhandled Rejection at:`),
    redactSecrets(format(promise)),
    "reason:",
    redactSecrets(format(reason)),
  );
  process.exit(1);
});

process.on("uncaughtException", (err) => {
  console.error(chalk.red(`\n${symbol.error} Uncaught Exception:`), redactSecrets(format(err)));
  process.exit(1);
});

/** 顶层立刻执行；void 表示刻意忽略返回的 Promise（错误已在 init 内处理） */
void init();
