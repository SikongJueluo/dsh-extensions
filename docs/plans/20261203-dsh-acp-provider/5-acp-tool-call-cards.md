# Loop contract: ACP 工具调用复用原版 ToolRow（`@dsh-extensions/ui/host/tool-call-node` + `dsh-acp-provider` 双半插件，Loop 5）

## Final goal

在 DeepSeek Harness 中以可复用的插件底座接入 Antigravity（ACP / Gemini Super Agent）工作流，实现「Preset 隔离 + 模型限定 + 精选 DSH 工具透传 + `/handoff` 与 `triggers` 自动复盘 + 原生审批复用 + 原生体验工具过程展示」。

## Starting point

- Loop 1–4 全部 Host 侧能力已在 `main` 就绪并通过自动与真机人工验收（详见 [1-preset-kit-and-plugin-sync.md](1-preset-kit-and-plugin-sync.md)、[2-acp-provider-mvp.md](2-acp-provider-mvp.md)、[3-mcp-bridge-and-approval.md](3-mcp-bridge-and-approval.md)、[4-skills-and-multimodal-attachments.md](4-skills-and-multimodal-attachments.md)）。
- 当前 `packages/acp-provider` 仍是纯 Host 包：[adapter.ts](../../../packages/acp-provider/src/adapter.ts) 收到 ACP `tool_call` / `tool_call_update` 时仅拼成 `[name: status]` 灌入 `reasoning-delta`，导致思考区杂乱且无法展开查看命令输出、文件 diff 或点击路径。
- 本轮前置调研与实测结论（2026-12-07，DSH `0.2.2-rc.5` + 本机 `agy acp 1.5.23`）：
  - **持久化通道**：`@deepseek-ai/dsh-session` 导出 `appendPluginRecord(session, 'plugin:acp-provider/tool-call', data)` 与 `pluginRecordOf(event)`，写入 `ignorable` 插件记录——不进入 `deriveMessages()`、不污染模型上下文与统计，随 session 日志持久化、刷新与 fork 自动保留。
  - **原版 `ToolRow` 直接复用路径**：`@deepseek-ai/dsh-client-ui-tool` 不导出 `ToolRow` 组件，但向 `conversation.chat.node` 注册了 `key: 'tool-call'`（`ToolCallTree` → 原版 `GenericToolCard` / `ToolRow`）。外部插件只需通过 `ctx.uiConversation.events.register(...)` 注册 `ConversationNodeDefinition`（`target: 'chat'`）并产出宿主原版 **`kind: 'tool-call'`**（`data: { root: StartedToolCall | ToolResultNode }`），即可零仿写直接交由官方 `ToolCallTree` / `ToolRow` 渲染，并自动接入 DSH 原生 `turn-process` 折叠区、`process-activity` 顶部运行状态条、文件右键菜单与 `openFile` 预览。
  - **本机 `agy acp 1.5.23` wire 实测**：`tool_call` 与 `tool_call_update` 携带 `toolCallId`、`name`、`title`、`kind`（`read`/`edit`/`delete`/`move`/`search`/`execute`/`think`/`fetch`/`other`）、`status`（`pending`/`in_progress`/`completed`/`failed`）、`locations`、`rawInput`（/ `args`）、`rawOutput` 及 `content`（含文本与 `{ type: 'diff', path, oldText, newText }`，与原版 `DiffHunk` 字段一致）。
  - **检查脚本约束**：[scripts/check-client.mjs](../../../scripts/check-client.mjs) 当前假设所有客户端插件都注册 slot 组件且内联 CSS；对纯 `ctx.uiConversation.events.register` 的无 UI 客户端插件需要补充兼容支持并登记在 [quality-gates.md](../../decisions/quality-gates.md)。
- 本轮涉及 `packages/ui`（共享宿主耦合工具投影模块）、`packages/acp-provider`（升级双半插件）、`scripts/check-client.mjs` 及对应文档，遵循 [AGENTS.md](../../../AGENTS.md)、[comment-policy.md](../../decisions/comment-policy.md) 与宿主边界（不改 `~/.dsh` 或 Nix flake）。

## Minimum closed loop

- **Endpoint**：
  1. 在 `packages/ui` 新增宿主子路径导出 **`@dsh-extensions/ui/host/tool-call-node`**，把「外部工具调用事件 → 宿主原版 `kind: 'tool-call'` 节点（`StartedToolCall | ToolResultNode`）」的聚合、映射与异常收口抽象为可复用模块，供本仓及未来插件复用原版 `ToolRow`；
  2. 将 `packages/acp-provider` 升级为双半插件：Host 将 ACP `tool_call` / `tool_call_update` 有界写入 `plugin:acp-provider/tool-call`（并停止往 `reasoning-delta` 拼 `[name: status]`），Browser 半插件调用 `@dsh-extensions/ui/host/tool-call-node` 注册到 `ctx.uiConversation.events`，在聊天流中直接由 DSH 原版 `ToolRow` 渲染；
  3. 适配 [scripts/check-client.mjs](../../../scripts/check-client.mjs) 支持纯 `uiConversation.events` 注册的无自有 UI/CSS 客户端包，并在 [quality-gates.md](../../decisions/quality-gates.md) 与 [client-ui-migration.md](../../decisions/migrations/client-ui-migration.md) 登记契约。
- **Boundary**（本轮显式排除或推迟）：
  - 不仿写自有 `ToolRow` React 组件或 CSS，不引入 `@deepseek-ai/dsh-client-ui-primitives` 到 `acp-provider` 的 `dsh.client.external`；
  - 不修改 Session statistics（Context 100% / TPS）和 MCP 工具返回给 ACP 的 `image`/`file` 结果块（两条 Loop 4 遗留债继续排除）；
  - 不修改宿主 `@deepseek-ai/dsh-client-ui-tool`（展开态悬停若出现原生 `Inspect` 按钮，点击跳轨迹页找不到原生 `tool/call` 记录属已知无害边界）；
  - 不新增 `acp-provider` 的 Storybook；不修改 `~/.dsh`、Nix flake 或 `pkgs.dsh-spinejit`。

## Interface and decisions

### 1. 不可逆架构决定

- **持久化事件与体量边界（Host → Session Journal）**：
  - Host 在活跃 turn 收到 ACP `tool_call` / `tool_call_update` 时，经 `appendPluginRecord(agent.session, 'plugin:acp-provider/tool-call', record)` 落盘（`ignorable`，不进 `deriveMessages()`），并**不再把 `[name: status]` 写入 `reasoning-delta`**；
  - `tool_call` 写 `phase: 'start'`，`tool_call_update` 写 `phase: 'update'`；Host 按 `toolCallId` 维护当前快照，过滤无可见变化的重复心跳；
  - `rawInput`、`output` 及每条 `diff.oldText` / `diff.newText` 落盘前按 **`16 KiB` 字节上限截断**并标记 `truncated: true`，避免大输出撑爆 session 日志。
- **共享原版 `ToolRow` 复用层落点（`@dsh-extensions/ui/host/tool-call-node`）**：
  - 放在 `packages/ui/src/host/tool-call-node.ts` 并通过 `packages/ui/package.json` `exports["./host/tool-call-node"]` 暴露（不进 barrel `.`），归类为与 `packages/ui/src/host/` 相同的受控宿主耦合；
  - 负责把通用 `ExternalToolCallRecord` 聚合并投影为宿主原版 `ChatNode<'tool-call'>`（`target: 'chat'`、`kind: 'tool-call'`、`visibility: 'visible'`、`groupTree: undefined`），从而零仿写复用原版 `ToolCallTree` / `ToolRow`、`turn-process` 自动折叠与顶部 `process-activity` 运行态条。
- **ACP → 原版 `ToolCallBlock` 映射契约**：
  - 运行中（`pending` / `in_progress`）且所属 turn 未关闭 → 产出 `StartedToolCall`（`phase: 'start'`）；
  - 终态（`completed` / `failed`）或所属 turn 已关闭（`location.turn.status === 'closed'`，异常中断自动收口为停止/错误态）→ 产出 `ToolResultNode`（`kind: 'tool-result'`）；
  - 为触发原版对应特化卡片视图，按以下规则规范化 `name`、`args` 与 `meta`：
    1. `kind === 'execute'` 且存在命令 → `name: 'bash'`，`args: { command, description, ...(workdir ? { workdir } : {}) }`（触发原版 `TerminalBlock`；若为 `failed` 则保留错误状态或退出标记）；
    2. 含 `diffs`（非空）或 `kind === 'edit'` → `name: 'edit'`，`args` 补 `file_path`（首路径），`meta: { diffs }`（触发原版 `DiffBlock` 与行尾 `+N -M`）；
    3. `kind === 'read'` 且存在路径 → `name: 'read'`，`args: { file_path, ...(offset ? { offset } : {}), ...(limit ? { limit } : {}) }`（触发原版单文件链接与 `openFile` 预览；可解析出行号窗口时按原版 `ReadMeta` 填充 `meta`）；
    4. `kind === 'search'` → `name: 'grep'`（含查询模式时）或 `'glob'`（触发原版搜索图标与标题）；
    5. 其余（MCP 工具、自定义工具、`think`、`fetch` 等）→ 保留原始 `name`（无名时回退 `title` 或 `kind`），交由原版 `GenericToolCard` → `ToolRow` 通用形态渲染输入 JSON 与输出文本。
  - 翻页窗口裁掉 `start` 仅剩 `update` 时软降级以首个可见事件 `seq` 建行，不抛错。
- **`packages/acp-provider` 双半插件配置**：
  - `package.json` 新增 `exports["./client"]: "./lib/client.js"`、`vite.client.config.ts`、`tsconfig.client.json` 与 `dsh.client: { platform: 'web', inject: ['@deepseek-ai/dsh-client-ui-conversation'] }`（无需 `external`，不依赖 `dsh-client-ui-primitives`）；
  - 客户端入口 `src/client/index.ts` 仅解析 `plugin:acp-provider/tool-call` 并调用 `createHostToolCallDefinition(...)` 注册到 `ctx.uiConversation.events`。
- **`scripts/check-client.mjs` 纯事件客户端支持**：
  - 在 `createContext` 中提供 `uiConversation.events.register` 桩；
  - 当插件未注册任何 slot 但注册了 ≥ 1 个 `uiConversation` event definition 时，视作合法的非 UI 客户端插件，不再强制要求 `<style data-plugin>`（仍严格校验 `window.__ModuleLoader__.load` 包装、`loaded.id === manifest.name`、零未声明 `require(...)`、合法 `apply` / `inject` 导出与卸载清理）；该支持同步登记在 [quality-gates.md](../../decisions/quality-gates.md)。

### 2. 核心接口样例

**Host 写入的插件记录载荷（`plugin:acp-provider/tool-call`）**：

```json
{
  "toolCallId": "call_3967231995520423409",
  "phase": "update",
  "name": "read_file",
  "kind": "read",
  "status": "completed",
  "title": "File package.json",
  "locations": [{ "path": "/home/.../package.json", "line": 1 }],
  "rawInput": "{\"Path\":\"/home/.../package.json\",\"StartLine\":1,\"EndLine\":3}",
  "output": "Showing lines 1-3 of 57\n1: {\n2:   \"name\": \"dsh-extensions\",\n3:   \"version\": \"0.0.0\",",
  "truncated": false
}
```

**共享宿主复用接口（`@dsh-extensions/ui/host/tool-call-node`）**：

```ts
export interface ExternalToolDiff {
  readonly path: string
  readonly oldText: string | null
  readonly newText: string
}

export interface ExternalToolLocation {
  readonly path: string
  readonly line?: number
}

export interface ExternalToolCallRecord {
  readonly toolCallId: string
  readonly phase: 'start' | 'update'
  readonly name?: string
  readonly kind?: 'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'other'
  readonly status?: 'pending' | 'in_progress' | 'completed' | 'failed'
  readonly title?: string
  readonly locations?: readonly ExternalToolLocation[]
  readonly command?: string
  readonly workdir?: string
  readonly description?: string
  readonly rawInput?: string
  readonly output?: string
  readonly diffs?: readonly ExternalToolDiff[]
  readonly truncated?: boolean
}

export interface HostToolCallDefinitionOptions {
  readonly kind: string
  readonly matchRecord: (event: SessionEventLike) => ExternalToolCallRecord | undefined
}

// 返回可直接传给 ctx.uiConversation.events.register(...) 的 Definition，
// 产出宿主原版 kind: 'tool-call'（ToolChatData），由官方 ToolCallTree / ToolRow 渲染。
export function createHostToolCallDefinition(
  options: HostToolCallDefinitionOptions,
): ConversationNodeDefinition
```

**`packages/acp-provider/src/client/index.ts` 极简接线**：

```ts
import type { Context } from '@deepseek-ai/cordis'
import { pluginRecordOf } from '@deepseek-ai/dsh-session'
import { createHostToolCallDefinition } from '@dsh-extensions/ui/host/tool-call-node'

export const inject = ['uiConversation']

export function apply(ctx: Context): void {
  ctx.uiConversation.events.register(
    createHostToolCallDefinition({
      kind: 'acp-tool-call',
      matchRecord: (event) => parseAcpToolCallRecord(pluginRecordOf(event)),
    }),
  )
}
```

## Acceptance

### Automated

- **Command**：`pnpm check:quality`
- **Cases**：
  1. **Host 事件落盘、去重、截断与思考区纯净（`packages/acp-provider`）**：
     - fake ACP 在 `session/prompt` 期间推送 `tool_call`（`in_progress`）与多次 `tool_call_update`（含无变化重复心跳、超 `16 KiB` 输出、`diff` 内容、命令执行与失败态）→ session 日志按序写入 `plugin:acp-provider/tool-call`（`ignorable`），过滤无变化重复心跳，超限文本截断并置 `truncated: true`；
     - **核心不变量**：`reasoning-delta` 不再含 `[name: status]` 文本，`session.deriveMessages()` 不含插件记录，`text-delta` 保持纯净。
  2. **共享原版 `ToolRow` 投影层（`packages/ui` 单测）**：
     - `createHostToolCallDefinition` 将同 `toolCallId` 的 `start` + `update` 聚合成单个 `target: 'chat'`、`kind: 'tool-call'` 节点，`anchorSeq` 锁定首次事件 `seq`；
     - 4 类工具映射契约验证：`execute` 产出合法 `bash` `StartedToolCall`/`ToolResultNode`（满足原版 `terminalCardModel` 期望字段）、`diff`/`edit` 产出带 `meta.diffs` 的 `edit` 节点（满足原版 `diffCardModel`）、`read` 产出带 `file_path` 的 `read` 节点、`search` 与通用/MCP 工具产出对应原版 `ToolCallBlock`；
     - 边界降级：翻页裁掉 `start` 仅剩 `update` 时正常建行；所属 turn 已 `closed` 但仍停在 `in_progress` 时收口为终态而非永久卡在运行中。
  3. **双半构建与 `check:client` 门禁**：
     - `pnpm -C packages/acp-provider run build` 产出 `lib/index.js` 与 `lib/client.js`；
     - `pnpm check:client` 全仓通过（验证 `dsh-acp-provider` 客户端注册了 `acp-tool-call` event definition、无未声明 external、卸载清理正常，且不破坏既有 slot 客户端包校验）；
     - 同步更新 [quality-gates.md](../../decisions/quality-gates.md)、[client-ui-migration.md](../../decisions/migrations/client-ui-migration.md)、[packages/ui/README.md](../../../packages/ui/README.md) 与 [packages/acp-provider/README.md](../../../packages/acp-provider/README.md)。
  4. **Smoke 回归**：
     - `packages/acp-provider/smoke.mjs` 升级断言 ACP `tool_call` / `tool_call_update` 写入 `plugin:acp-provider/tool-call`，且 `reasoning-delta` 与 `deriveMessages()` 均不受污染。

### Manual

将构建产物装入隔离 Web 实例（配真实 `agy acp`、`dsh-preset-kit`、`dsh-acp-provider`，对照组为同一仓库的 `standard` / `personal` 会话的原版 `ToolRow`）逐条核对以下红线：

- **红线 1（原版 `ToolRow` 一致性与自动折叠）**：在 `acp` 会话分别触发读文件、改文件与执行命令——界面直接由原版 `ToolRow` 渲染，行高、图标、running shimmer、`+N -M` diff 计数及展开后的 `TerminalBlock` / `DiffBlock` 与普通会话完全一致；思考区不再出现 `[tool: status]` 杂乱文本；回合结束后自动收进 DSH 原生执行过程折叠区。
- **红线 2（实时跳变、路径交互与刷新持久）**：工具执行时实时看到状态从运行中变为完成/失败（含顶部运行态提示）；单文件行支持点击打开文件预览与右键菜单；刷新页面后历史 ACP 工具行完整还原。
- **红线 3（移动端触控与零回归）**：窄屏 / `pointer: coarse` 下点按展开/收起、复制输出与滚动代码/diff 流畅无溢出；普通会话原生工具卡片与 ACP 既有 MCP 工具 / 审批 / 识图 / 文件上传均无回归。

## Key path

1. 核对并钉入所需类型依赖（如 `@deepseek-ai/dsh-client-ui-chat` 至 `catalog:` `0.2.2-rc.5`），按文档先行原则更新 [quality-gates.md](../../decisions/quality-gates.md) 并改造 [scripts/check-client.mjs](../../../scripts/check-client.mjs) 支持纯 `uiConversation.events` 客户端插件。
2. 在 `packages/ui` 实现 `@dsh-extensions/ui/host/tool-call-node`（`ExternalToolCallRecord`、`buildHostToolCallBlock`、`createHostToolCallDefinition`）及完整单测，覆盖 4 类工具映射、聚合、截断与异常收口。
3. 在 `packages/acp-provider` 落地 Host 侧 `plugin:acp-provider/tool-call` 落盘（去重、16 KiB 截断、移除 `reasoning-delta` 的 `[name: status]` 拼接）与浏览器半插件接线（`src/client/index.ts`、`vite.client.config.ts`、`tsconfig.client.json`、`package.json`），升级单测、`smoke.mjs` 与相关 README / 迁移文档；跑通全量 `pnpm check:quality`。
4. 独立审查：实现与自动化验收全部通过后，启动未参与编写的独立 sub-agent 对照本契约审查代码与测试；**每份审核报告首行必须标明 `Round N · change-id <id>`**；若有阻塞问题则修复并复审直至通过，最多 3 轮；超过 3 轮未收敛则立即停止并汇报，不再强改。
5. 交接复盘：独立审查通过且人工验收红线清单交付用户确认后，主动提示进入 `loop-iterate`。

## Review

### Against expectations

- **Met**：
  - 核心变更随 commit `vnoxwuxv` 落地：在 `packages/ui` 交付宿主复用模块 `@dsh-extensions/ui/host/tool-call-node`，将 `packages/acp-provider` 升级为双半插件（Host 将 ACP `tool_call` / `tool_call_update` 去重、按 16 KiB UTF-8 截断写入 `ignorable` 的 `plugin:acp-provider/tool-call`，停止向 `reasoning-delta` 拼 `[name: status]`；Browser 经 `ctx.uiConversation.events.register` 零仿写复用宿主原版 `ToolRow`），并改造 [scripts/check-client.mjs](../../../scripts/check-client.mjs) 支持纯事件客户端插件及同步更新 [quality-gates.md](../../decisions/quality-gates.md)、[client-ui-migration.md](../../decisions/migrations/client-ui-migration.md) 与两包 README。
  - 自动化验收 1 / 3 / 4 全部满足，2 部分满足（复盘独立实跑：`@dsh-extensions/ui` 36/36 单测含 `tool-call-node.test.ts` 11/11、`dsh-acp-provider` 81/81 单测含 `tool-calls.test.mjs` 4/4、`smoke.mjs`、Host+Client `typecheck`、`pnpm check:client` 11/11、`check:comments`、`lint` 全绿）：
    - 自动化 2 的两处有意收窄均受宿主原版信封契约约束：`read` 不伪造 `ReadMeta`（保留可点击 `file_path`，不触发原版 `ReadBlock`）；`search` 仅映射 `grep`、未落 `glob` 分支且不伪造 `SearchBlock` 的 `meta`。
  - Boundary 全部守住：未仿写 `ToolRow` UI/CSS、未引入 `dsh-client-ui-primitives` 到 `acp-provider`、未改宿主包、未动 Session statistics 与 MCP 多模态结果块、未碰 `~/.dsh` 或 Nix flake。
  - 独立审查 2 轮收敛（Round 1 `rework` 捕获空路径导致 Host/Browser 形状不一致并同轮修掉 `rawInput` 误解包、`locations: []` 不一致与 `check-client` 未校验 `buildViewNode` 可调用 → Round 2 `pass`），未超 3 轮上限。
  - 3 条真机 Manual 红线（原版 `ToolRow` 观感一致性与自动折叠、实时跳变/路径交互/刷新持久、移动端触控与零回归）已由用户签收为 **Met**。
- **Carried**：
  - 本轮细项（待后续触及对应模块时补齐）：截断测试补充超长 `rawInput`、两侧 diff 与 UTF-8 多字节边界用例；为 `createHostToolCallDefinition` 补真实 assembler 集成测试；为 `scripts/check-client.mjs` 补负向用例；升级 DSH 时留意 `appendPluginRecord` 的上游调用方约定。
  - 跨闭环遗留债（延续自 Loop 4）：Session statistics（Context 100% / TPS）偏差与 MCP 工具结果 `image` / `file` 块仍为纯文本占位。

### Environment and harness

- `main` 存量门禁漂移已由执行 agent 在独立提交 `qpxstxyy`（`chore(quality): clear the format drift and dead-code blockers`）中清零：修复 4 个无关文件的 `oxfmt` 漂移、将 `preset-kit/src/channel.ts` 的 `DiagnosticsState` 收为内部类型、将 `scripts/session-log.mjs` 接入 `package.json` 脚本入口；复核 `pnpm check:quality --only=format,dead-code` 全绿。
- 流程摩擦记录：本轮独立审查首次委派因 `review` 路由模型额度耗尽空转约 50 分钟，改走 `execute` 路由完成；模型路由与配额降级属于用户侧 `~/.dsh/crew.yaml` 配置，不入本仓。

### Input to the next loop

- **Big circle**：大圈目标不变，并在完成 Antigravity（`agy acp`）全链路（Loop 1–5）的基础上，自然延伸为验证并补齐 `dsh-acp-provider` 的多 harness 通用接入能力。
- **New starting point**：Loop 1–5 全部完成，全仓质量门禁恢复全绿。下一轮准备接入第二个 ACP harness（Qoder ACP），先以实测 wire 探针核实接口差异，再通过 `loop-discuss` 切出 Loop 6 最小闭环。
