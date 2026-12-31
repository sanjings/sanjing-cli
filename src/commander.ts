import { parseArgs, type ParseArgsConfig } from "node:util";

import { redactSecrets } from "./utils/auth.js";
import { c, CLI_BIN_NAME, describeError, VERSION } from "./utils/shared.js";

export interface InitOptions {
  force?: boolean;
  template?: string;
  cloneWithGit?: boolean;
  skipGitInit?: boolean;
  install?: boolean;
  dryRun?: boolean;
  ref?: string;
  json?: boolean;
  offline?: boolean;
}
export type CliAction =
  | { type: "list" | "doctor" | "template-list"; json?: boolean }
  | { type: "init"; projectName?: string; options: InitOptions }
  | { type: "template-check"; name?: string; json?: boolean }
  | { type: "template-add"; name: string; source: string; options: { description?: string; tags?: string[] } }
  | { type: "template-remove"; name: string }
  | { type: "registry-set"; url: string }
  | { type: "registry-show" | "registry-reset" | "registry-sync" };

const HELP: Record<string, string> = {
  root: `Usage: ${CLI_BIN_NAME} [options] [command]\n\nA simple frontend scaffolding tool\n\nOptions:\n  -v, --version  display version number\n  -h, --help     display help for command\n\nCommands:\n  list [--json]                  list all available templates\n  doctor [--json]                check Node.js, package managers, git, config and registry\n  init [options] [project-name]  create a new project\n  template                       manage templates and the remote template registry`,
  init: `Usage: ${CLI_BIN_NAME} init [options] [project-name]\n\nOptions:\n  -f, --force            overwrite target directory\n  -t, --template <spec>  template name, owner/repo[#ref], provider:src, or local path\n  --git / --no-git       clone via git / skip git init\n  --install              install dependencies\n  --dry-run              print execution plan only\n  --ref <ref>            override template branch/tag\n  --offline              use only local and cached templates (no network access)\n  --json                 output JSON plan`,
  template: `Usage: ${CLI_BIN_NAME} template <list|check|add|remove|registry> [options]`,
  registry: `Usage: ${CLI_BIN_NAME} template registry <set <url>|show|reset|sync>`,
};
type OptDefs = NonNullable<ParseArgsConfig["options"]>;
const B = { type: "boolean" } as const;
const S = { type: "string" } as const;
const H: OptDefs = { help: { ...B, short: "h" } };
const J: OptDefs = { json: B, ...H };
const INIT_OPT: OptDefs = {
  force: { ...B, short: "f" },
  template: { ...S, short: "t" },
  git: B,
  "no-git": B,
  install: B,
  "dry-run": B,
  ref: S,
  offline: B,
  ...J,
};
const ADD_OPT: OptDefs = { description: { ...S, short: "d" }, tags: { ...S, short: "T" }, ...H };

function fail(msg: string, see = false): never {
  console.error(c("red", redactSecrets(msg)));
  if (see) console.log(`See ${c("cyan", `${CLI_BIN_NAME} --help`)} for available commands.`);
  process.exitCode = 1;
  throw new Error("Invalid command");
}
function showHelp(topic = "root"): never {
  console.log(HELP[topic] ?? HELP.root);
  if (topic === "root")
    console.log(`\r\nRun ${c("cyan", `${CLI_BIN_NAME} <command> --help`)} for detailed usage of given command\r\n`);
  throw new Error("No command provided");
}
function opts(args: string[], options: OptDefs, maxPos: number, cmd: string) {
  let res;
  try {
    res = parseArgs({ args, options, allowPositionals: true });
  } catch (e) {
    fail(describeError(e));
  }
  const v = res.values as Record<string, unknown>;
  if (v.help) showHelp(cmd.startsWith("template registry") ? "registry" : cmd.split(" ")[0]);
  if (res.positionals.length > maxPos) {
    const exp = maxPos ? `at most ${String(maxPos)}` : "0";
    fail(`error: too many arguments for '${cmd}'. Expected ${exp} but got ${String(res.positionals.length)}.`);
  }
  return { v, pos: res.positionals };
}
const b = (v: Record<string, unknown>, k: string): boolean | undefined =>
  typeof v[k] === "boolean" ? v[k] : undefined;
const s = (v: Record<string, unknown>, k: string): string | undefined => (typeof v[k] === "string" ? v[k] : undefined);

export async function parseCli(): Promise<CliAction> {
  await Promise.resolve();
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === "-h" || argv[0] === "--help") showHelp("root");
  if (argv[0] === "-v" || argv[0] === "--version") {
    console.log(`v${VERSION}`);
    throw new Error("No command provided");
  }
  const [cmd, ...rest] = argv;
  if (cmd === "list" || cmd === "doctor") return { type: cmd, json: b(opts(rest, J, 0, cmd).v, "json") };
  if (cmd === "init") {
    const { v, pos } = opts(rest, INIT_OPT, 1, "init");
    const options: InitOptions = {
      force: b(v, "force"),
      template: s(v, "template"),
      cloneWithGit: Boolean(v.git),
      skipGitInit: Boolean(v["no-git"]),
      install: b(v, "install"),
      dryRun: b(v, "dry-run"),
      ref: s(v, "ref"),
      json: b(v, "json"),
      offline: b(v, "offline"),
    };
    if (options.offline) {
      if (options.cloneWithGit)
        fail("Error: --offline cannot be combined with --git; git templates are not cached for offline use.");
      if (options.install)
        fail("Error: --offline cannot be combined with --install; dependency installation requires network access.");
    }
    return { type: "init", projectName: pos[0]?.trim() || undefined, options };
  }
  if (cmd === "template") {
    const [sub, ...sr] = rest;
    if (!sub || sub === "-h" || sub === "--help") showHelp("template");
    if (sub === "list") return { type: "template-list", json: b(opts(sr, J, 0, "template list").v, "json") };
    if (sub === "check") {
      const { v, pos } = opts(sr, J, 1, "template check");
      return { type: "template-check", name: pos[0]?.trim() || undefined, json: b(v, "json") };
    }
    if (sub === "add") {
      const { v, pos } = opts(sr, ADD_OPT, 2, "template add");
      const [name, source] = [pos[0]?.trim(), pos[1]?.trim()];
      if (!name || !source) fail("Error: template name and source are required");
      const tags = s(v, "tags")
        ?.split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      return {
        type: "template-add",
        name,
        source,
        options: { description: s(v, "description")?.trim(), tags: tags?.length ? tags : undefined },
      };
    }
    if (sub === "remove") {
      const name = opts(sr, H, 1, "template remove").pos[0]?.trim();
      if (!name) fail("Error: template name is required");
      return { type: "template-remove", name };
    }
    if (sub === "registry") {
      const [rs, ...rr] = sr;
      if (!rs || rs === "-h" || rs === "--help") showHelp("registry");
      if (rs === "set") {
        const url = opts(rr, H, 1, "template registry set").pos[0]?.trim();
        if (url === undefined) fail("Error: registry URL is required");
        return { type: "registry-set", url };
      }
      if (rs === "show" || rs === "reset" || rs === "sync") {
        opts(rr, H, 0, `template registry ${rs}`);
        return { type: `registry-${rs}` };
      }
    }
    fail(`Invalid command: template ${rest.join(" ")}`, true);
  }
  fail(`Invalid command: ${argv.join(" ")}`, true);
}
