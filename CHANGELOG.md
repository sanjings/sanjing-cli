# Changelog

本文件记录本项目值得关注的变更。

格式基于 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [语义化版本](https://semver.org/lang/zh-CN/)。

npm 上目前的版本是 **1.0.1**（2026-01-06）和 **1.1.0**（2026-05-05）；**1.2.0**（2026-12-17）、**1.3.0**（2026-12-25）与 **1.3.1**（2027-01-02）尚未发布到 npm。
这些版本均已打 git tag 并在 GitHub 发布 Release，仅尚未推送到 npm；文末链接指向对应 tag/提交。

## [Unreleased]

## [1.3.1] - 2027-01-02

1.3.1 已在 GitHub 发布 tag 与 Release，但尚未发布到 npm（npm 上仍是 **1.1.0**）。

### Added

- `init --offline`：基于本地已校验的 giget 缓存离线初始化，不联网；托管源前缀（如 `github:` 与 `gh:`）需与在线缓存时一致；不能与 `--git` 或 `--install` 组合（[#22](https://github.com/sanjings/sanjing-cli/pull/22)）。
- `init` 非交互保护：非交互环境下目标目录已存在且未传 `-f/--force` 时直接失败退出（[#22](https://github.com/sanjings/sanjing-cli/pull/22)）。
- 离线缓存校验与失败恢复：校验 giget 缓存条目的来源身份与完整性，缓存缺失/歧义/不可映射时给出明确错误并保留原目录；中断时串行化清理并保留备份（[#22](https://github.com/sanjings/sanjing-cli/pull/22)）。

### Changed

- CLI 迁移到 Node 22 原生参数解析与 I/O 原语，核心体积减半；CI 运行在 Node 24，要求 Node.js >= 22（[#19](https://github.com/sanjings/sanjing-cli/pull/19)、[#20](https://github.com/sanjings/sanjing-cli/pull/20)）。
- 内置模板仅保留公开开源的 `vue3-element-admin`；移除已失效的 `vue2-element` 与 `uni-ts`（[#23](https://github.com/sanjings/sanjing-cli/pull/23)）。

### Fixed

- 离线缓存脱敏与保留备份报告准确性：统一离线缓存的脱敏输出，并准确报告保留的备份目录（[#22](https://github.com/sanjings/sanjing-cli/pull/22)）。
- `doctor` 版本检查要求 Node.js >= 22（[#19](https://github.com/sanjings/sanjing-cli/pull/19)）。

### Removed

- 移除内置模板 `vue2-element` 与 `uni-ts`（上游已不可用）（[#23](https://github.com/sanjings/sanjing-cli/pull/23)）。

## [1.3.0] - 2026-12-25

1.3.0 已在 GitHub 发布 tag 与 Release，但尚未发布到 npm（npm 上仍是 **1.1.0**）。

### Added

- `init --dry-run`：仅输出执行计划（目录名校验、模板解析结果、目标目录与覆盖状态、下载通道、包管理器），不联网刷新模板清单、不下载模板、不写入目标目录，可配合 `--json` 输出计划 JSON（[#18](https://github.com/sanjings/sanjing-cli/pull/18)）。
- `list`、`template list`、`doctor` 支持 `--json`：输出结构稳定并统一脱敏的 JSON；`list` / `template list` 在 `--json` 下将警告写到 stderr，保证 stdout 可直接解析（[#18](https://github.com/sanjings/sanjing-cli/pull/18)）。
- 新增 `template check [name]`：指定名称时检查本地模板目录（目录是否存在、`package.json` 是否为合法对象）或远端模板来源能否解析；省略名称时检查本机自定义模板与远端清单连通性；支持 `--json`，存在 FAIL 项时退出码非 0（[#18](https://github.com/sanjings/sanjing-cli/pull/18)）。
- `init` 新增 `--ref <ref>`：仅用于远端模板，显式覆盖模板源里自带的 `#ref`；校验并拒绝空白、控制字符、`#`、`?` 以及以 `-` 开头的非法值（[#18](https://github.com/sanjings/sanjing-cli/pull/18)）。
- 补充 `init --dry-run`、`--json` 输出、`template check` 与 `--ref` 的单元测试及双入口 CLI 子进程冒烟测试（[#18](https://github.com/sanjings/sanjing-cli/pull/18)）。

### Changed

- 统一脱敏调用参数：模板与 registry 命令输出、`list` / `template list` 的 JSON 与警告、`doctor --json`、`init` 的 dry-run 计划、包名校验提示与拉取报错，均同时传入 `collectEnvSecrets(process.env)` 与环境变量做脱敏，避免环境 Token 出现在终端输出中（[#18](https://github.com/sanjings/sanjing-cli/pull/18)）。

## [1.2.0] - 2026-12-17

### Added

- 为占位符渲染、命令行解析和本地模板复制补充单元测试（[#1](https://github.com/sanjings/sanjing-cli/pull/1)）。
- 新增本变更记录，并在 README 中链到此文件（[#4](https://github.com/sanjings/sanjing-cli/issues/4)）。
- 仓库根目录增加 ISC `LICENSE`，与 `package.json` 的 `license` 一致（[#5](https://github.com/sanjings/sanjing-cli/issues/5)）。
- 增加 [本地调试](docs/local-dev.md)：日常 `build` / `cli` / `dev` / `test` / `lint`、`pnpm link --global`（含 Windows 上 `global-bin-dir` 为空时的配置），以及用本地构建试跑 `s-cli` / `sanjing-cli`。README 只留短入口（[#6](https://github.com/sanjings/sanjing-cli/issues/6)）。
- 支持本地自定义模板与远端 JSON 模板清单：新增 `template list/add/remove` 与 `template registry set|show|reset|sync` 子命令；同名模板优先级为 本地 > 远端 > 内置，远端清单带 schema 校验、超时、本地缓存与失败回退，并支持 `SANJING_CLI_CONFIG_DIR` 与 `SANJING_CLI_REGISTRY` 环境变量覆盖（[#13](https://github.com/sanjings/sanjing-cli/issues/13)）。
- 私有仓库模板拉取鉴权：按 `GIGET_AUTH` > 平台 Token（`GITHUB_TOKEN` / `GITLAB_TOKEN`）解析凭据；新增 `--git` git clone 通道（支持 `github:` / `gitlab:` / `bitbucket:`、ssh/https/本地路径与 `#ref`）、`--no-git`、`--install` 以及省略项目名时的交互输入（[#14](https://github.com/sanjings/sanjing-cli/issues/14)）。
- 新增 `s-cli doctor` 环境与模板源体检：检查 Node.js、可用包管理器、git、本机配置与缓存、远端清单连通性与 schema，输出 `PASS` / `WARN` / `FAIL`，存在阻塞项时退出码非 0（[#15](https://github.com/sanjings/sanjing-cli/issues/15)）。
- 新增 `createProject` 集成测试与基于编译产物的双入口 CLI 子进程冒烟测试（覆盖 `bin/cmd` 与 `dist/cli.js` 的本地模板创建、占位符渲染、`package.json` 改写、覆盖取消/失败回滚、`template` 与 `doctor` 子命令），并补充 `src/index.ts` 导入无副作用测试（[#16](https://github.com/sanjings/sanjing-cli/issues/16)）。
- `package.json` 补充 `repository`、`homepage`、`bugs` 元数据（[#16](https://github.com/sanjings/sanjing-cli/issues/16)）。

### Changed

- 加快冷启动：`update-notifier` 改到 `setImmediate` 中动态加载；`create` 与 `giget` 按需引入，使 `list` 和 `-v` 不再带上这些依赖（[#1](https://github.com/sanjings/sanjing-cli/pull/1)）。
- 占位符渲染改为并行读写，目录遍历也并行。文本类型增加 `.txt`、`.toml`、`.svg`、`.xml`，并纳入 `.env*`、`.gitignore`、`.npmrc`、`.editorconfig`、`.prettierignore`、`.prettierrc`（[#1](https://github.com/sanjings/sanjing-cli/pull/1)）。
- 从本地目录复制模板时跳过 `node_modules`、`.git`、`dist`、`build`、`coverage`（[#1](https://github.com/sanjings/sanjing-cli/pull/1)）。
- README 增加 CI 与 npm 徽章，并写明 `main` 相对 npm **1.1.0** 仍有未发版变更、本周期不推 npm、内置模板不刷新（[#8](https://github.com/sanjings/sanjing-cli/pull/8)）。
- `init` 交互从 `inquirer@8` 迁移到 `@clack/prompts`，Ctrl+C / ESC 取消统一安静退出（[#12](https://github.com/sanjings/sanjing-cli/issues/12)）。
- CLI 入口解耦：进程级监听与顶层启动移到 `src/cli.ts`，`bin/cmd` 与 `cli` 脚本改为加载 `dist/cli.js`，`src/index.ts` 仅导出 `init()` 且导入无副作用（[#16](https://github.com/sanjings/sanjing-cli/issues/16)）。
- GitHub Actions CI 矩阵扩展为 `ubuntu-latest` / `macos-latest` / `windows-latest` × Node 20/22，`lint` / `build` / `test` 拆分为独立步骤（[#16](https://github.com/sanjings/sanjing-cli/issues/16)）。

### Fixed

- CI 的 `pnpm/action-setup` 不再写死 `version: 9`，只读取 `package.json` 的 `packageManager`（`pnpm@9.15.0`）。此前 Node 20 与 Node 22 会在安装 pnpm 时因版本冲突失败（[#7](https://github.com/sanjings/sanjing-cli/pull/7)）。
- `init` 目标目录已存在时不再提前删除旧目录：模板先复制到同级临时目录，占位符渲染与 `package.json` 改写成功后再原子替换，失败或取消只清理临时目录并保留旧目录（[#12](https://github.com/sanjings/sanjing-cli/issues/12)）。
- 测试中 `file://` 模板地址改用 `pathToFileURL` 构造，兼容 Windows 路径（[#16](https://github.com/sanjings/sanjing-cli/issues/16)）。
- 统一并加固终端输出脱敏：模板与 registry 命令输出、`list` / `template list`、配置/清单警告与错误信息均经公共 `redactSecrets` 处理；收集 `GIGET_AUTH` 及 `*_TOKEN` / `*_PASSWORD` / `*_SECRET` / `*_API_KEY` 等环境 Token，遮盖 URL userinfo 与敏感查询参数，参数名先按 URL 语义解码再归一化匹配（覆盖 `access%5Ftoken`、`access-token`、`accessToken` 等写法），并处理含 `@` 密码与含 `)` 参数值等边界（[#17](https://github.com/sanjings/sanjing-cli/pull/17)）。

## [1.1.0] - 2026-05-05

对应提交 [`24e2d5e`](https://github.com/sanjings/sanjing-cli/commit/24e2d5eb33410656229d7e1490021f8c678094f9)。相对已发布的 **1.0.1**：

### Added

- `list` 子命令，列出内置模板。
- `init` 的 `-t, --template <spec>`：内置名称或仓库名、`owner/repo`（可带 `#ref`）、带协议前缀的 giget 源（例如 `gitlab:org/repo`），或以 `./`、绝对路径给出的本地目录。
- 模板占位符替换（`{{projectName}}` 等）。
- 用 `validate-npm-package-name` 按新包名规则校验项目名，并写入生成目录里 `package.json` 的 `name`。
- 生成完成后尝试 `git init`；失败则跳过。
- 按当前包管理器提示安装命令和 `dev` 命令（识别 `pnpm`、`yarn`，其余回落到 `npm`）。
- 全局安装时用 `update-notifier` 检查 npm 上是否有新版本。
- 仓库改用 pnpm（`packageManager` 为 `pnpm@9.15.0`），并加入 ESLint、Prettier、Vitest，以及在 Node 20 与 Node 22 上运行 lint、build、test 的 GitHub Actions。

### Changed

- 远程模板下载由 `download-git-repo` 改为 `giget`。
- 运行要求改为 Node.js 20 及以上。
- 目标目录已存在时，不加 `-f` 会询问是否覆盖；加上 `-f, --force` 则直接删除后重建。
- 短选项 `-t` 改为 `--template`，用来指定模板来源。

## [1.0.1] - 2026-01-06

npm 记录的 `gitHead` 是 [`188643b`](https://github.com/sanjings/sanjing-cli/commit/188643b099b54b66f525f65d4a7f8bf92dd01d71)。该提交的 `package.json` 把 `version` 写成了 `1.1.0`，发布到 registry 的版本号是 **1.0.1**；依赖与 `engines`（Node.js 18+、`download-git-repo`）与该提交一致。

### Added

- `init <project-name>`：交互选择内置模板后，用 `download-git-repo` 拉取 `github:sanjings/<repo>`。
- 内置模板为 `vue2-element`（`vue2-template`）、`vue3-element-admin`、`uni-ts`（`uni-vscode-ts-template`）。
- `-f, --force`：目标目录已存在时询问是否覆盖；未加 `-f` 则报错退出。
- `-v, --version` 显示版本。

### Changed

- 声明运行要求为 Node.js 18 及以上。
- 项目名若包含 `<>:"/\|?*` 或控制字符，则拒绝创建。

[Unreleased]: https://github.com/sanjings/sanjing-cli/compare/v1.3.1...HEAD
[1.3.1]: https://github.com/sanjings/sanjing-cli/compare/v1.3.0...v1.3.1
[1.3.0]: https://github.com/sanjings/sanjing-cli/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/sanjings/sanjing-cli/compare/24e2d5eb33410656229d7e1490021f8c678094f9...v1.2.0
[1.1.0]: https://github.com/sanjings/sanjing-cli/compare/188643b099b54b66f525f65d4a7f8bf92dd01d71...24e2d5eb33410656229d7e1490021f8c678094f9
[1.0.1]: https://github.com/sanjings/sanjing-cli/commit/188643b099b54b66f525f65d4a7f8bf92dd01d71
