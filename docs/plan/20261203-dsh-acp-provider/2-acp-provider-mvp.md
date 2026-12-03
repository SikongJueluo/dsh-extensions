# Loop contract: 通用 ACP Provider MVP（`packages/acp-provider`）

## Final goal

在 DeepSeek Harness 中以可复用的插件底座接入 Antigravity（ACP / Gemini Super Agent）工作流，实现「Preset 隔离 + 模型限定 + 精选 DSH 工具透传 + `/handoff` 与 `triggers` 自动复盘 + 原生审批复用」。

## Starting point

- Loop 1 已完成（见 [1-preset-kit-and-plugin-sync.md](1-preset-kit-and-plugin-sync.md)）：`packages/preset-kit`（`ctx.presetKit.definePreset` / `registerPolicy` / 模型隔离与过滤版 `ui-model-selection`）及 `packages/session-write-access`、`packages/handoff` 联动已全部就绪并通过 `pnpm check:quality`。
- Phase 0 已实测本机 Antigravity ACP Server `1.5.13` 完整 wire 契约（`initialize`、`session/new`、`_meta.antigravity.systemPrompt.append`、`configOptions` × `models.availableModels`、`session/set_config_option`、`session/request_permission` 字符串 `id`、跨进程 `session/resume` 与 `session/close`，详见 [docs/plans/dsh-acp-provider.md](../../plans/dsh-acp-provider.md) §3–§3.1）。
- 本轮为纯 Host 插件包，遵循 [AGENTS.md](../../../AGENTS.md)、[docs/decisions/comment-policy.md](../../decisions/comment-policy.md) 与宿主边界（不改 `~/.dsh` 或 Nix flake）。

## Minimum closed loop

- **Endpoint**：交付纯 Host 可安装 bundle `packages/acp-provider`（`dsh-acp-provider`，Cordis 服务 `ctx.acpProvider`），提供通用可插拔 ACP 引擎与内置 `antigravity` 默认后端，自动通过 `ctx.presetKit.definePreset` 注册 `acp` 独占 preset 与 `acp-antigravity` `LlmAdapter`，跑通动态模型/思考强度目录、多轮流式对话、权限模式同步、跨重启 `session/resume` 及 LRU/空闲进程内存回收。
- **Boundary**（显式排除或推迟到 Loop 3）：
  - 不做本地 HTTP MCP 桥（DSH 工具透传，如 `trigger_signal` / `web_research`）；
  - 不做 `session/request_permission` → `ctx.approval.request()` 桥接与 `cmd-permit` / `auto-permit` 适配（本轮一律 fail-closed 返回 `reject_once`）；
  - 不做独立浏览器半插件工具卡片（`plugin:acp-provider/tool-call` + `conversation.chat.node`），本轮工具进度折叠进 `reasoning-delta`；
  - 不做图片附件透传（本轮 `inputModalities: ['text']`）；
  - 不修改 `~/.dsh`、Nix flake 或 `pkgs.dsh-spinejit`。

## Interface and decisions

### 1. 不可逆架构决定

- **通用注册化架构（不绑死 Antigravity）**：
  - 核心引擎（`AcpRuntime` + `AcpLlmAdapter`）完全协议无关、零 vendor 硬编码；
  - 对外暴露 Cordis Service `ctx.acpProvider.registerBackend(spec)`，外部插件可注册任意 ACP harness（如未来 Claude Code / Codex ACP），随调用方 fiber 自动注销 `LlmAdapter`、`presetKit` preset 并关闭子进程；
  - 外部后端按实报能力支持。缺少思考强度就不展示；后端若不能表示所需权限模式，仍可读取目录，但在提交用户文本前明确报不支持，不静默放宽权限。
  - 可选方言层 `AcpDialect` 仅抽象 Phase 0 已实测的两个真实厂商差异点：`sessionNewMeta(append)` 与 `parseCatalog(sessionNew)`（不预埋猜测钩子）。
- **进程模型与两级内存回收**：
  - 每个已注册后端采用 **单长驻子进程按 `sessionId` 多路复用**（懒启动；异常退出后下次请求自动重拉并走 `session/resume`）；
  - **会话级 LRU 上限**（默认 `maxActiveSessions: 7`）：超限时对最久空闲（非运行中）会话调 `session/close` 释放进程内内存，但保留 `storageDomain` 映射，切回时自动 `session/resume`；
  - **进程级空闲关闭**（默认 `idleShutdownMs: 600_000`，10 分钟；`0` 表示不自动关）：所有会话空闲且无运行中 turn 超过阈值后优雅 `SIGTERM` 关闭子进程释放基础内存（~300MB），下次请求懒重启并恢复。
- **持久化存储**：使用 `ctx.storageDomain`（物理域 `acp_provider`；DSH 0.2.2-rc.5 的 `defineDomain` 不接受连字符，插件名仍为 `dsh-acp-provider`，键按 `(backendId, sessionId)` 隔离，值含 `{ backendId, acpSessionId, cwd, updatedAt }`），天然避免 DSH fork 子会话继承并污染父会话的 Antigravity 上下文。
- **`session/resume` 失败策略**：**fail-closed**，直接抛出带明确原因的 `LlmError`（提示用户开启新会话），绝不静默 `session/new` 丢上下文。
- **工具进度与未接审批兜底**：
  - ACP `tool_call` / `tool_call_update` 简短状态写入 `reasoning-delta`，保持 `text-delta` 纯净（不污染 `/handoff` 与 `dsh-triggers` 正文交付）；
  - 收到 `session/request_permission` 时必须原样保留 JSON-RPC `id` 类型（含字符串 id 如 `"1"`）并回复 `reject_once`（无则 `cancelled`）。

### 2. 核心接口样例

**Host Cordis Service（`ctx.acpProvider`）**：

```ts
export interface AcpCatalogModel {
  readonly id: string
  readonly name: string
  readonly efforts?: readonly { id: string; name: string }[]
  readonly defaultEffort?: string
}

export interface AcpCatalog {
  readonly models: readonly AcpCatalogModel[]
  readonly defaultModel?: string
  readonly defaultEffort?: string
  readonly contextWindow?: number
}

export interface AcpDialect {
  readonly sessionNewMeta?: (systemPromptAppend: string) => Record<string, unknown> | undefined
  readonly parseCatalog?: (sessionNewResult: unknown) => AcpCatalog
}

export interface AcpBackendSpec {
  readonly id: string
  readonly displayName: string
  readonly command: string
  readonly args: readonly string[]
  readonly presetId?: string              // 默认 `acp-${id}`（内置 antigravity 默认 'acp'）
  readonly handoffDefaultPreset?: string  // 默认 'personal'
  readonly systemPromptAppend?: string
  readonly maxActiveSessions?: number     // 默认 7
  readonly idleShutdownMs?: number        // 默认 600_000
  readonly dialect?: AcpDialect
}

// 外部插件注册自定义 ACP harness（返回 Cordis fiber disposer）
const dispose = await ctx.acpProvider.registerBackend(spec)
```

**精简插件行 `Config`（`config: {}` 即开箱启用内置 `antigravity` 后端）**：

```ts
export interface BackendConfig {
  enabled?: boolean              // 默认 true
  displayName?: string
  command?: string               // 内置 antigravity 默认 'agy'
  args?: string[]                // 内置 antigravity 默认 ['acp']
  presetId?: string              // 内置 antigravity 默认 'acp'，其他默认 `acp-${id}`
  handoffDefaultPreset?: string  // 默认 'personal'
  systemPromptAppend?: string
  maxActiveSessions?: number     // 默认 7
  idleShutdownMs?: number        // 默认 600_000
}

export interface Config {
  backends: Record<string, BackendConfig>
}
```

**内置默认映射约定**：
- Provider route：`acp-${id}`（`antigravity` → `acp-antigravity`）；
- `permission/preset` → ACP `mode`：`read-only → plan`、`workspace-write → default`、`danger-full-access → auto`；
- 控制类 RPC 超时（`initialize` / `session/new` / `session/resume` / `session/set_config_option` / `session/close`）：内置 `60_000` ms；`session/prompt` 受 `options.signal` 驱动，abort 时发 `session/cancel`。

## Acceptance

### Automated

- **Command**：`pnpm check:quality`
- **Cases**（均基于本地 fake stdio ACP 子进程脚手架，不依赖真实网络或账号）：
  1. **通用注册与回收**：默认 `antigravity` 后端及外部调用 `ctx.acpProvider.registerBackend(spec)` → 自动注册 `LlmAdapter`（`acp-<id>`）与 `presetKit` 独占 preset（含 `writeAccessUi: false`、`handoffDefaultPreset`）；fiber 卸载后同步移除 adapter、preset 并关闭子进程。
  2. **动态目录与思考强度交叉映射**：fake ACP 返回 Phase 0 实测形状的 `configOptions` + `models.availableModels` → `listModels()` / `resolveModel()` 精确导出各模型各自支持的 `reasoning.efforts`（区分 `xhigh` / `high` / 无档位）与 `contextWindow`。
  3. **流式对话、方言注入、取消与 fail-closed 权限**：
     - 首轮 `stream()` 仅提取末尾新增 `user` 文本触发 `session/new`，且 Antigravity dialect 正确传入 `_meta.antigravity.systemPrompt.append`；
     - `agent_thought_chunk` 与 `tool_call`/`tool_call_update` 进入 `reasoning-delta`，`agent_message_chunk` 进入纯净 `text-delta`，`promptResult.usage` 完整映射 `TokenUsage`；
     - `options.signal` 触发 abort → 发 `session/cancel` 通知并产出 `finish: { kind: 'aborted' }`；
     - 收到字符串 `id`（如 `"1"`）的 `session/request_permission` → 原样保留字符串 `id` 返回 `reject_once`。
  4. **模型与权限模式同步**：切换 `model` / `reasoningEffort` 或会话提交 `permission/preset`（`read-only` / `workspace-write` / `danger-full-access`）→ 自动调 `session/set_config_option` 同步 `model` / `thought_level` / `mode`。
  5. **跨重启恢复、fork 隔离与 fail-closed**：子进程重建后同 DSH `sessionId` 走 `session/resume` 续聊；新 `sessionId`（模拟 fork）走 `session/new` 不串改父会话；`session/resume` 报错时直接抛明确 `LlmError`（绝不静默 `session/new`）。
  6. **LRU 会话上限与空闲进程关闭**：`maxActiveSessions: 2` 顺序建 3 个会话 → 第 3 个触发对最久空闲的第 1 个调 `session/close`（保留 `storageDomain`），切回第 1 个时自动 `session/resume`；全部空闲超过 `idleShutdownMs` 后子进程退出，下次请求自动懒启动并恢复。

### Manual

将构建产物装入隔离 Web 实例（配真实 `agy acp` 与 `dsh-preset-kit`）后核对以下红线：

1. **真机端到端对话红线**：新建 `acp` 会话与 Gemini Neon 多轮对话，思考区可见推理与内部工具进度、正文纯净、上下文用量条正常。
2. **跨重启与安全红线**：重启 DSH 进程后切回同一 `acp` 会话继续对话仍保留上下文；切换权限模式生效；未接审批 UI 前触发命令权限请求被 fail-closed 拒绝、不静默执行。
3. **顺带关闭 Loop 1 遗留红线**：借真实 `acp` preset 一并复核 Loop 1 遗留的 4 条 Web/移动端红线（零污染、普通会话零退化、移动端触控、独立降级）。

## Key path

1. 新建纯 Host 包 `packages/acp-provider`（通用 `AcpClient` / `AcpRuntime` 进程与 LRU/空闲回收 + `storageDomain` 映射 + `AcpLlmAdapter` + `AcpDialect` 与内置 `antigravity` 方言 + `ctx.acpProvider.registerBackend` + `cordis.patch.yml` / `dev.patch.yml` + fake stdio ACP 自动化单测与 smoke），跑通 `pnpm check:quality`。
2. 独立审查：实现与自动化验收全部通过后，启动未参与编写的独立 sub-agent 对照本契约审查代码与测试；若有阻塞问题则修复并复审直至通过，最多 3 轮；超过 3 轮未收敛则立即停止并汇报。
3. 交接复盘：独立审查通过且人工验收红线清单交付用户确认后，主动提示进入 `loop-iterate`。
