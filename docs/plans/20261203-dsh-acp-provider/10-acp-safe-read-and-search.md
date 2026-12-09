# Loop contract: ACP 安全只读与搜索自动放行（Loop 10）

## Final goal

让 `dsh-acp-provider` 的文件与命令审批边界与 DeepSeek Harness 原生体验全面对齐——写操作严守 `workspace-write` 边界，只读文件与受限安全目录搜索默认免弹窗，同时以敏感路径黑名单守住凭据与宿主隐私。

## Starting point

- Loop 1–9 均已验收闭环（详见 [1-preset-kit-and-plugin-sync.md](1-preset-kit-and-plugin-sync.md) 至 [9-acp-workspace-write-edits.md](9-acp-workspace-write-edits.md)）；当前 `vsunwlnp`（Loop 9 实现）与 `rsmwlplv`（Loop 9 Review）叠在 `main`（`nzruqvzr`）之上。
- 2026-12-09 宿主源码核实确认了 3 个关键事实：
  1. **DSH 原生沙箱模型是「只拦写、默认不拦读」**：`@deepseek-ai/dsh-sandbox-local` 的 `bwrap`（`--ro-bind / /`）、`landlock`（`readOnly: ["/"]`）、`seatbelt`（`allow default` + `deny file-write*`）及 `@deepseek-ai/dsh-fs-local` 均不拦截只读访问；Antigravity 中出现的工作区外 `read` / `search` 弹窗来自后端自身的越界保守检查，即使目录已通过 `dsh-session-write-access` 授权或位于 `/nix/store` 也会发 `session/request_permission`。
  2. **`read`（单文件）与 `search`（目录递归）的安全模型不同**：单文件 `read` 可精确校验目标普通文件的字面拼写与 `realpath` 不命中敏感黑名单；但 `search`（`grep_search` / `find_by_name`）以目录为入参且递归遍历子目录，若对 `$HOME`、`/` 或任意外部目录放行，会穿透进 `~/.ssh`、`~/.dsh` 或子项目 `.env` 且 ACP 侧无法在遍历中途过滤子目录。
  3. **宿主 `ToolRow` 与 `dsh-sandbox` 约束**：宿主原版 `read` / `grep` 卡片无通用 `description` 槽位（Loop 9 已确认），本轮继续只写 `plugin:acp-provider/approval-decision` 会话留痕、不改 `packages/ui`；`@deepseek-ai/dsh-sandbox` 的 `workspaceWritableRoots(policy)` 在 `read-only` 模式下返回 `[]`，但 `policy.workspaceRoot` 始终存在。
- 本轮变更收敛在 `packages/acp-provider` 单包内，遵循 [AGENTS.md](../../../AGENTS.md)、[comment-policy.md](../../decisions/comment-policy.md)、[quality-gates.md](../../decisions/quality-gates.md) 与宿主边界（不改 `~/.dsh` 或 Nix flake）。

## Minimum closed loop

- **Endpoint**：
  1. 在 `packages/acp-provider` 中新增独立薄模块，为 `read-only` 与 `workspace-write` 模式下安全的 ACP 只读请求自动放行 `'allowed-once'`（跳过人工弹窗），并复用既有 `ignorable` 留痕通道写入 `plugin:acp-provider/approval-decision`（`source: 'safe-read', outcome: 'allowed'`）：
     - `kind === 'read'` 且全部提取目标存在并为**普通文件**：字面拼写与 `realpath` 均未命中敏感路径黑名单即自动放行；
     - `kind === 'read'` 且目标为**目录**（如 `list_dir`）或 `kind === 'search'`：全部提取目标存在且解析后严格落在**安全搜索根**内（`workspace-write` 下为 `workspaceWritableRoots(policy)` + `/nix/store` + `/usr`；`read-only` 下为 `realpath(policy.workspaceRoot)` + `/nix/store` + `/usr`），且字面与 `realpath` 均未命中敏感路径黑名单即自动放行；
  2. 命中黑名单、路径缺失、目标不存在、悬空软链、非普通文件/目录（设备/FIFO/socket）、`locations` 与入参不一致、相对路径遇 `backendCwd !== cwd`、非安全目录搜索、`danger-full-access`、缺失 `sandboxPolicy` 或根异常（含 `SandboxInvalidRootError`）一律 fail-closed 退回 `ctx.approval.request(req)` 人工弹窗；
  3. 同步扩展 `types.ts`、`decision-records.ts`、`client/record.ts` 的 `'safe-read'` 来源白名单（客户端保持零 UI / 零 CSS），补齐端到端单测并更新 [packages/acp-provider/README.md](../../../packages/acp-provider/README.md)。
- **Boundary**（本轮显式排除或推迟）：
  - 不在插件 `Config` 中新增用户可配正则/glob 黑白名单项；
  - 不修改 `packages/ui` 为文件/只读类 `ToolRow` 增加行内徽标；
  - 不修改 `edit` / `move` / `delete` / `execute` 的既有审批策略；
  - 不修改 `packages/auto-permit`、`packages/cmd-permit`、`packages/session-write-access`、`packages/preset-kit`，不让 `acp-provider` 依赖 `auto-permit`；不修改 `~/.dsh`、Nix flake 或 `pkgs.dsh-spinejit`。

## Interface and decisions

### 1. 不可逆架构决定

- **按操作语义区分单文件 `read` 与目录型 `read` / `search`**：
  - 仅在 `policy.mode === 'read-only' || policy.mode === 'workspace-write'` 时评估本路径（缺失 `sandboxPolicy`、`danger-full-access` 或任意解析/根推导异常一律 fail-closed 退回人工）；
  - `kind === 'read'`：
    - 若目标为**普通文件**（`stat.isFile()`，拒绝不存在、悬空软链、FIFO/设备/socket）：字面拼写与 `realpathSync.native` 均未命中敏感黑名单即放行；
    - 若目标为**目录**（如后端将 `list_dir` 标为 `kind: 'read'`）：走下方与 `search` 相同的安全搜索根规则（避免 `list_dir` 枚举 `$HOME` / `/` 绕过，也避免误拦 `/nix/store` 或 `session-write-access` 已授目录）；
  - `kind === 'search'`：全部目标必须存在且解析后严格落在**安全搜索根**内，且字面拼写与 `realpath` 均未命中敏感黑名单（不把 `search` 按单文件放开到全盘任意路径）。
- **安全搜索根（复用 `@deepseek-ai/dsh-sandbox`，严守 `read-only` 语义）**：
  - `workspace-write`：`workspaceWritableRoots(policy)` + 固定无凭据系统只读根（`/nix/store`、`/usr`）；
  - `read-only`：`[realpath(policy.workspaceRoot)]`（校验为存在目录，不含 `additionalWritableRoots`）+ 固定无凭据系统只读根（`/nix/store`、`/usr`）；
  - 根包含校验必须按路径段边界匹配（拒绝 `/nix/store-evil` 或 `/workspace-evil` 前缀碰撞），固定系统根若存在符号链接则同步纳入其规范化实路径；任何根校验异常（含 `SandboxInvalidRootError`）均 fail-closed 退回人工。固定系统根在主机上缺失（ENOENT）只表示该根不授予，不视为根校验异常；根存在但无法解析仍整体 fail-closed（2026-12-09 用户确认）。
- **敏感路径黑名单基线（字面路径与 `realpath` 双查，大小写不敏感）**：
  - **敏感目录段**：`.ssh`、`.gnupg`、`.gpg`、`.aws`、`.kube`、`.docker`、`.dsh`、`.password-store`、`.qoder`、`.gemini`；
  - **敏感根与组合路径**：`$DSH_HOME`（若非空，含字面与 `realpath`）、`~/.dsh`、`~/.config/gh`、任意路径中的连续段 `.git/config`（既拦截含 token 的 git 配置与 GitHub CLI 凭据，又不误伤普通 `config` 或 `gh` 源码文件）；
  - **敏感文件名**：`.env` 及所有 `.env.*`（仅放行 `.env.example` / `.env.sample` / `.env.template`）、`.netrc`、`.git-credentials`、`.npmrc`、`.pypirc`、`.gitconfig`、`id_rsa*` / `id_dsa*` / `id_ecdsa*` / `id_ed25519*`、`*.pem` / `*.key` / `*.p12` / `*.pfx` / `*.kdbx`；
  - **宿主系统敏感路径**：`/proc`、`/sys`、`/dev`、`/etc/shadow`、`/etc/gshadow`、`/etc/sudoers`、`/etc/sudoers.d`、`/run/secrets`；
  - **刻意不拦截**：`node_modules`、其他 `.git/*`（如 `.git/HEAD`）、`/nix/store`、`.env.example` / `.env.sample` / `.env.template`。
- **路径提取并集与拼写约束（fail-closed）**：
  - 收集 `toolCall.locations[].path` 与 `rawInput` / `args` 中 `Path`、`path`、`file_path`、`filePath`、`AbsolutePath`、`TargetFile`、`DirectoryPath`、`SearchPath`、`SearchDirectory`、`dir`、`directory`、`searchPath`、`searchDirectory` 的去重并集；
  - 集合为空、任一字段类型非法/为空/含 `\0`、`locations` 或 `rawInput`/`args` 结构异常、存在相对路径且 `backendCwd !== cwd`、或含双斜杠 `//` 时一律退回人工（合法目录路径的单个尾斜杠可先规范化再做段校验；普通文件不接受尾斜杠）；
  - 任何路径的 `lstatSync` / `realpathSync.native` / `statSync` 失败（含不存在、悬空软链、权限错误）一律退回人工。
- **复用留痕通道与 `'safe-read'` 来源白名单**：
  - 在 `packages/acp-provider/src/types.ts`、`src/decision-records.ts`、`src/client/record.ts` 的 `source` 联合与白名单中新增 `'safe-read'`；
  - 自动放行时写入有界 `ignorable` 记录 `{ toolCallId, source: 'safe-read', outcome: 'allowed' }` 并直接返回 `'allowed-once'`，绝不进 `deriveMessages()` 或 `inbox`，客户端保持零 UI / 零 CSS。

### 2. 核心接口样例

**ACP 只读请求与自动放行落盘留痕（`plugin:acp-provider/approval-decision`）**：

```json
{
  "toolCall": {
    "toolCallId": "call_read_nix_1",
    "name": "read_file",
    "kind": "read",
    "locations": [{ "path": "/nix/store/xxx-pkg/lib/index.js", "line": 1 }],
    "rawInput": { "Path": "/nix/store/xxx-pkg/lib/index.js", "StartLine": 1, "EndLine": 50 }
  }
}
```

```json
{
  "toolCallId": "call_read_nix_1",
  "source": "safe-read",
  "outcome": "allowed"
}
```

**审批决策路径对照（`packages/acp-provider/src/approval.ts`）**：

| `toolCall.kind` | `sandboxPolicy.mode` | 判定条件 | 行为 |
|---|---|---|---|
| `'edit'` / `'move'` | `'workspace-write'` | 既有 Loop 9 `allowsWorkspaceWriteFileEdit` | 自动放行 `'allowed-once'`，写 `source: 'workspace-write'` |
| `'read'`（普通文件） | `'read-only'` / `'workspace-write'` | 并集 ≥1 路径，全部存在且 `isFile()`，字面与 `realpath` 均不命中敏感黑名单 | 自动放行 `'allowed-once'`，写 `source: 'safe-read'` |
| `'read'`（目录）或 `'search'` | `'read-only'` / `'workspace-write'` | 并集 ≥1 路径，全部存在且解析后严格落在安全搜索根内，且字面与 `realpath` 均不命中敏感黑名单 | 自动放行 `'allowed-once'`，写 `source: 'safe-read'` |
| 上述任一失败 / `'delete'` / 其余非 `'execute'` | 任意 | fail-closed | 走 `ctx.approval.request(req)` 人工弹窗 |
| `'execute'` | 任意 | — | 保持既有 `cmd-permit` → `auto-permit` → 人工弹窗链路不变 |

## Acceptance

### Automated

- **Command**：`pnpm check:quality`
- **Cases**：
  1. **安全只读与搜索自动放行及留痕（`packages/acp-provider`）**：
     - `kind: 'read'`（普通文件）：在 `workspace-write` 与 `read-only` 下，读工作区外普通源码文件、`.env.example` / `.env.sample` / `.env.template`、`node_modules` 源码、`.git/HEAD`、`~/.config/other.toml` → 自动返回 `'allowed-once'`、**不调用 `ctx.approval.request()`**，写入 `ignorable` 留痕 `plugin:acp-provider/approval-decision`（`source: 'safe-read', outcome: 'allowed'`）；
     - `kind: 'search'` 与目录型 `kind: 'read'`（`list_dir`，含单个尾斜杠目录写法）：`workspace-write` 下对 `workspaceRoot`、`additionalWritableRoots`（模拟 `session-write-access`）、`/nix/store`、`/usr` 内目录 → 自动放行；`read-only` 下仅对 `workspaceRoot`、`/nix/store`、`/usr` 自动放行，对 `additionalWritableRoots` 退回 `ctx.approval.request()`。
  2. **敏感路径与逃逸红线 fail-closed（全部退回 `ctx.approval.request()`，绝不放行）**：
     - 敏感目录与组合路径：`.ssh/*`、`.gnupg/*`、`.gpg/*`、`.aws/*`、`.kube/*`、`.docker/*`、`.dsh/*`（及自定义 `$DSH_HOME`）、`.password-store/*`、`.qoder/*`、`.gemini/*`、`~/.config/gh/*`、`<repo>/.git/config`；
     - 敏感文件与大小写变体：`.env`、`.env.local`、`.ENV.prod`、`.netrc`、`.git-credentials`、`.npmrc`、`.pypirc`、`.gitconfig`、`id_rsa`、`id_ed25519`、`ID_RSA.pub`、`server.key`、`cert.pem`、`client.p12`、`client.pfx`、`vault.kdbx`；
     - 宿主系统敏感路径：`/proc/*`、`/sys/*`、`/dev/*`、`/etc/shadow`、`/etc/gshadow`、`/etc/sudoers`、`/etc/sudoers.d/*`、`/run/secrets/*`；
     - 绕过与畸形输入：普通软链指向敏感文件（字面安全但 `realpath` 命中黑名单）、悬空软链、不存在文件、非普通文件/目录（如 FIFO / `/dev/null`）、`locations` 安全但 `rawInput.Path` 指向敏感文件（并集校验）、对 `$HOME` / `/` / `/etc` 或未授权外部目录的 `search` / 目录型 `read`（含同前缀碰撞如 `/usr-evil`）、双斜杠或含 `\0`、空路径、相对路径遇 `backendCwd !== cwd`、`danger-full-access`、缺失 `sandboxPolicy` 或 `SandboxInvalidRootError`。
  3. **单包隔离与零回归**：
     - 改动收敛在 `packages/acp-provider/`，[client/record.ts](../../../packages/acp-provider/src/client/record.ts) 新增 `'safe-read'` 白名单且保持零 UI / 零 CSS（`pnpm check:client` 通过）；
     - 既有 201 例单测（含 Loop 9 `workspace-write` 33 例）、`smoke.mjs` 与全量 `pnpm check:quality` 全部通过；[packages/acp-provider/README.md](../../../packages/acp-provider/README.md) 同步更新。

### Manual

在不修改用户配置的前提下重建并重启 Web 实例（按 [host-restart-acceptance.md](../../decisions/host-restart-acceptance.md) 确认加载新构建），逐条核对以下红线：

- **红线 1（高频只读与受限搜索免弹窗）**：在 `Antigravity` 会话（`workspace-write` 与 `read-only` 模式）读 `/nix/store/...` 或工作区外隔壁仓库的普通源码文件，以及在 `session-write-access` 已授目录或 `/nix/store` 内搜索/列目录——不再弹人工审批卡，直接返回结果。
- **红线 2（凭据与广域搜索硬拦截）**：在 `Antigravity` 会话尝试读 `~/.ssh/*`、`~/.dsh/*`、`.env` 或 `<repo>/.git/config`，以及对 `$HOME` 或未授权外部目录发起 `grep_search` / `find_by_name`——必须弹出 DSH 人工审批卡，绝不静默放行。
- **红线 3（零回归）**：Loop 9 工作区 `edit` / `move` 自动放行、写 `/tmp` 与 `.git/config` 拦截、命令审批（`cmd-permit` / `auto-permit`）及原生 `日常` 会话均零回归。

## Key path

1. 在 `packages/acp-provider` 中新建薄模块实现敏感路径黑名单与 `read` / `search` 判定逻辑并接入 `src/approval.ts`；在 `src/types.ts`、`src/decision-records.ts`、`src/client/record.ts` 补齐 `'safe-read'` 来源白名单；补齐端到端单测并更新 [packages/acp-provider/README.md](../../../packages/acp-provider/README.md)，跑通全量 `pnpm check:quality`。
2. 独立审查：实现与自动化验收全部通过后，启动未参与编写的独立 sub-agent 对照本契约审查代码与测试；**每份审核报告首行必须标明 `Round N · change-id <id>`**；若有阻塞问题则修复并复审直至通过，最多 3 轮；超过 3 轮未收敛则立即停止并汇报，不再强改。
3. 交接复盘：独立审查通过且人工验收红线清单交付用户确认后，主动提示进入 `loop-iterate`。

## Review

### Against expectations

- Met：
  - **安全只读与受限搜索放行及留痕**：[packages/acp-provider/src/safe-read.ts](../../../packages/acp-provider/src/safe-read.ts) 按目标类型分别判定——`read` 普通文件在 `read-only` / `workspace-write` 下仅查敏感黑名单，目录型 `read` 与 `search` 额外校验解析后按路径段边界落在安全搜索根内（`workspace-write` 用 `workspaceWritableRoots` + `/nix/store` + `/usr`，`read-only` 仅 `realpath(workspaceRoot)` + 系统根，排除 `additionalWritableRoots`）；[packages/acp-provider/src/approval.ts](../../../packages/acp-provider/src/approval.ts) 接入 `safeReadVerdict`（异常 fail-closed + warn），命中写入 `ignorable` 记录 `{ toolCallId, source: 'safe-read', outcome: 'allowed' }` 并返回 `'allowed-once'`。
  - **敏感路径与逃逸红线 fail-closed**：13 个路径字段并集提取；覆盖 10 个敏感目录段、`.git/config`、`.config/gh`、`$DSH_HOME`（字面与实路径，缺失/环路整体 fail-closed）、敏感文件名与 `.env.*`（3 项模板豁免）、密钥前后缀与 8 个系统敏感路径，大小写不敏感并在原始拼写、`.`/`..` 折叠拼写与 `realpathSync.native` 上三查；软链逃逸、悬空软链、FIFO/设备、双斜杠、文件尾斜杠、NUL、空路径、异常结构、同前缀碰撞、广域搜索、`backendCwd !== cwd`、`danger-full-access`、缺失策略与异常根均 fail-closed。复核实跑 `dsh-acp-provider` **16 文件 / 220 用例**（含 [packages/acp-provider/test/safe-read.test.mjs](../../../packages/acp-provider/test/safe-read.test.mjs) 19 例经真实 `requestPermission` 桥的端到端测试）与 `smoke.mjs`、`typecheck` 全绿。
  - **单包隔离、零 UI 客户端与文档**：实现提交 `xposzrlt`（`4dddbbfa`，7 文件，+856/-7）全部收敛在 `packages/acp-provider/`，[types.ts](../../../packages/acp-provider/src/types.ts)、[decision-records.ts](../../../packages/acp-provider/src/decision-records.ts) 与 [client/record.ts](../../../packages/acp-provider/src/client/record.ts) 补齐 `'safe-read'` 白名单且客户端保持零 UI / 零 CSS，[README.md](../../../packages/acp-provider/README.md) 已同步；契约修订 `uxknvrou`（`00886ebf`）按用户裁决补录固定系统根 `ENOENT` 规则；复核 `format` / `comments` / `lint` / `dead-code` / `client` **5/5 ok**，Boundary 零越界。
  - **独立审查**：1 轮收敛（`Round 1 · change-id xposzrltrstv` PASS），期间捕获并修复 5 处绕过/边界问题与 2 处测试口径问题。
  - **人工验收**：`dsh-web.service` 重启时间（`2026-12-09 20:19:51 CST`）晚于构建时间（`15:53:53 CST`），3 条真机红线由用户确认通过。
- Not met：无。
- Carried：无阻塞项；两处环境残余事实留档——本机缺失 `/etc/gshadow` / `/etc/sudoers.d` / `/run/secrets`，且无法造真实 `/usr-evil` / `/nix/store-evil` 路径（由同一 `contained` 实现与工作区同前缀用例保障）；文件/只读类 `ToolRow` 行内徽标按既定边界不改 `packages/ui`。

### Environment and harness

- 运行时 `~/.agents/skills/loop-discuss/SKILL.md` 落后于用户 `skills` 源，导致评审未按 `commit-id` 冻结层而产生重读返工（属仓库外 Nix / skills 部署项，由用户在外部配置侧更新）。
- 契约写作时未核对 Ubuntu CI 无 `/nix/store` 与本机的差异，评审期临时补录 `uxknvrou`；后续 `loop-discuss` 遇到固定系统路径与 fail-closed 规则时应明确区分 `ENOENT`（不授予）与不可解析（整体 fail-closed）。
- 本仓构建与质量门禁无新摩擦；不新增仅服务于单次审查的 `probe.mjs` 夹具，避免引入额外测试维护面。

### Input to the next loop

- Big circle：Loop 1–10 围绕 `dsh-acp-provider` 的完整体验大圈（Preset 隔离、多路复用、HTTP MCP 与多模态结果、原生命令审批与决策留痕、技能挂载与多模态输入、原版 `ToolRow` 卡片、`AcpDialect` 与 Qoder 双后端、目录缓存、流式 `file:///` 跳转与 Context 对齐、工作区文件写放行与 `session-write-access` 联动、安全只读与受限搜索放行）已全部验收收口。
- New starting point：`main`（`nzruqvzr`）之上叠有 Loop 9–10 全部本地提交（`ywyoyuvx` → `vsunwlnp` → `rsmwlplv` → `xlwxmpum` → `xposzrlt` → `uxknvrou` → 本 Review 提交），用户确认本系列收尾，按需合并推进 `main` 即可。
