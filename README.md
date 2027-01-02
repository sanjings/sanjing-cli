# sanjing-cli

[![CI](https://github.com/sanjings/sanjing-cli/actions/workflows/ci.yml/badge.svg)](https://github.com/sanjings/sanjing-cli/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/sanjing-cli)](https://www.npmjs.com/package/sanjing-cli)

简易前端脚手架：从内置模板或任意 Git 仓库拉取代码，生成可运行的项目目录。

## 当前状态

最新版本为 **v1.3.1**（2027-01-02），变更记在 [CHANGELOG.md](CHANGELOG.md)。该版本已在 GitHub 发布 tag 与 Release，但尚未发布到 npm；npm registry 仍为 **1.1.0**。`pnpm add -g sanjing-cli` 与 `npm i -g sanjing-cli` 装到的也是这个已发布版本。

- **暂不推 npm**。当前不执行 `npm publish`；npm 上仍是 **1.1.0**。如需使用 v1.3.1，可从源码/tag 构建全局安装：
  ```bash
  git clone https://github.com/sanjings/sanjing-cli.git
  cd sanjing-cli && git checkout v1.3.1
  pnpm install && pnpm run build && pnpm link --global
  ```
- **内置预设模板**为公开开源的 `vue3-element-admin`。私有模板仅通过本机自定义配置（`template add`）或外置清单（`template registry`）接入，不内置、不切换到私有仓库（例如 `vue3-admin-starter`、`uniapp-starter`）。

## 环境要求

- Node.js **22+**
- 包管理推荐使用 **pnpm**（本仓库已通过 `only-allow` 锁定）

## 安装（使用者）

```bash
pnpm add -g sanjing-cli
# 或
npm i -g sanjing-cli
```

全局命令：`s-cli`（与 `sanjing-cli` 等价）。

## 常用命令

```bash
# 版本
s-cli -v

# 环境体检：Node / 包管理器 / git / 配置 / 缓存 / 远端清单
s-cli doctor
s-cli doctor --json

# 列出全部可用模板（内置 + 远端清单 + 本地自定义）
s-cli list
s-cli list --json

# 交互式创建（会询问模板）
s-cli init my-app

# 指定模板（内置 id、GitHub `owner/repo`，或 giget 支持的 `provider:src`）
s-cli init my-app -t vue3-element-admin

# 覆盖已存在目录：不加 -f 会先询问；加 -f 直接替换后重建
s-cli init my-app -f
s-cli init my-app -t vue3-element-admin -f

# 使用本机目录作为模板
s-cli init my-app -t ./my-local-template

# 省略项目名：交互式输入（Ctrl+C 取消，退出码 0）
s-cli init

# 私有仓库 / 内网 Git：走 git clone，复用本机 SSH Key 或 Git 凭据
s-cli init my-app -t git@example.com:org/private-template.git --git

# 创建后跳过 git init，并自动安装依赖
s-cli init my-app --no-git --install

# 仅输出执行计划，不下载、不落盘（可配 --json 输出计划 JSON）
s-cli init my-app --dry-run
s-cli init my-app --dry-run --json

# 覆盖远端模板自带的 #ref
s-cli init my-app -t github:acme/acme-vue --ref v2

# 基于本地已校验的 giget 缓存离线初始化（不联网）
s-cli init my-app -t github:acme/acme-vue --offline

# JSON 输出（stdout 纯 JSON，警告写入 stderr）
s-cli template list --json
s-cli template check vue3-element-admin --json
```

### `init` 参数说明

- **`<project-name>`**：生成目录名，同时会校验 **npm 包名**规则，并写入 `package.json` 的 `name`。省略时交互式输入。
- **`-f, --force`**：目标目录已存在时不再询问，直接覆盖。
- **`-t, --template <spec>`**：模板来源。可以是模板名（内置、远端清单或本地自定义）、形如 `owner/repo` 的 GitHub 简写、`gitlab:` 等显式前缀，或 `./`、绝对路径给出的本地文件夹。
- **`--git`**：改用 `git clone --depth=1` 拉取模板（模板清单里写 `protocol: "git"` 效果相同），拉取后清掉 `.git` 再按需重新初始化。
- **`--no-git`**：创建后跳过 `git init`。
- **`--install`**：创建后用模板 `package.json` 里声明的包管理器安装依赖。
- **`--dry-run`**：仅输出执行计划（目录名校验、模板解析结果、目标目录与覆盖状态、下载通道、包管理器），不联网刷新模板清单、不下载模板、不写入目标目录；可配合 `--json` 输出计划 JSON。
- **`--ref <ref>`**：仅用于远端模板，显式覆盖模板源里自带的 `#ref`；校验并拒绝空白、控制字符、`#`、`?` 以及以 `-` 开头的非法值。
- **`--offline`**：基于本地已校验的 giget 缓存离线初始化，不联网；不能与 `--git` 或 `--install` 组合；托管源前缀（如 `github:` 与 `gh:`）需与在线缓存时一致。
- **`--json`**：输出 JSON（`list`、`template list`、`doctor`、`template check`、`init --dry-run` 均支持）。
- **非交互保护**：非交互环境下目标目录已存在且未传 `-f/--force` 时直接失败退出。

私有仓库走 giget 通道时可以透传 `GIGET_AUTH` / `GITHUB_TOKEN` / `GITLAB_TOKEN`，Token 不会出现在日志与报错里。创建完成后会尝试在目录内执行 `git init`（未安装 git 则静默跳过）；末尾的安装与启动提示会根据生成目录里 `package.json` 的 `packageManager` 与 `scripts`（`dev` > `serve` > `start`）生成。

### 环境体检（`doctor`）

`s-cli doctor` 逐项检查 Node.js 版本（`>=22.0.0`）、可用的包管理器（`pnpm` / `yarn` / `npm`）、`git`、本机配置与缓存以及已配置的远端模板清单，每项给出 `PASS` / `WARN` / `FAIL` 状态和修复建议；存在阻塞性项（如 Node 版本过低、配置损坏、无可用包管理器）时退出码非 0。支持 `--json` 输出结构化结果。

## 模板管理

内置模板之外，可以维护本机自定义模板与远端模板清单。配置保存在跨平台用户配置目录（Windows 为 `%APPDATA%/sanjing-cli`，macOS / Linux 为 `~/.sanjing-cli`），可用 `SANJING_CLI_CONFIG_DIR` 指定其它目录。

```bash
# 查看全部可用模板（内置 + 远端清单 + 本地自定义，并标注来源与 tags）
s-cli template list      # 与 s-cli list 等价

# 检查本地模板目录或远端模板来源（省略名称时检查本机自定义模板与远端清单连通性）
s-cli template check [name]
s-cli template check vue3-element-admin --json

# 本地自定义模板；与内置同名时会覆盖内置
s-cli template add my-tpl github:acme/my-tpl#main --description "团队模板" --tags vue,admin
s-cli template remove my-tpl

# 远端模板清单
s-cli template registry set https://example.com/templates.json
s-cli template registry show
s-cli template registry sync
s-cli template registry reset
```

远端清单 JSON 结构如下；`sync` 成功后会写入本机缓存，供离线时回退：

```json
{
  "templates": [
    {
      "name": "acme-vue",
      "source": "github:acme/acme-vue#v2",
      "description": "Acme Vue template",
      "tags": ["vue", "acme"],
      "protocol": "github"
    }
  ]
}
```

- `source` 的写法和 `-t` 一致：`github:owner/repo[#ref]`、`gitlab:` 等 provider 前缀，或本地目录路径。
- 同名模板优先级：本地自定义 > 远端清单 > 内置。
- 环境变量 `SANJING_CLI_REGISTRY` 可直接指定清单地址，优先于配置文件。
- 清单拉取失败、超时或格式不合法时会给出提示，并回退到本机缓存与内置模板，不影响 `list` / `init`。

## 本地开发本仓库

```bash
pnpm install
pnpm run build
pnpm run cli -- list
```

`pnpm run cli` 跑编译产物，`--` 后面接和全局命令一样的参数。改 TypeScript 时另开终端执行 `pnpm run dev`（`tsc -w`）。全局联调（先 `build` 再 `pnpm link --global`，以及 Windows 上 `global-bin-dir` 为空时怎么配）见 [本地调试](docs/local-dev.md)。

持续集成仍由 [`.github/workflows/ci.yml`](.github/workflows/ci.yml) 在 push / PR 上跑 `lint` + `build` + `test`。

## License

ISC
