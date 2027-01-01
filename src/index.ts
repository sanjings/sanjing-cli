import { parseCli, type CliAction } from "./commander.js";
import { redactSecrets } from "./utils/auth.js";
import { c, pkgForNotifier, SYM } from "./utils/shared.js";

const SILENT = new Set(["No command provided", "Invalid command", "User cancelled"]);
function scheduleUpdateCheck(action: CliAction): void {
  if (
    ("json" in action && action.json) ||
    (action.type === "init" && action.options.offline === true) ||
    !process.stdout.isTTY ||
    process.env.NO_UPDATE_NOTIFIER ||
    process.env.CI
  )
    return;
  setImmediate(() => {
    void import("update-notifier")
      .then(({ default: u }) => u({ pkg: pkgForNotifier }).notify({ isGlobal: true }))
      .catch(() => {});
  });
}
export async function init(): Promise<void> {
  try {
    const action = await parseCli();
    scheduleUpdateCheck(action);
    if (action.type === "init")
      return await (await import("./create.js")).createProject(action.projectName, action.options);
    if (action.type === "doctor") {
      if (!(await (await import("./utils/doctor.js")).runDoctorCommand(undefined, action.json === true)).ok)
        process.exitCode = 1;
      return;
    }
    await (await import("./template-commands.js")).runTemplateAction(action);
  } catch (error) {
    if (error instanceof Error) {
      if (SILENT.has(error.message)) return;
      console.error(c("red", `\n${SYM.err} ${redactSecrets(error.message)}`));
    }
    process.exit(1);
  }
}
