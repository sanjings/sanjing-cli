# 隐含不变量审计、反例与形式化证明

本文档记录对 `sanjing-cli` 全量源码进行的隐含不变量审计结果，包含两部分：

1. **审计中实测复现并已修复的 15 个反例**；
2. **8 条核心不变量的形式化规约、严格证明、前置假设与可执行检验映射**（对应 [tests/properties/invariants-model.test.ts](../tests/properties/invariants-model.test.ts) 与 [tests/properties/bug-history.prop.test.ts](../tests/properties/bug-history.prop.test.ts)）。

---

## 一、已实测复现并修复的反例清单（15 项）

| 编号                 | 级别                | 模块                                                               | 原隐含不变量                                                                               | 原代码最小复现反例                                                                                                                 | 修复方式                                                                                                                                                               | 回归验证                                                         |
| -------------------- | ------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| CE-1a                | 高危（安全）        | `src/utils/auth.ts`                                                | 长度 ≥ 4 的环境凭据全量脱敏                                                                | `env = { A_TOKEN: "abcd", B_TOKEN: "xxabcdyy" }` 处理 `"token=xxabcdyy"` 输出 `"token=xx***yy"`（短密钥先替换破坏长密钥匹配）      | 对去重后的长度 ≥ 4 凭据按长度降序编译单遍交替正则                                                                                                                      | `bug-history.prop.test.ts` (B5/B6/B7/CE-1)                       |
| CE-1b                | 高危（安全）        | `src/utils/auth.ts`                                                | 任意 URL 形式凭据均脱敏                                                                    | `redactSecrets("user:supersecret@example.com:org/repo.git")` 原样泄漏                                                              | 增加 `SCP_USERINFO_RE` 仅脱敏带 `:pass` 的 SCP 凭据，保留无密码 `git@host:path`                                                                                        | `bug-history.prop.test.ts` (B5/B6/B7/CE-1)                       |
| CE-1e-1              | 高危（安全）        | `src/create.ts`                                                    | `--dry-run --json` 出口零凭据泄漏                                                          | `init app -t https://u:SECRET@example.com/o/r --dry-run --json` 中 `plan.templateInput` 明文输出 `SECRET`                          | 经统一 `createRedactor` 脱敏 `plan` 全部字段                                                                                                                           | `bug-history.prop.test.ts` (B8a)                                 |
| CE-1e-2              | 高危（安全）        | `src/template-commands.ts`                                         | `template check` 出口零凭据泄漏                                                            | `template check https://u:SECRET@example.com/o/r --json` 中 `check.label` 明文输出 `SECRET`                                        | `push()` 统一脱敏 `label` 与 `detail`                                                                                                                                  | `bug-history.prop.test.ts` (B9)                                  |
| CE-12                | 高危（安全）        | `src/utils/git-clone.ts`                                           | 模板源仅作位置参数，不能向 `git clone` 注入选项                                            | `--upload-pack=evil@host:org/repo.git` 匹配原 SCP 正则，且 `buildCloneArgs` 缺 `--` 终止符；`#ref` 也未经过 `validateRef`          | 拒绝前导 `-` 的 URL/ref，`toGitCloneTarget` 强制 `validateRef`，`buildCloneArgs` 固定插入 `--`                                                                         | `git-clone.test.ts`, `invariants-model.test.ts` (T7)             |
| CE-17                | 高危（功能失效）    | `src/utils/template-resolve.ts`                                    | README 官方 SSH 示例可用                                                                   | `resolveTemplateSpec("git@example.com:org/private-template.git", ...)` 误落入 `github:sanjings/git@...`                            | `REMOTE_DIRECT_RE` 识别带 scheme（含 `ssh+git:`）与无前导 `-` 的 SCP SSH 地址                                                                                          | `bug-history.prop.test.ts` (B9)                                  |
| CE-16                | 高危（功能失效）    | `src/utils/template-resolve.ts`                                    | `owner/repo#branch` 支持含 `/` 分支名                                                      | `resolveTemplateSpec("acme/tpl#feature/v2", ...)` 误落入 `github:sanjings/acme/tpl#feature/v2`                                     | `OWNER_REPO_RE` 放宽 ref 为 `#[^\s#?]+`                                                                                                                                | `bug-history.prop.test.ts` (B9)                                  |
| CE-8                 | 高危（崩溃）        | `src/create.ts`                                                    | 通过 `validateNpmPackageName` 的包名均可创建                                               | `createProject("@acme/my-app", ...)` 在不存在 `<cwd>/@acme` 时 `mkdtemp` 抛 `ENOENT`                                               | 创建前 `mkdir(dirname(targetDir), { recursive: true })`，未提交失败时回收新建空父目录                                                                                  | `bug-history.prop.test.ts` (B3)                                  |
| CE-6                 | 高危（静默错）      | `src/create.ts` / `render.ts`                                      | 任意本地目录均可完整复制                                                                   | `copyLocalTemplate("/tmp/dist", dest)` 因 `fs.cp` 对根路径调用 `filter` 返回 `false`，静默零文件复制                               | 自定义 `copyAndRenderDir` 仅对子目录应用 `SKIP_DIR_NAMES`，永不跳过根源目录                                                                                            | `bug-history.prop.test.ts` (B9)                                  |
| CE-10                | 高危（崩溃）        | `src/create.ts` / `render.ts`                                      | `-t .` 可用当前目录作模板                                                                  | `init my-app -t .` 因 staging 位于 `cwd` 下触发 `ERR_FS_CP_EINVAL`                                                                 | `copyAndRenderDir` 跳过 `resolve(from) === resolve(dest)`                                                                                                              | `bug-history.prop.test.ts` (B9)                                  |
| CE-2                 | 中危（崩溃/损坏）   | `src/utils/pkg-name.ts`                                            | 非对象 `package.json` 返回 `false` 且不修改文件                                            | `package.json` 为 `null` 抛 `TypeError`；为 `[]` 静默重写并返回 `true`                                                             | 复用 `readJsonObject`（要求 `isPlainObject`）                                                                                                                          | `bug-history.prop.test.ts` (B8c)                                 |
| CE-3                 | 中危（崩溃）        | `src/utils/pm.ts`                                                  | 畸形 `package.json` 静默回退默认包管理器                                                   | `{"packageManager": 123}` 导致 `value.split is not a function`                                                                     | `parsePackageManagerField` 校验 `typeof value === "string"`，`pickStartScript` 校验 `isPlainObject`                                                                    | `bug-history.prop.test.ts` (B9)                                  |
| CE-4                 | 中危（语义错）      | `src/utils/render.ts`                                              | 占位符单遍同步替换，无二次插值                                                             | `author = "bob {{year}}"` 渲染 `"Author: {{author}}"` 得到 `"Author: bob 2026"`                                                    | 单遍正则 `/\{\{(projectName\|author\|year)\}\}/g` 替换                                                                                                                 | `invariants-model.test.ts` (T5)                                  |
| CE-23/24             | 中危（隔离/校验）   | `src/utils/doctor.ts`                                              | 探针函数隔离 `process.env` 且校验合法 semver                                               | ① `redactSecrets` 漏传第 3 参 `probes.env ?? {}` 读到全局 `process.env`；② `checkNode("22.garbage")` 返回 `pass`                   | ① 显式 `createRedactor([], probes.env ?? {})`；② 严格 `SEMVER_RE` 校验                                                                                                 | `bug-history.prop.test.ts` (B2, B9)                              |
| CE-13/14/15/19/20/21 | 中低危（边界/原子） | `commander.ts`, `shared.ts`, `registry.ts`, `template-commands.ts` | CLI 参数隔离、唯一本地路径判定、非 http(s) 拒绝、配置原子落盘、`template check` 拒绝非法源 | `-t --git` 误开开关、`--ref "   "` 被静默吞掉、`.foo` 误判本地路径、`file://` 未拦截、非原子写盘、`template check "!!!"` 返回 PASS | 改用 Node 原生 `parseArgs`、统一 `isLocalTemplatePath`、`fetchRegistryTemplates` 校验 `http(s)`、`writeFileAtomicSync` 临时文件+`rename`、`checkTemplate` 拒绝非法裸源 | `bug-history.prop.test.ts` (B9), `invariants-model.test.ts` (T8) |

---

## 二、核心不变量形式化证明

### 定理 1：Catalog 唯一性、完备性与严格优先级（`buildCatalog`）

**规约**：设本地清单 $L$、远端清单 $R$、内置模板映射表 $B' = \mathrm{builtinCatalog}(B)$，令串联序列 $A = L \mathbin{\Vert} R \mathbin{\Vert} B'$，输出 $C = \mathrm{buildCatalog}(L, R, B)$。则：

1. **无重名**：$\forall i \neq j,\ C[i].\text{name} \neq C[j].\text{name}$；
2. **完备性**：$\{c.\text{name} \mid c \in C\} = \mathrm{names}(L) \cup \mathrm{names}(R) \cup \mathrm{names}(B)$；
3. **严格优先级**：对任意 $n \in \mathrm{names}(C)$，其来源按 $L \succ R \succ B'$ 取首个命中条目。

**证明（循环不变量）**：
令 `seen` 为扫描 $A[0..k-1]$ 后的名称集合，$C_k$ 为已保留子序列。归纳假设 $I(k)$：

- $C_k$ 中元素名称两两互异，且 $\mathrm{names}(C_k) = \mathrm{seen}_k = \{A[j].\text{name} \mid 0 \le j < k\}$；
- 对每个 $c \in C_k$，$c$ 为 $A[0..k-1]$ 中首次出现该 `name` 的元素。

_基础步_（$k = 0$）：$C_0 = []$，$\mathrm{seen}_0 = \emptyset$，$I(0)$ 成立。
_归纳步_（$k \to k+1$）：处理 $x = A[k]$。

- 若 $x.\text{name} \in \mathrm{seen}_k$：过滤丢弃 $x$，因该名称已在更早索引出现，$I(k+1)$ 保持。
- 若 $x.\text{name} \notin \mathrm{seen}_k$：执行 `seen.add(x.name)` 并保留 $x$；$x$ 恰为首次出现，$C_{k+1}$ 仍无重名且 $\mathrm{names}(C_{k+1}) = \mathrm{seen}_k \cup \{x.\text{name}\}$，$I(k+1)$ 保持。

当 $k = |A|$ 时即得 (1)(2)；由 $A = L \mathbin{\Vert} R \mathbin{\Vert} B'$ 的构造顺序，任何 $L$ 中名称的首次出现必先于 $R$，任何 $R$ 中名称必先于 $B'$，即得 (3)。$\blacksquare$

> 可执行检验：`tests/properties/invariants-model.test.ts` — `Theorem 1 (Catalog)`（200 轮随机含重名清单测试）。

---

### 定理 2：原子替换状态机安全性（`createProject`）

**模型**：抽象文件系统状态 $S = (\text{target}, \text{staging}, \text{backup}, \text{parentExists})$，其中内容域为 $\{\bot, \text{OLD}, \text{NEW}\}$。

- **前置假设**：
  - A1：`dirname(targetDir)` 与 `targetDir` 位于同一挂载文件系统（保证同级 `rename` 原子性，无 `EXDEV`）；
  - A2：单进程独占目标目录名（无外部并发进程同时删除或篡改 `targetDir`/`backupDir`）。

**状态迁移**：

1. 若 `parentDir` 不存在，创建并置 `madeParent = true`；创建同级唯一 `stagingDir`；
2. 将模板阶段化写入 `stagingDir`（失败点 $f_1$）；
3. 若原目录不存在：执行 `rename(stagingDir, targetDir)`（失败点 $f_3$）；
4. 若原目录存在：
   - 生成随机同级路径 `backupDir`（消除先 `mkdtemp` 再 `rm` 的 TOCTOU 窗口），执行 `rename(targetDir, backupDir)`（失败点 $f_2$）；
   - 执行 `rename(stagingDir, targetDir)`（失败点 $f_3$）；若失败则尝试回滚 `rename(backupDir, targetDir)`（二次失败点 $f_4$）并重新抛出；
   - 提交成功后再删除 `backupDir`（失败点 $f_5$ 静默忽略）；
5. `finally`：若 `!committed`，删除 `stagingDir`；若 `madeParent`，尝试 `rmdir(parentDir)`。

**安全性结论**：

- **无数据永久丢失**：若初始 $\text{target} = \text{OLD}$ 且任一失败点触发，结束时必满足 $\text{target} = \text{OLD} \lor \text{backup} = \text{OLD}$（且仅当回滚 `rename` 本身也发生底层 I/O 故障 $f_4$ 时才保留在 `backup` 中，不执行删除），且绝不出现 $\text{target} = \text{NEW}$。
- **无半成品泄漏**：若初始 $\text{target} = \bot$ 且失败，结束时必满足 $\text{target} = \bot \land \text{staging} = \bot$，且新建空父目录被回收。
- **提交一致性**：若未抛错，结束时必满足 $\text{target} = \text{NEW} \land \text{staging} = \bot$。

**证明**：所有初始条件与故障点构成 18 个有限可达路径，已由状态机模型检验穷举验证 18/18 全部满足上述不变量。$\blacksquare$

> 可执行检验：`tests/properties/invariants-model.test.ts` — `Theorem 2 (Atomic Overwrite FSM)`（18/18 全路径穷举）。

---

### 定理 3：鉴权决策格全序与全函数性（`resolveTemplateAuth`）

**规约**：对任意 `source: string` 与 `env: ProcessEnv`，定义规范化谓词 $P(k) \iff \text{typeof } env[k] = \text{"string"} \land env[k].\text{trim}() \neq \text{""}$。设优先级序列：
$$\pi(\text{source}) = \begin{cases} (\text{GIGET\_AUTH}, \text{GITLAB\_TOKEN}, \text{GITHUB\_TOKEN}) & \text{if } \text{/^gitlab:/i.test(source)} \\ (\text{GIGET\_AUTH}, \text{GITHUB\_TOKEN}, \text{GITLAB\_TOKEN}) & \text{otherwise} \end{cases}$$
则 `resolveTemplateAuth` 总终止、无异常，且返回首个满足 $P(k)$ 的 `{ token: env[k].trim(), source: k }`，否则返回 `{}`。

**证明**：输入空间按 `(isGitLab ∈ {0,1}) × (P(GIGET_AUTH), P(GITHUB_TOKEN), P(GITLAB_TOKEN)) ∈ {0,1}^3` 划分为 $2 \times 2^3 = 16$ 个完备互斥等价类，穷举验证全部 16 种组合均精确匹配。$\blacksquare$

> 可执行检验：`tests/properties/invariants-model.test.ts` — `Theorem 3 (Auth Lattice)`（16/16 穷举）。

---

### 定理 4：Schema 解析可靠性与拒绝完备性（`parseTemplateEntry` / `parseTemplateList` / `parseRegistryDocument`）

**规约**：

- **可靠性（Soundness）**：若 `parseRegistryDocument(raw)` 返回列表 $E$，则每项 $e \in E$ 满足 `e.name === e.name.trim() !== ""`、`e.source === e.source.trim() !== ""`、`e.tags`（若存在）为非空且每元素非空的字符串数组，且 $E$ 中无重复 `name`。
- **拒绝完备性（Rejection Completeness）**：对任何不满足上述任一条件的 JSON AST（非对象/非数组、缺字段、空白字段、错误类型、重复 `name`），函数必抛 `Error`，绝不静默返回部分或损坏数据。

**证明（JSON AST 结构归纳）**：

- 叶节点校验：`reqStr` 当且仅当 `typeof v === "string" && v.trim().length > 0` 时返回 `v.trim()`，否则抛错；`optStr` 仅接受 `null`/`undefined`/字符串，非字符串抛错。
- 对象节点 `parseTemplateEntry`：先检 `isPlainObject(raw)`，再依次对 `name`/`source`/`description`/`protocol`/`tags[*]` 调用叶校验。
- 数组节点 `parseTemplateList`：先检 `Array.isArray(raw)`，维护 `seen` 集合在 $O(n)$ 时间内检测重复 `name`，命中即抛错。
- 根节点 `parseRegistryDocument`：仅接受裸数组或含 `templates` 字段的纯对象，其余结构一律抛错。$\blacksquare$

> 可执行检验：`tests/properties/invariants-model.test.ts` — `Theorem 4 (Schema)`。

---

### 定理 5：单遍占位符渲染的同态性与不动点定理（`renderText`）

**规约**：令占位符集合 $K = \{\text{projectName}, \text{author}, \text{year}\}$。将任意文本 $t$ 唯一分解为交替序列 $t = p_0 \cdot \texttt{\{\{}k_1\texttt{\}\}} \cdot p_1 \cdots \texttt{\{\{}k_m\texttt{\}\}} \cdot p_m$（其中每个 $p_i$ 不含 `{{k}}`）。令替换映射 $\sigma: K \to \Sigma^*$。则：

1. **无二次插值（同态性）**：$\mathrm{renderText}(t, \sigma) = p_0 \cdot \sigma(k_1) \cdot p_1 \cdots \sigma(k_m) \cdot p_m$；
2. **不动点幂等性**：若 $\forall k \in K,\ \sigma(k)$ 不含任何 `{{k'}}`（$k' \in K$），则 $\mathrm{renderText}(\mathrm{renderText}(t, \sigma), \sigma) = \mathrm{renderText}(t, \sigma)$。

**证明**：

- 若 $t$ 不含 `"{{"`，则 $m = 0$，快路径直接返回 $t = p_0$，成立。
- 若 $t$ 含 `"{{"`，`String.prototype.replace` 搭配全局正则 `/\{\{(projectName|author|year)\}\}/g` 在原始字符串 $t$ 上从左至右单遍扫描不重叠匹配，每个匹配只查表替换一次，从不重新扫描替换产物 $\sigma(k_i)$，故直接得 (1)。
- 当 $\sigma(k_i)$ 均不含 `{{k'}}` 时，输出串的唯一合法匹配集合为空（仅剩不含占位符的拼接字面量），再执行一次 `renderText` 匹配数为 0，返回原串，即得 (2)。$\blacksquare$

> 可执行检验：`tests/properties/invariants-model.test.ts` — `Theorem 5 (Single-Pass Render)`。

---

### 定理 6：脱敏全函数性、长凭据非泄漏与幂等性（`redactSecrets` / `createRedactor`）

**规约与假设边界**：

- 设已知凭据集合 $S = \{s \in \text{collectEnvSecrets}(env) \cup \text{secrets} \mid |s| \ge 4\}$。
- **边界说明**：
  - B1：长度 `< 4` 的环境变量值（如 `QA_TOKEN=a`）刻意不参与字面量全局替换，以防破坏正常英文正文与 URL 参数名；其出现在 URL userinfo 或敏感查询参数中时仍由结构规则覆盖。
  - B2：查询参数值正则以 `&` / `#` / 空白 / `"` / `<` / `>` 为界（遵循 RFC 3986 合法 URL 字符集且避免破坏包裹在引号/JSON 中的文本结构）。
- **定理**：
  1. **全函数性（Totality）**：对任意输入串（含畸形百分号编码 `%ZZ`、正则元字符 `.*+?^$()[]\`），永不抛异常；
  2. **非泄漏性**：若 $\forall s \in S,\ \text{"***"} \not\subseteq s$，且文本中不存在因替换一个 $s_1$ 产生 `"***"` 后恰好拼出另一个 $s_2$ 的构造，则输出不含任何 $s \in S$，且当 $s_1 \subset s_2$ 并在文本中出现 $s_2$ 时，最长优先正则优先匹配 $s_2$ 整体替换为 `"***"`，无残段泄漏；
  3. **幂等性**：对任意文本 $t$，在 URL/查询参数经首遍替换为 `"***"` 后，再次运行不再改变任何结构或敏感段，满足 $\mathrm{redact}(\mathrm{redact}(t)) = \mathrm{redact}(t)$。

**证明**：

- 全函数性：`decodeURIComponent` 包裹在 `try/catch` 中；所有字面量 secret 均先经 `REGEX_META_RE` 转义再构造 `RegExp`，不可能抛出 `URIError` 或 `SyntaxError`。
- 非泄漏性与最长优先：步骤顺序固定为 ① URL `scheme://...@` → ② SCP `user:pass@host:path` → ③ 敏感查询参数解码归一化脱敏 → ④ 按 $|s|$ 降序排序的交替正则 `/s_1|s_2|.../g` 单遍全局替换。ECMAScript 规范保证交替分支按从左到右优先级匹配，因此对任意位置 $i$，若 $s_1 \subset s_2$ 且两者均从 $i$ 起始，排在前面的 $s_2$ 必然胜出；替换完毕后原串中不再存在任何 $s \in S$ 的完整匹配。
- 幂等性：结构脱敏产物 `***@` 不含 `:`（不再触发 `SCP_USERINFO_RE`），`scheme://***@` 再次匹配仍映射为 `scheme://***@`；敏感查询参数 `k=***` 再次匹配仍映射为 `k=***`；字面量替换产物 `***` 长度仅为 3（`< 4`），不参与下一轮匹配（在 $\text{"***"} \not\subseteq s$ 条件下）。$\blacksquare$

> 可执行检验：`tests/properties/invariants-model.test.ts` — `Theorem 6 (Redaction)`、`tests/properties/bug-history.prop.test.ts` — `B5/B6/B7/CE-1`。

---

### 定理 7：Git 克隆参数词法隔离（`toGitCloneTarget` + `buildCloneArgs`）

**规约**：对任意 `source: string`，若 `toGitCloneTarget(source)` 未抛错并返回 `target`，则 `args = buildCloneArgs(target, destDir)` 满足：

1. 存在唯一选项终止符 `"--"` 位于 `args.length - 3`，且 `args.slice(dashIdx + 1) === [target.url, destDir]`；
2. 在 `"--"` 之前，除固定字面量 `"clone"`, `"--depth=1"` 及可选 `"--branch"` 外，唯一来自外部输入的 token 是 `target.ref`，且 `validateRef(target.ref)` 保证 `target.ref` 不以 `"-"` 开头且不含空白、控制字符、`#`、`?`。

**证明**：由 `buildCloneArgs` 的构造定义，返回值严格为 `["clone", "--depth=1", ...(ref ? ["--branch", ref] : []), "--", target.url, destDir]`。`toGitCloneTarget` 对非空 `ref` 强制调用 `validateRef`（拒绝前导 `-`），并对 `base` 拒绝前导 `-`；再结合 POSIX / Git 的 `--` 终止选项解析语义，`target.url` 与 `destDir` 永不会被 `git clone` 解释为 `--upload-pack` 等选项。$\blacksquare$

> 可执行检验：`tests/properties/invariants-model.test.ts` — `Theorem 7 (Git Option Isolation)`。

---

### 定理 8：配置与缓存原子落盘与权限保持（`writeFileAtomicSync`）

**规约**：在 POSIX / Windows 同目录 `renameSync` 语义下，调用 `writeFileAtomicSync(path, content)` 要么使目标文件原子切换为完整 `content`、继承已有文件的权限位（不放宽既有 `0600` 等权限）且无 `.tmp-*` 残留，要么在异常时清理临时文件并保持旧文件内容完好（不存在半截 JSON 状态）。

**证明**：写盘前先通过 `statSync` 读取已有常规文件权限 `mode & 0o777`；随后将完整 `content` 以该 `mode` 写入与目标同目录的随机临时文件 `.tmp-<pid>-<12hex>`（在 POSIX 上辅以 `chmodSync` 抵消 `umask` 影响），避免创建期出现放宽权限窗口，再执行同文件系统 `renameSync(tmp, path)` 替换目录项；`catch` 分支调用 `rmSync(tmp, { force: true })` 清理临时文件并透传异常。由于不直接覆写原 inode，进程中途中断或写盘失败不会破坏原文件内容。$\blacksquare$

> 可执行检验：`tests/properties/invariants-model.test.ts` — `Theorem 8 (Atomic Config Persistence)`。
