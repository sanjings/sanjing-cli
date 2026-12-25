/**
 * 业务入口模块：导出 init() 供 CLI 引导层（src/cli.ts）和测试调用。
 *
 * 本模块导入时无副作用；进程级监听与顶层启动在 src/cli.ts，由 bin/cmd 加载编译后的 dist/cli.js。
 * 启动顺序：parseCli 解析子命令 → list / template 等只访问配置或打印清单；init 则动态加载 createProject。
 * update-notifier 延后到 setImmediate，避免拖慢 list / -v 等轻量路径。
 */
import chalk from "chalk";
import symbol from "log-symbols";

import { parseCli } from "./commander.js";
import { redactSecrets } from "./utils/auth.js";

/**
 * 全局安装时提示升级；isGlobal 避免在本地开发仓库里误提示。
 * 动态 import + setImmediate：不阻塞当前命令的主路径。
 */
function scheduleUpdateCheck(): void {
  setImmediate(() => {
    void import("./config.js")
      .then(async ({ pkgForNotifier }) => {
        const { default: updateNotifier } = await import("update-notifier");
        updateNotifier({ pkg: pkgForNotifier }).notify({ isGlobal: true });
      })
      .catch(() => {
        /* notifier 失败不影响业务 */
      });
  });
}

/**
 * 业务入口（也可被其它模块 import 做集成测试）。
 *
 * 错误约定（与 parseCli / prompt / createProject 对齐）：
 * - `No command provided`：用户没带任何参数，上面已经 outputHelp，不算失败，exit 0。
 * - `Invalid command`：commander 已把说明打到 stderr，这里也不重复打红字，exit 由 parseCli 里设的 exitCode 决定。
 * - `User cancelled`：交互（@clack/prompts）被 Ctrl+C 中断，安静退出。
 * 其它 Error：视为真正的失败，打印红字后 `process.exit(1)`。
 */
export async function init(): Promise<void> {
  try {
    const action = await parseCli();
    scheduleUpdateCheck();

    if (action.type === "init") {
      const { createProject } = await import("./create.js");
      await createProject(action.projectName, action.options);
      return;
    }

    if (action.type === "doctor") {
      const { runDoctorCommand } = await import("./doctor-command.js");
      const report = await runDoctorCommand(undefined, action.json === true);
      if (!report.ok) {
        process.exitCode = 1;
      }
      return;
    }

    const { runTemplateAction } = await import("./template-commands.js");
    await runTemplateAction(action);
  } catch (error) {
    if (error instanceof Error) {
      const message = error.message;
      if (message === "No command provided" || message === "Invalid command" || message === "User cancelled") {
        return;
      }
      console.error(chalk.red(`\n${symbol.error} ${redactSecrets(message)}`));
    }
    process.exit(1);
  }
}
