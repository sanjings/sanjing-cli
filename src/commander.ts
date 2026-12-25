/**
 * Commander 配置：定义子命令、全局选项，以及把 argv 解析成程序内部用的 CliAction。
 *
 * 这里刻意不用「单一命令 + 大量 optional」，而是按子命令拆分，
 * 这样 help 文案更清晰，也方便以后加 `doctor`、`upgrade` 之类子命令。
 *
 * `template` 是一组子命令（list / add / remove / registry ...），
 * 解析结果统一收敛到 CliAction，真正的 IO 在 template-commands.ts 里做。
 */
import chalk from "chalk";
import { Command } from "commander";

import { CLI_BIN_NAME, VERSION } from "./config.js";
import { redactSecrets } from "./utils/auth.js";

/** `init` 子命令上挂载的 flag；commander 解析后会注入 action 的第二个参数 */
export interface InitOptions {
  force?: boolean;
  template?: string;
  /** `--git`：模板改走 `git clone --depth=1`。 */
  cloneWithGit?: boolean;
  /** `--no-git`：创建后跳过 `git init`。 */
  skipGitInit?: boolean;
  /** `--install`：创建后用项目自身的包管理器安装依赖。 */
  install?: boolean;
  /** `--dry-run`：只输出执行计划，不下载、不落盘。 */
  dryRun?: boolean;
  /** `--ref`：显式指定模板分支/标签，覆盖模板源里自带的 `#ref`。 */
  ref?: string;
  /** `--json`：以 JSON 输出（dry-run 等场景）。 */
  json?: boolean;
}

/** `template add` 的可选项 */
export interface TemplateAddOptions {
  description?: string;
  tags?: string[];
}

/**
 * 解析结果：只表达用户意图，不做任何文件系统或网络操作。
 * - list / template-list：只读展示模板清单。
 * - init：要在 cwd 下建目录、下载模板。
 * - template-* / registry-*：维护本机配置与远端清单缓存。
 */
export type CliAction =
  | { type: "list"; json?: boolean }
  | { type: "doctor"; json?: boolean }
  | { type: "init"; projectName?: string; options: InitOptions }
  | { type: "template-list"; json?: boolean }
  | { type: "template-check"; name?: string; json?: boolean }
  | { type: "template-add"; name: string; source: string; options: TemplateAddOptions }
  | { type: "template-remove"; name: string }
  | { type: "registry-set"; url: string }
  | { type: "registry-show" }
  | { type: "registry-reset" }
  | { type: "registry-sync" };

/**
 * 把 process.argv 转成 CliAction。
 *
 * 实现要点：
 * 1. `action` 变量由各个子命令的 `.action()` 回调赋值；parseAsync 结束时要么已赋值，要么用户输入不合法。
 * 2. argv 为空时先手动 outputHelp 再抛错：这样「无参运行」和「打错子命令」的表现区分开。
 * 3. `command:*` 捕获未知子命令：operands 是 commander 拆出来的 token，用它打印比读 program.args 稳。
 * 4. 解析完成后若 `process.exitCode` 已被设为非 0（未知命令场景），不再纠结 action，直接抛 Invalid command。
 */
export async function parseCli(): Promise<CliAction> {
  const program = new Command();
  /** 由具体子命令的 action 填充；parse 结束时若为 undefined 说明用户没触发任何子命令 */
  let action: CliAction | undefined;

  program
    .name(CLI_BIN_NAME)
    .version(`v${VERSION}`, "-v, --version", "display version number")
    .description("A simple frontend scaffolding tool")
    .on("--help", () => {
      console.log(`\r\nRun ${chalk.cyan(`${CLI_BIN_NAME} <command> --help`)} for detailed usage of given command\r\n`);
    });

  /** 子命令的 help / 参数错误也统一走脱敏输出，避免用户误传带凭据的 URL 被原样打印。 */
  program.configureOutput({
    writeOut: (str) => process.stdout.write(redactSecrets(str)),
    writeErr: (str) => process.stderr.write(redactSecrets(str)),
  });

  program.on("command:*", (operands: string[]) => {
    console.error(chalk.red(redactSecrets(`Invalid command: ${operands.join(" ") || "<unknown>"}`)));
    console.log(`See ${chalk.cyan(`${CLI_BIN_NAME} --help`)} for available commands.`);
    process.exitCode = 1;
  });

  program
    .command("list")
    .description("list all available templates")
    .option("--json", "output templates as JSON")
    .action((opts: { json?: boolean }) => {
      action = { type: "list", json: opts.json };
    });

  program
    .command("doctor")
    .description("check Node.js, package managers, git, config and template registry")
    .option("--json", "output doctor report as JSON")
    .action((opts: { json?: boolean }) => {
      action = { type: "doctor", json: opts.json };
    });

  program
    .command("init [project-name]")
    .description("create a new project")
    .option("-f, --force", "overwrite target directory if it exists")
    .option("-t, --template <spec>", "template name, owner/repo[#ref], provider:src, or local path")
    .option("--git", "clone the template with git instead of downloading a tarball")
    .option("--no-git", "skip git init in the new project")
    .option("--install", "install dependencies after creating the project")
    .option("--dry-run", "print the execution plan without downloading or writing files")
    .option("--ref <ref>", "override the template branch or tag")
    .option("--json", "output the execution plan as JSON (with --dry-run)")
    .action((projectName: string | undefined, opts: InitOptions) => {
      /**
       * commander 把 `--no-git` 也解析进 `git` 字段，两个 flag 无法各自表达；
       * 这里按原始 argv 判定，允许 `--git --no-git`（克隆后不重新初始化）同时出现。
       */
      const argv = process.argv.slice(2);
      action = {
        type: "init",
        projectName: projectName?.trim() || undefined,
        options: {
          force: opts.force,
          template: opts.template,
          cloneWithGit: argv.includes("--git"),
          skipGitInit: argv.includes("--no-git"),
          install: opts.install,
          dryRun: opts.dryRun,
          ref: opts.ref?.trim() || undefined,
          json: opts.json,
        },
      };
    });

  const templateCommand = program
    .command("template")
    .description("manage templates and the remote template registry")
    .action(() => {
      templateCommand.outputHelp();
    });

  templateCommand
    .command("list")
    .description("list templates with their source (local / registry / built-in)")
    .option("--json", "output templates as JSON")
    .action((opts: { json?: boolean }) => {
      action = { type: "template-list", json: opts.json };
    });

  templateCommand
    .command("check [name]")
    .description("check a template source, local template directory, or the whole registry")
    .option("--json", "output check results as JSON")
    .action((name: string | undefined, opts: { json?: boolean }) => {
      action = { type: "template-check", name: name?.trim() || undefined, json: opts.json };
    });

  templateCommand
    .command("add <name> <source>")
    .description("add or update a local template")
    .option("-d, --description <text>", "template description")
    .option("-T, --tags <tags>", "comma-separated tags, e.g. vue,admin")
    .action((name: string, source: string, opts: { description?: string; tags?: string }) => {
      const trimmedName = name?.trim();
      const trimmedSource = source?.trim();
      if (!trimmedName || !trimmedSource) {
        console.error(chalk.red("Error: template name and source are required"));
        process.exitCode = 1;
        return;
      }
      action = {
        type: "template-add",
        name: trimmedName,
        source: trimmedSource,
        options: { description: opts.description?.trim(), tags: parseTags(opts.tags) },
      };
    });

  templateCommand
    .command("remove <name>")
    .description("remove a local template")
    .action((name: string) => {
      if (!name?.trim()) {
        console.error(chalk.red("Error: template name is required"));
        process.exitCode = 1;
        return;
      }
      action = { type: "template-remove", name: name.trim() };
    });

  const registryCommand = templateCommand
    .command("registry")
    .description("manage the remote template registry JSON")
    .action(() => {
      registryCommand.outputHelp();
    });

  registryCommand
    .command("set <url>")
    .description("set the remote registry URL")
    .action((url: string) => {
      action = { type: "registry-set", url: url.trim() };
    });

  registryCommand
    .command("show")
    .description("show the registry URL and cache status")
    .action(() => {
      action = { type: "registry-show" };
    });

  registryCommand
    .command("reset")
    .description("clear the registry URL and cached templates")
    .action(() => {
      action = { type: "registry-reset" };
    });

  registryCommand
    .command("sync")
    .description("download the registry JSON and refresh the local cache")
    .action(() => {
      action = { type: "registry-sync" };
    });

  const argv = process.argv.slice(2);
  if (argv.length === 0) {
    program.outputHelp();
    throw new Error("No command provided");
  }

  await program.parseAsync(process.argv);

  if (process.exitCode && process.exitCode !== 0) {
    throw new Error("Invalid command");
  }

  if (!action) {
    throw new Error("No command provided");
  }

  return action;
}

/** `--tags a,b` → `["a", "b"]`；空串或全空项视为没传。 */
function parseTags(raw?: string): string[] | undefined {
  if (!raw) return undefined;
  const tags = raw
    .split(",")
    .map((tag) => tag.trim())
    .filter(Boolean);
  return tags.length ? tags : undefined;
}
