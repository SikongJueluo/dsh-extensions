# Loop contract: 本地 HTTP MCP 工具桥与原生审批复用（Loop 3）

## Final goal

在 DeepSeek Harness 中以可复用的插件底座接入 Antigravity（ACP / Gemini Super Agent）工作流，实现「Preset 隔离 + 模型限定 + 精选 DSH 工具透传 + `/handoff` 与 `triggers` 自动复盘 + 原生审批复用」。

## Starting point

- Loop 1（[1-preset-kit-and-plugin-sync.md](1-preset-kit-and-plugin-sync.md)）与 Loop 2（[2-acp-provider-mvp.md](2-acp-provider-mvp.md)）已完成并通过全量 13 项 `pnpm check:quality`：`packages/preset-kit` 与 `packages/acp-provider`（通用 ACP 引擎、内置 `antigravity` 后端、动态目录、流式对话、权限模式同步、持久化 `acp_provider` 域与 `session/resume`、LRU 与空闲进程回收）均已就绪。
- Phase 0 已实测本机 Antigravity ACP Server `1.5.13` 的本地 HTTP MCP 握手（`type: 'http'` + `Authorization: Bearer ...`、`/.well-known/oauth-protected-resource*`、`server/discover`、`initialize`、`notifications/initialized`、`tools/list`、`tools/call`、跨进程 `session/resume` 换端口重连）与 `session/request_permission`（字符串 `id`、`toolCall.kind === 'execute'`、`CommandLine`、`allow_once` / `reject_once`）。
- 已核实 DSH `0.2.2-rc.5` 宿主契约：
  - `@deepseek-ai/dsh-tools` 的 `ToolExecutionPipeline` / `executeToolBatch` 在省略 `log` 参数时完整传入 `agent` 作用域、执行守卫、策略与输出渲染，且**不向 session 日志追加 `tool/call` / `tool/result`**（避免在 `assistant/message` 之前产生污染 `deriveMessages()` 的孤儿 `tool_result`）；
  - `@deepseek-ai/dsh-user-approval` 的 `ctx.approval.request(req)` 在 open turn 内记录 `approval/asked` / `approval/decided` 审计，并把同一份 `req` 对象引用沿 `'approval/request'` 瀑布下传给 `cmd-permit` → `auto-permit` → `ui-approval`。
- 本轮为纯 Host 变更（`packages/acp-provider` + 窄范围适配 `packages/cmd-permit` / `packages/auto-permit`），遵循 [AGENTS.md](../../../AGENTS.md)、[docs/decisions/comment-policy.md](../../decisions/comment-policy.md) 与宿主边界（不改 `~/.dsh` 或 Nix flake）。

## Minimum closed loop

- **Endpoint**：在 `packages/acp-provider` 中落地基于官方 `@modelcontextprotocol/sdk` 的本地回环 HTTP MCP 桥（透传 `acp` 作用域的非冲突 DSH 工具，打通 `trigger_signal` / `web_research` 等）与 `session/request_permission` → `ctx.approval.request()` 原生审批桥，并完成 `packages/cmd-permit` 与 `packages/auto-permit` 的弱耦合命令审批适配（跳过 `agent.inject()` 通知），端到端闭环「讨论 → `/handoff` → `triggers` 自动复盘 → 原生审批 / 自动审批」。
- **Boundary**（显式排除或推迟）：
  - 不做独立浏览器半插件工具卡片（`ignorable` 插件事件 + `conversation.chat.node`），本轮 MCP 与原生工具进度继续统一由 ACP `tool_call` / `tool_call_update` 进入 `reasoning-delta`；
  - 不做图片附件透传（维持 `inputModalities: ['text']`）；
  - 不修改 `auto-permit` 现有 Bash 判官系统提示词（`dsh-auto-permit-v8`），也不为非命令类 ACP 审批编写新 LLM 判官（非命令类一律直接 `next()` 落回 DSH 原生人工审批卡）；
  - 不碰 `packages/preset-kit` 客户端代码或 Storybook 视觉场景；
  - 不引入 Express / Hono 等重型 Web 框架，不修改 `~/.dsh`、Nix flake 或 `pkgs.dsh-spinejit`。

## Interface and decisions

### 1. 不可逆架构决定

- **MCP 协议栈（不重复造轮子）**：
  - 引入官方 `@modelcontextprotocol/sdk`（钉入 `pnpm-workspace.yaml` `catalog:` 与 `packages/acp-provider/package.json` `dependencies`，选择与仓库 `zod 4.6.6` 兼容的版本）；
  - 使用底层 `Server`（`ListToolsRequestSchema` / `CallToolRequestSchema`，直接透传 `ctx.tools.schemas(agent)` 的原始 JSON Schema，不二次转 Zod）+ `StreamableHTTPServerTransport`（无状态 JSON 响应模式）直接挂载到 Node 内置 `node:http`（`127.0.0.1:0` OS 随机端口）。
  - 薄 HTTP 外壳仅负责两项网关检查：非 `/mcp` 路径返回 `404`（含 `/.well-known/oauth-protected-resource*`），校验 `Authorization: Bearer <per-session-token>`（无效/已吊销返回 `401`），其余协议协商、分发与未知方法错误（含 `server/discover` → `-32601`）交由官方 SDK 处理。
- **MCP 工具暴露默认策略**：
  - 按当前 `acp` agent 作用域读取可见工具（`ctx.tools` 通过 `ctx.get('tools')` 可选消费，缺失时降级传 `mcpServers: []`）；
  - 默认应用内置最小冲突/高权限黑名单：`bash`、`read`、`write`、`edit`、`glob`、`grep`、`plugin_manager` 以及 `spine_*` 前缀；
  - 支持 `allow` / `deny` 配置覆盖（设 `allow` 时取可见且未被黑名单/deny 排除的交集）；按紧凑 JSON Schema 字符估算 token 并在超过阈值（默认 `16_000`）时打 warn 日志提醒（距 `agy acp` ~20k eager 上限留余量）；
  - 若过滤后无任何可暴露工具，则向 `session/new` / `session/resume` 传 `mcpServers: []`。
- **MCP 工具执行无日志污染**：
  - 收到 `tools/call` 时，仅当该会话存在活跃的 `session/prompt` turn 才放行（否则 fail-closed 返回错误）；
  - 经 `ToolExecutionPipeline`（省略 `log` 参数）携带活跃 `agent`、步骤 `toolSet`（若有）与当前 turn `AbortSignal` 执行，**严禁向 session 日志追加 `tool/call` / `tool/result`**；
  - `session/close` 或子进程停止时立即吊销该会话的 Bearer token；`session/resume` 时先确保本地 HTTP MCP 监听就绪，再签发新 token 并传入最新 `url` + `headers`。
- **原生审批桥与零包依赖弱耦合**：
  - `ctx.approval` 通过 `ctx.get('approval')` 可选消费；无 `ctx.approval` 或不在活跃 turn 内时，保持 Loop 2 的 fail-closed 行为（返回 `reject_once` / `cancelled`）；
  - 构造纯净 `ApprovalRequest`（不向 `req` 挂载多余可序列化字段，不干扰 `ui-approval` 远程序列化），同时在 `acp-provider` 内部用 `WeakMap<ApprovalRequest, ExternalCommandApprovalEvidence>` 暂存结构化命令证据，并经 `ctx.acpProvider.approvalEvidence(req)` 提供只读同进程查询；
  - `packages/cmd-permit` 与 `packages/auto-permit` 不新增对 `dsh-acp-provider` 的包依赖，沿用 `ctx.get('acpProvider')` 鸭子类型探测；仅在 `kind === 'command'` 时介入判断，非命令类直接 `next()` 交给 DSH 原生人工审批卡；
  - 外部来源审批（`suppressNotice: true`）在 `cmd-permit` 与 `auto-permit` 中**一律跳过 `deliverNotice` / `agent.inject()`**，杜绝 `finish: stop` 后因 `inbox.nextStep` 非空而多触发一次多余 `session/prompt`。

### 2. 核心接口样例

**后端配置扩展（`AcpBackendSpec` / `BackendConfig` 新增可选 `tools`，`config: {}` 默认启用）**：

```ts
export interface AcpToolsConfig {
  readonly enabled?: boolean           // 默认 true
  readonly allow?: readonly string[]   // 可选白名单：设置后仅暴露交集
  readonly deny?: readonly string[]    // 追加黑名单（叠加在内置冲突黑名单之上）
  readonly serverName?: string         // MCP server 名称，默认 'dsh'
  readonly warnTokenThreshold?: number // 默认 16_000
}
```

**`session/new` / `session/resume` 传入的 `mcpServers` 形态**：

```json
{
  "mcpServers": [
    {
      "type": "http",
      "name": "dsh",
      "url": "http://127.0.0.1:<ephemeral-port>/mcp",
      "headers": [{ "name": "Authorization", "value": "Bearer <per-session-token>" }]
    }
  ]
}
```

**`AcpDialect` 可选审批提取钩子与跨包弱耦合证据接口**：

```ts
export interface ExternalCommandApprovalEvidence {
  readonly kind: 'command'
  readonly command: string
  readonly workdir?: string
  readonly description?: string
  readonly sandboxPermissions: 'read-only' | 'workspace-write' | 'danger-full-access'
  readonly suppressNotice: true
}

export interface AcpDialect {
  readonly sessionNewMeta?: (systemPromptAppend: string) => Record<string, unknown> | undefined
  readonly parseCatalog?: (sessionNewResult: unknown) => AcpCatalog
  readonly extractApproval?: (params: unknown) => ExternalCommandApprovalEvidence | undefined
}

// AcpProviderService 同进程只读查询（内部 WeakMap<ApprovalRequest, ...>）
approvalEvidence(req: ApprovalRequest): ExternalCommandApprovalEvidence | undefined
```

- 默认通用审批提取器：识别标准 `toolCall.kind === 'execute'`，按序读取 `rawInput` / `args` 中的 `CommandLine` / `command`（以及可选 `Cwd` / `workdir`、`toolSummary` / `description`），并结合当前 DSH 会话权限档位填 `sandboxPermissions`。
- **`ApprovalOutcome` → ACP `session/request_permission` 回执映射**（原样保留 JSON-RPC `string | number` `id`）：
  - `'allowed-once'` → 选 `kind === 'allow_once'` 项返回 `{ outcome: { outcome: 'selected', optionId } }`（若选项不含 `allow_once` 则 fail-closed 拒绝）；
  - `'rejected' | 'unavailable'` → 选 `kind === 'reject_once'` 项返回（无则 `{ outcome: { outcome: 'cancelled' } }`）；
  - `'cancelled'` → 返回 `{ outcome: { outcome: 'cancelled' } }`。
- **`auto-permit` 边界保护**：当会话 `sandboxPolicy.mode === 'danger-full-access'` 导致无界写范围时，`auto-permit` 对 ACP 命令请求不抛错，直接安全 `next()` 退回人工审批卡。

## Acceptance

### Automated

- **Command**：`pnpm check:quality`
- **Cases**（基于本地 fake stdio ACP 脚手架 + 真实回环 HTTP MCP 握手，不依赖真实网络或账号）：
  1. **HTTP MCP 鉴权、工具过滤与体量告警**：
     - 宿主注册 `trigger_signal`、`web_research`、`bash`、`spine_open`、`plugin_manager` → `session/new` 下发带 per-session token 的 `mcpServers`；fake ACP 走真实 HTTP 调 `/.well-known/oauth-protected-resource` 得 `404`、错 token 得 `401`、`server/discover` 得 `-32601`、`initialize` + `tools/list` 仅返回 `trigger_signal` 与 `web_research`；
     - 显式 `allow` / `deny` 覆盖生效；超 `warnTokenThreshold` 打 warn 日志；无可用工具时 `mcpServers: []`。
  2. **MCP 工具执行无日志污染 + 取消与生命周期守卫**：
     - fake ACP 在 `session/prompt` 期间经 HTTP `tools/call` 调用 `trigger_signal`（及普通测试工具）→ 经 `ToolExecutionPipeline` 携带活跃 `agent` / `signal` 执行并把渲染结果回传 ACP；
     - 断言 session 日志**无**新增 `tool/call` / `tool/result`（不污染 `deriveMessages()`）；`session/prompt` abort 时工具内 `exec.signal` 同步取消；非活跃 turn 调 `tools/call` fail-closed 报错；`session/close` 后旧 token 立即吊销返回 `401`。
  3. **跨进程 `session/resume` MCP 重连**：
     - 子进程重启后起新回环端口与新 token，已有会话 `session/resume` 自动传入最新 `mcpServers` URL 与新 token；fake ACP 通过新端口完成 `tools/list` + `tools/call` 成功，旧 token 返回 `401`。
  4. **原生审批桥（`session/request_permission` → `ctx.approval.request()`）**：
     - `'allowed-once'` → 原样保留字符串 `id`（如 `"1"`）回 `allow_once`；`'rejected'` / `'unavailable'` → 回 `reject_once`；`'cancelled'` → 回 `{ outcome: { outcome: 'cancelled' } }`；
     - 宿主未挂载 `ctx.approval` 或选项缺 `allow_once` 时仍 fail-closed 拒绝；session 审计日志完整落盘 `approval/asked` / `approval/decided`。
  5. **`cmd-permit` / `auto-permit` 弱耦合复用与零二次回合**：
     - ACP `kind: 'command'` 请求走审批瀑布：`cmd-permit` 白名单命令直接 `'allowed-once'`、高危命令退回人工；`auto-permit` 判官消费结构化命令证据给出 `allow` / `defer`；
     - **核心断言**：无论放行还是退回，两者对 `suppressNotice: true` 请求**均不调用 `agent.inject()`**；非命令类 ACP 审批直接 `next()` 落回原生人工审批；未装 `acp-provider` 时原有 `bash` 审批路径零回归。
  6. **Smoke 回归**：`packages/acp-provider/smoke.mjs` 升级覆盖真实回环 HTTP MCP 工具调用与 `ctx.approval` 审批回执。

### Manual

将构建产物装入隔离 Web 实例核对以下红线：

- **可观察前置检查**：在同一 `web` profile 启用 `dsh-preset-kit`、`dsh-acp-provider`（及按需 `dsh-triggers`、`dsh-cmd-permit`、`dsh-auto-permit`），用已登录浏览器打开 `/dsh-preset-kit/snapshot`，确认返回 JSON 且 `presets` 含 `acp`（`exclusive: true`）后再开始后续验收。
- **Loop 3 新增红线**：
  1. **MCP 工具与 `/handoff` + `triggers` 自动复盘红线**：在 `acp` 会话中让 Gemini 调用 `web_research` 或完成一次 `/handoff` + `triggers` 复盘调用 `trigger_signal`，确认工具真实生效、复盘自动推进、会话历史无孤儿 `tool_result`。
  2. **原生审批与自动审批红线**：在 `workspace-write` 模式下触发一次 ACP 命令权限请求——白名单/低危命令由 `cmd-permit`/`auto-permit` 自动放行且**不再多跑一轮多余回复**；高危或非命令操作弹出 DSH 原生审批卡（Web + 移动端均可点允许/拒绝），点拒绝后命令未执行。
- **承接前两轮未签收红线**：真实 `agy acp` 多轮对话与重启 `session/resume`、`preset-kit` 修复后桌面及窄屏粗指针（`pointer: coarse`）工具栏无重叠且 ≥ 44px、普通会话零污染与零退化。

## Key path

1. 在 `pnpm-workspace.yaml` 与 `packages/acp-provider` 引入 `@modelcontextprotocol/sdk` 与所需 DSH peer/dev 类型，落地本地回环 HTTP MCP 桥（`Server` + `StreamableHTTPServerTransport` + per-session Bearer token + 作用域工具过滤 + 无 `log` `ToolExecutionPipeline` 执行 + `session/resume` 重连）与 `session/request_permission` → `ctx.approval.request()` 审批桥，并完成 `packages/cmd-permit`、`packages/auto-permit` 的弱耦合适配、自动化单测与 `smoke.mjs` 升级；变更稳定后跑通全量 `pnpm check:quality`。
2. 独立审查：实现与自动化验收全部通过后，启动未参与编写的独立 sub-agent 对照本契约审查代码与测试；**每份审核报告首行必须标明 `Round N · change-id <id>`**；若有阻塞问题则修复并复审直至通过，最多 3 轮；超过 3 轮未收敛则立即停止并汇报。
3. 交接复盘：独立审查通过且人工验收红线清单交付用户确认后，主动提示进入 `loop-iterate`。

## Review

### Against expectations

- **Met**：
  - 核心变更已随 commit `nuzlwskm` 合入 `main`，交付基于 `@modelcontextprotocol/sdk@1.24.3` 的本地回环 HTTP MCP 桥（[mcp.ts](../../../packages/acp-provider/src/mcp.ts)）、`session/request_permission` → `ctx.approval.request()` 原生审批桥（[approval.ts](../../../packages/acp-provider/src/approval.ts)、[client.ts](../../../packages/acp-provider/src/client.ts)、[runtime.ts](../../../packages/acp-provider/src/runtime.ts)）以及 `packages/cmd-permit`、[packages/auto-permit](../../../packages/auto-permit/src/external.ts) 的零包依赖弱耦合适配。
  - 边界基本守住：保持纯 Host 包、未建客户端工具卡片、维持 `inputModalities: ['text']`、未改 `auto-permit` 系统提示词、未改 `~/.dsh` / Nix flake / `pkgs.dsh-spinejit`。需如实备注两处细节：
    1. 源码仅用 `node:http` 且打包产物 `lib/index.js` 不含 `express`，但依赖树经 `@modelcontextprotocol/sdk@1.24.3` 间接引入了 `express@5.3.0` 与 `express-rate-limit@7.5.1`；
    2. 提交 `nuzlwskm` 误带入了无关计划文档 `docs/plans/20261204-preset-kit-model-menu-compat/1-host-menu-and-slot-parity.md`。
  - 6 项自动化验收逐条实测通过（`dsh-acp-provider` 60 项单测 + `smoke.mjs` + `typecheck`、`dsh-cmd-permit` 19 项单测 + `typecheck`、`dsh-auto-permit` 356 项单测 + `notice-order.mjs` + `typecheck`，以及 `oxlint`、`oxfmt --check`、`check:comments`、`check:suppressions`、`fallow` 均通过）：
    1. HTTP MCP 鉴权（`404` / `401` / `-32601`）、作用域工具过滤、`allow`/`deny` 覆盖、16k token 阈值告警、空列表 `mcpServers: []` 及后续回合动态补挂（`bridge.test.mjs`）；
    2. 经 `ToolExecutionPipeline`（无 `log`）执行工具并透传 guard 拒绝，断言无 `tool/call` & `tool/result`、`deriveMessages()` 仅为 `['user', 'assistant']`、非活跃 turn 拒跑、abort 同步取消与清理排空、`session/close` 吊销旧 token 返回 `401`；
    3. 子进程重启后 `session/resume` 换新端口与新 token 完成 `tools/list` + `tools/call`，旧 token 返回 `401`；
    4. 原生审批桥覆盖 5 种 outcome 与缺 `allow_once`、原样保留字符串/数字 `id`、无审批服务与非活跃 turn fail-closed、abort 取消审批及 `approval/asked` / `approval/decided` 审计；
    5. `cmd-permit` 与 `auto-permit` 复用命令证据并跳过 `agent.inject()`（`injected`/`appended` 均为空），`danger-full-access` 与非命令类退回人工，原生 `bash` 路径零回归；
    6. `packages/acp-provider/smoke.mjs` 实跑覆盖模型发现、真实回环 HTTP MCP 调用与原生审批审计。
- **Carried**：
  - Loop 3 及前两轮的真实隔离 Web 人工验收红线尚未逐项签收，继续带入后续联调确认。
  - 过程信号：仓库内无 Loop 3 独立审查的落盘记录（含 Loop 2 复盘约定的 `Round N · change-id <id>` 格式），且 `nuzlwskm` 误混入了另一条线的计划文档。
  - 真实使用新发现的缺口：`web` profile 将 Host 全局层的 `@deepseek-ai/dsh-skill-filesystem` 设为 `disabled: true`、改由各 preset 自行挂载，而 `acp` preset 以 `plugins: []` 注册，导致 `acp` 会话缺少 depth 1 一级 skill、项目根目录 skill 与 preset 内置 skill（界面仅剩全局 `dsh-recursive-skills` 扫出的嵌套 skill 与全局 runtime skill）；并入下一轮修复。

### Environment and harness

- 按用户确认，以下环境与流程项不在本轮修改，一并带入下一轮处理：
  - 修复 [scripts/check-quality.mjs](../../../scripts/check-quality.mjs) 的 `--only=` 解析，使其支持逗号分隔步骤名（并兼容重复传多个 `--only=`）。
  - 计划目录路径说明：`docs/plan/20261203-dsh-acp-provider/` 保持原位不挪，避免打断既有相对链接。
  - 流程约定：合入前以 `jj --no-pager show --stat` 核对变更文件边界，并在 `loop-iterate` 时同步记录独立审查轮次与结论。

### Input to the next loop

- **Big circle**：大圈目标不变。
- **New starting point**：Loop 1–3 核心 Host 能力（`preset-kit`、`acp-provider` MVP、本地 HTTP MCP 桥、原生审批与 `cmd-permit` / `auto-permit` 复用）均已在 `main` 就绪。下一轮切 **Loop 4（纯 Host 闭环）**：在 `acp` preset 补齐 `skill-filesystem` 挂载 + 打通图片识别与文件上传透传（读取后端 `promptCapabilities`，映射 DSH `image` / `file` 内容块）+ `scripts/check-quality.mjs` 逗号参数小修；自定义工具卡片（新增客户端半插件与事件模型）留作独立的 **Loop 5**。
