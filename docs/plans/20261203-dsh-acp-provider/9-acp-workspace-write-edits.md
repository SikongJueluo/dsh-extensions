# Loop contract: ACP 工作区内文件编辑自动放行与 `session-write-access` 联动（Loop 9）

## Final goal

让 Antigravity 等无内置 `acceptEdits` 模式的 ACP 后端在 DeepSeek Harness 的 `workspace-write` 模式下与宿主原生文件写边界（含 `dsh-session-write-access` 动态目录授权）保持一致，消除工作区内反复弹窗，同时零自造权限系统、严守防逃逸与越界拦截底线。

## Starting point

- Loop 1–8 已全部验收闭环并合入 `main`（详见 [1-preset-kit-and-plugin-sync.md](1-preset-kit-and-plugin-sync.md) 至 [8-acp-approval-and-catalog-cache.md](8-acp-approval-and-catalog-cache.md)）。
- 2026-12-09 前置真机探针与源码调研确认了 3 个关键事实：
  1. **ACP 终端/文件委托在 Antigravity 上不可用**：对本机 `agy acp 1.5.23` 发送 `clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: true }` 实测，后端完全忽略，仍只调用内置 `read_file` 与 `run_command`、零回调 `fs/*` / `terminal/*`。
  2. **工作区内文件编辑频繁弹窗的根因**：Antigravity 仅提供 `plan` / `default` / `auto` 三档模式（无 Qoder 的 `acceptEdits`），在 `workspace-write → default` 下对工作区内每次 `write_file` / `edit_file` 都发 `session/request_permission`（`toolCall.kind: 'edit'`，带目标 `locations[].path` 与 `rawInput.Path`）；而 [approval.ts](../../../packages/acp-provider/src/approval.ts) 仅处理 `kind === 'execute'`，导致所有文件编辑直接落到人工弹窗。
  3. **可直接复用宿主权威可写根与 `dsh-session-write-access`**：
     - `@deepseek-ai/dsh-sandbox`（已在 `pnpm-workspace.yaml` catalog）导出 `workspaceWritableRoots(policy)`，与宿主 `dsh-fs-sandbox` / Seatbelt 共用同一套规范化可写根推导（含 `workspaceRoot` 与 `additionalWritableRoots`，自动拒绝不存在、非目录或软链额外根）；
     - [packages/session-write-access/src/service.ts](../../../packages/session-write-access/src/service.ts) 的 `SessionWriteAccessPolicy` 直接继承并实现 `ctx.sandboxPolicy`，因此读取 `ctx.sandboxPolicy.resolve({ session })` 天然联动 `dsh-session-write-access` 的动态授权目录；此前仅因 [packages/acp-provider/src/service.ts](../../../packages/acp-provider/src/service.ts) 写了 `writeAccessUi: false` 而隐藏了 ACP 会话中的 `session-write-access` 面板。
- 本轮变更收敛在 `packages/acp-provider`（Host 审批判断、薄路径核对模块、决策记录 `source` 扩展、纯事件客户端标记、取消 `writeAccessUi: false`、`package.json` 补齐 `@deepseek-ai/dsh-sandbox` 依赖、单测与 README），遵循 [AGENTS.md](../../../AGENTS.md)、[comment-policy.md](../../decisions/comment-policy.md)、[quality-gates.md](../../decisions/quality-gates.md) 与宿主边界（不改 `~/.dsh` 或 Nix flake）。

## Minimum closed loop

- **Endpoint**：
  1. 在 `packages/acp-provider` 中新增薄路径核对逻辑，复用 `ctx.sandboxPolicy.resolve({ session })` 与 `@deepseek-ai/dsh-sandbox` 的 `workspaceWritableRoots(policy)`：在 `workspace-write` 模式下，当 ACP `session/request_permission` 为 `edit` / `move` 且全部目标路径严格落在可写根内（经祖先 `realpath` 防软链逃逸且不含 `.git` 元数据）时，自动放行 `'allowed-once'`（跳过人工弹窗），并复用 Loop 8 的 `ignorable` 留痕机制写入 `plugin:acp-provider/approval-decision`（`source: 'workspace-write', outcome: 'allowed'`），在对应 `ToolRow` 标出 `· workspace-write ✓`；
  2. 移除 [packages/acp-provider/src/service.ts](../../../packages/acp-provider/src/service.ts) 中的 `writeAccessUi: false`，开放 ACP 会话（`Antigravity` / `Qoder`）中的 `dsh-session-write-access` UI 面板，打通「面板 / `write_access_request` 授权额外目录 → ACP 文件编辑自动放行 & `auto-permit` 同步生效」的完整闭环；
  3. 越界、软链逃逸、`/tmp` 写入、`.git/` 元数据、`delete`、`read`、缺路径、`read-only` 或异常根一律 fail-closed 退回 `ctx.approval.request(req)` 人工弹窗；同步更新单测与 [packages/acp-provider/README.md](../../../packages/acp-provider/README.md)。
- **Boundary**（本轮显式排除或推迟）：
  - 不实现 ACP `terminal/*` / `fs/*` 委托，也不对 ACP 子进程包 `bwrap` 或用 bwrap 试跑命令；
  - 不自动放行工作区外 `read_file`（`dsh-sandbox` 不提供工作区外可读白名单，保留保守拦截）；
  - 不自动放行 `/tmp` 文件编辑（仅用 `workspaceWritableRoots`，不用含 `/tmp` 的 `writableRoots`）；
  - 不自动放行 `kind === 'delete'`（不可逆删除保留人工确认）；
  - 不修改 `packages/cmd-permit`、`packages/auto-permit`、`packages/session-write-access`、`packages/ui`（客户端继续保持零组件、零 CSS 纯事件形态）；不修改 `~/.dsh`、Nix flake 或 `pkgs.dsh-spinejit`。

## Interface and decisions

### 1. 不可逆架构决定

- **直接复用 `@deepseek-ai/dsh-sandbox` 的 `workspaceWritableRoots(policy)`**：
  - 在 `packages/acp-provider/package.json` 补齐 `@deepseek-ai/dsh-sandbox`（`peerDependencies` 宽松范围 + `devDependencies` `catalog:`）；
  - 仅在 `policy.mode === 'workspace-write'` 时调用 `workspaceWritableRoots(policy)`（不放行 `/tmp`、不在 `read-only` 下放行）；若缺少 `sandboxPolicy` 或 `workspaceWritableRoots` 抛 `SandboxInvalidRootError` 等异常，一律 fail-closed 退回人工审批。
- **文件操作范围与路径核对不变量**：
  - 仅评估 `toolCall.kind === 'edit'` 与 `toolCall.kind === 'move'`；`delete`、`read`、`execute`、`other` 等不走本路径；
  - **路径提取取并集（防伪造隐藏）**：收集 `toolCall.locations[].path` 与 `rawInput` / `args` 中路径字段（`Path` / `path` / `file_path` / `TargetFile` / `sourcePath` / `destinationPath` / `oldPath` / `newPath`）的去重并集；若提取结果为空、或任一路径含 NUL 字节，直接退回人工审批；
  - **`move` 双向边界**：源路径与目标路径都必须落在 `workspaceWritableRoots` 内（任一端在工作区外即退回人工）；
  - **符号链接与新建文件核对**：相对路径相对 `turn.cwd` 展开，向上定位最近已存在的祖先路径执行 `realpathSync`，再拼回未创建尾段；核对**每一个目标路径**均严格落在任一规范化根内（路径段边界匹配，拒绝 `/workspace-evil` 前缀碰撞），且路径段中不含 `.git`（禁止静默改写 `.git/hooks` / `.git/config` 等仓库元数据）。
- **复用 Loop 8 留痕通道与零 UI 架构**：
  - 在 `packages/acp-provider/src/types.ts`、`decision-records.ts`、`client/record.ts` 的审批来源白名单中增加 `'workspace-write'`（零新事件类型、零新客户端组件、零 CSS）；
  - 自动放行时直接返回 `'allowed-once'`（不调 `ctx.approval.request()`，不弹人工窗），写入 `ignorable` 记录 `{ toolCallId, source: 'workspace-write', outcome: 'allowed' }`，客户端在对应 `ToolRow` 副标题展示 `· workspace-write ✓`。
- **开放 `dsh-session-write-access` UI 面板（默认用户可见行为变更）**：
  - 移除 `packages/acp-provider/src/service.ts` `definePreset` 里的 `writeAccessUi: false`（`session-write-access` 仅在 `policy.features.writeAccessUi === false` 时隐藏面板），使 `Antigravity` 与 `Qoder` 会话默认展示 `session-write-access` 面板；同步更新既有断言 `writeAccessUi: false` 的单测（[test/integration.test.mjs](../../../packages/acp-provider/test/integration.test.mjs)）。

### 2. 核心接口样例

**工作区内编辑自动放行写入的 `ignorable` 记录（`plugin:acp-provider/approval-decision`）**：

```json
{
  "toolCallId": "call_5616144326947341610",
  "source": "workspace-write",
  "outcome": "allowed"
}
```

**审批决策路径对照（`packages/acp-provider/src/approval.ts`）**：

| `toolCall.kind` | `sandboxPolicy.mode` | 目标路径判定 | 行为 |
|---|---|---|---|
| `'edit'` / `'move'` | `'workspace-write'` | 至少 1 个路径、全部经祖先 `realpath` 在 `workspaceWritableRoots` 内、且不含 `.git` 段 | 自动放行 `'allowed-once'`，写 `workspace-write ✓` 留痕，不弹人工窗 |
| `'edit'` / `'move'` | `'workspace-write'` | 越界 / `/tmp` / 软链逃逸 / `.git/` / `locations` 与 `rawInput` 任一越界 / 无路径 / `SandboxInvalidRootError` | fail-closed 走 `ctx.approval.request(req)` 人工弹窗 |
| `'delete'` / `'read'` / 其余非 `'execute'` | 任意 | — | 保持原样走 `ctx.approval.request(req)` 人工弹窗 |
| `'edit'` / `'move'` | `'read-only'` 或无 `sandboxPolicy` | — | 走 `ctx.approval.request(req)` 人工弹窗 |
| `'execute'` | 任意 | — | 保持既有 `cmd-permit` → `auto-permit` → 人工弹窗链路不变 |

## Acceptance

### Automated

- **Command**：`pnpm check:quality`
- **Cases**：
  1. **工作区内 `edit` / `move` 自动放行、`session-write-access` 联动与留痕（`packages/acp-provider`）**：
     - `sandboxPolicy.mode === 'workspace-write'` 下：`kind: 'edit'`（修改既有文件与创建尚不存在的新文件）目标在 `workspaceRoot` 或 `additionalWritableRoots`（模拟 `session-write-access` 额外目录）内 → 自动返回 `'allowed-once'`、**不调用 `ctx.approval.request()`**，写入 `ignorable` 记录 `plugin:acp-provider/approval-decision`（`source: 'workspace-write', outcome: 'allowed'`）；
     - `kind: 'move'` 源路径与目标路径均在 `workspaceWritableRoots` 内 → 自动放行；任一端在工作区外 → 退回 `ctx.approval.request()`；
     - 客户端 `acp-tool-call` 投影在对应 `ToolRow` 副标题标出 `· workspace-write ✓`；`pnpm check:client` 通过且客户端仍保持零 UI / 零 CSS。
  2. **安全红线 fail-closed（全部退回 `ctx.approval.request()`，绝不放行）**：
     - 路径越界（`../`、同前缀目录碰撞如 `/workspace-evil/a.ts`、`/tmp/a.ts`）；
     - 符号链接逃逸（目标文件本身是软链指向外部，或新建文件的最近已存在父目录是软链指向外部）；
     - `locations` 在工作区内但 `rawInput.Path` 指向工作区外（并集检查拦住伪造）；
     - `.git/` 元数据路径（如 `<root>/.git/hooks/pre-commit`、`<root>/.git/config`）；
     - `kind: 'delete'`、`kind: 'read'`、缺失路径或含 NUL 字节；
     - `sandboxPolicy.mode === 'read-only'`、无 `sandboxPolicy` 服务、或 `workspaceWritableRoots(policy)` 抛 `SandboxInvalidRootError`。
  3. **默认可见行为、依赖与文档同步**：
     - `acp` / `acp-qoder` preset 的 `policy.features.writeAccessUi` 不再为 `false`（开放 `session-write-access` UI 面板），更新 [test/integration.test.mjs](../../../packages/acp-provider/test/integration.test.mjs) 断言；
     - `packages/acp-provider/package.json` 正确声明 `@deepseek-ai/dsh-sandbox`（peer + dev `catalog:`），不改动 `packages/cmd-permit` / `packages/auto-permit` / `packages/session-write-access`；
     - 保持默认 PATH 探测与既有 168 例测试、`smoke.mjs` 零回归；更新 [packages/acp-provider/README.md](../../../packages/acp-provider/README.md)。

### Manual

在不修改用户配置的前提下重建并重启 Web 实例（按 [host-restart-acceptance.md](../../decisions/host-restart-acceptance.md) 确认加载新构建），逐条核对以下红线：

- **红线 1（默认可见行为与 `session-write-access` 联动）**：不改配置重启后，`Antigravity` / `Qoder` 会话默认显示 `session-write-access` 面板；在 `Antigravity` 会话 `workspace-write` 模式下新建并编辑工作区内文件——不再弹人工审批卡，对应 `ToolRow` 上可见 `workspace-write ✓`；通过 `session-write-access` 面板添加一个工作区外临时目录后，编辑该目录内文件同样免弹窗自动放行；切回 `read-only` 后写文件仍正常拦住。
- **红线 2（越界与高敏路径仍拦截）**：在 `Antigravity` 会话尝试修改未授权的外部文件（如 `/tmp/...`）或 `.git/config`——仍弹出 DSH 人工审批卡，不静默放行。
- **红线 3（零回归）**：`Antigravity` / `Qoder` 的命令审批（`cmd-permit` / `auto-permit`）、目录缓存瞬切、原版 `ToolRow`、`file:///` 跳转、MCP 工具及原生 `日常` 会话均零回归。

## Key path

1. 在 `packages/acp-provider/package.json` 补充 `@deepseek-ai/dsh-sandbox`（peer + dev `catalog:`），新建薄路径核对模块（复用 `workspaceWritableRoots(policy)`、并集路径提取、祖先 `realpath` 防软链逃逸与 `.git` 段拒绝）并接入 `approval.ts` / `runtime.ts`；在 `types.ts`、`decision-records.ts`、`client/record.ts` 增加 `'workspace-write'` 来源标记；在 `service.ts` 移除 `writeAccessUi: false`；补齐全部单测与 [packages/acp-provider/README.md](../../../packages/acp-provider/README.md)，跑通全量 `pnpm check:quality`。
2. 独立审查：实现与自动化验收全部通过后，启动未参与编写的独立 sub-agent 对照本契约审查代码与测试；**每份审核报告首行必须标明 `Round N · change-id <id>`**；若有阻塞问题则修复并复审直至通过，最多 3 轮；超过 3 轮未收敛则立即停止并汇报，不再强改。
3. 交接复盘：独立审查通过且人工验收红线清单交付用户确认后，主动提示进入 `loop-iterate`。

## Review

### Against expectations

- Met：
  - **工作区内 `edit` / `move` 自动放行与 `session-write-access` 联动**：[packages/acp-provider/src/workspace-write.ts](../../../packages/acp-provider/src/workspace-write.ts) 复用 `@deepseek-ai/dsh-sandbox` 的 `workspaceWritableRoots(policy)`，[packages/acp-provider/src/runtime.ts](../../../packages/acp-provider/src/runtime.ts) 经 `ctx.sandboxPolicy.resolve({ session })` 透传动态授权目录，[packages/acp-provider/src/approval.ts](../../../packages/acp-provider/src/approval.ts) 命中后直接返回 `'allowed-once'` 并写入 `ignorable` 记录 `plugin:acp-provider/approval-decision`（`source: 'workspace-write', outcome: 'allowed'`），[packages/acp-provider/src/client/record.ts](../../../packages/acp-provider/src/client/record.ts) 扩展了 `'workspace-write'` 来源白名单且客户端保持零 UI / 零 CSS。
  - **fail-closed 安全红线**：覆盖 `../` 穿越、同前缀目录碰撞、`/tmp`、文件/父目录软链逃逸、悬空软链、`missing/../link` 尾段复活、尾斜杠/双斜杠、`locations` 与 `rawInput` 并集伪造、解析前后 `.git` 段、`delete` / `read` / 空路径 / NUL / 异常结构、`move` 少于 2 个不同端点、会话 `backendCwd !== cwd`、`read-only`、缺失 `sandboxPolicy` 与 `SandboxInvalidRootError`。复核实跑 `dsh-acp-provider` **15 文件 / 201 用例**（含 [packages/acp-provider/test/workspace-write.test.mjs](../../../packages/acp-provider/test/workspace-write.test.mjs) 33 例端到端测试）与 `smoke.mjs`、`typecheck` 全绿。
  - **开放 `session-write-access` UI 面板与单包收口**：[packages/acp-provider/src/service.ts](../../../packages/acp-provider/src/service.ts) 仅移除 `writeAccessUi: false`（保留 `preset-kit` 与 `session-write-access` 通用开关），[packages/acp-provider/package.json](../../../packages/acp-provider/package.json) 补齐 `@deepseek-ai/dsh-sandbox`（peer + dev `catalog:`），[packages/acp-provider/test/integration.test.mjs](../../../packages/acp-provider/test/integration.test.mjs) 与 [packages/acp-provider/README.md](../../../packages/acp-provider/README.md) 同步更新；实现提交 `vsunwlnp`（`ddd02c5d`，15 文件）严格收敛在 `packages/acp-provider` + `pnpm-lock.yaml`，复核 `format` / `comments` / `lint` / `dead-code` / `client` **5/5 ok**，Boundary 零越界。
  - **独立审查**：3 轮收敛（R1 `rework` 暴露 6 项阻塞；R2 / R3 子代理中途崩溃前又捕获 5 项深层边界问题——单端点 `move`、`missing/../link` 尾段复活、尾/双斜杠、`cwd='/'` 与 `backendCwd` 漂移；合计 10 项阻塞均修复并补齐端到端回归测试后，R3 复核 `Round 3 · change-id vsunwlnp — pass`）。
  - **人工验收**：重建并重启 `dsh-web.service`（`2026-12-09 14:01:18 CST` 晚于 `lib/{index,client}.js` 构建时间 `02:08:06 CST`）后，3 条真机红线由用户确认通过。
- Not met（已裁决偏差）：
  - 契约 Automated 1 / Manual 红线 1 原预期文件类 `ToolRow` 副标题行内展示 `· workspace-write ✓`。落地时核实宿主原版文件类（`edit` / `move`）`ToolRow` 仅以 `file_path` 渲染副标题、没有 `description` 槽位，且本轮 Boundary 禁改 `packages/ui`。经用户当场裁决：保持仅落盘 `plugin:acp-provider/approval-decision` 会话留痕、不修改 `packages/ui`，[packages/acp-provider/README.md](../../../packages/acp-provider/README.md) 已如实对齐。
- Carried：
  - 若需在文件类 `ToolRow` 行内展示审批来源标记，需在涉及 `packages/ui` 的后续闭环单独扩展；
  - 工作区外只读文件访问（`kind === 'read'`）仍按保守策略走人工确认，留待下一闭环评估。

### Environment and harness

- 讨论阶段未按工具 `kind` 逐一核实宿主原版 `ToolRow` 的渲染字段，误以为文件类卡片也有 `description` 槽位，造成上述契约内 UI 偏差；后续 `loop-discuss` 涉及宿主卡片展示位时需先按 `kind` 核对原版模型。
- 独立审查 R2 / R3 出现子代理中途崩溃与一次长时卡顿，属运行时波动；本轮未暴露新的仓库工装或质量门禁摩擦。

### Input to the next loop

- Big circle：`dsh-acp-provider` 的核心体验闭环已覆盖命令审批与可见性、工作区文件写放行及 `session-write-access` 联动，剩余待评估项集中在工作区外 `read` 权限策略（以及可选的文件类 `ToolRow` 审批来源徽标）。
- New starting point：`vsunwlnp`（Loop 9 实现）与本 Review 提交叠在 `main`（`nzruqvzr`）之上；下一圈聚焦评估 ACP 工作区外 `read` 权限方案。
