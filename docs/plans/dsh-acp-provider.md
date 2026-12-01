# 计划：DSH 接入 ACP Provider（Antigravity / Gemini Super Agent 工作流）

状态（2026-12-03）：架构调研与契约核对已完成，进入**协议探针验证 → 分阶段实现**阶段。本文档覆盖目标工作流、四块模块边界、已知硬限制与未验证项；宿主侧 `~/.dsh` 与 Nix flake 改动仍遵循仓库边界，由用户按落点清单执行。

## 1. 目标工作流与设计原则

核心定位不是「用外部 ACP 替换整个 DSH」，而是把 **Antigravity（`agy acp`，主力 Gemini Neon）接入为 DSH 主会话可用的 Super Agent**：

1. **讨论**：用户在 DSH Web / Mobile 新建 `acp` preset 会话，与 Gemini Neon 讨论方案；该会话的模型选择器**只显示 ACP 提供的模型**（且不污染普通会话的全局默认模型），同时 Gemini 可通过 MCP 桥调用精选 DSH 工具。
2. **交接**：讨论定案后执行 `/handoff <任务>`（[dsh-handoff](../../packages/handoff/README.md)），Gemini 写出简报后自动在**执行 preset**（常规模型 + SpineJIT + DSH 全部沙箱/工具）拉起执行会话。
3. **复盘审核**：开启 [dsh-triggers](../../packages/triggers/README.md) 自动审核时，执行会话完成交付后自动投回 Gemini（父会话）复盘；Gemini 通过 MCP 桥调用 `trigger_signal` 提交 `rework` / `pass` / `needs_user`，驱动自动返工闭环。

三条硬约束（来自 DSH 0.2.2-rc.5、ACP v1/v2 与 `@spinejit/dsh-spinejit` 源码核对）：

- **ACP 不暴露上下文管理接口**：对话历史、LLM 上下文窗口、系统提示词与工具循环均为 Agent 私有；哪怕 ACP Session Compaction RFD 也只是单向进度/摘要通知。因此 **SpineJIT 无法也无需兼容 ACP**，按 `agentPreset` 干净旁路。
- **DSH 模型路由与 Preset 架构解耦**：`SessionController.modelCatalog()` / `selectModel()` 与 `ui-model-selection` 是全进程共享的，不感知 preset；且 `selectModel()` 会写回全局 `agentDefaultModel`。因此需要独立做一层 `preset ↔ provider` 门禁与客户端过滤。
- **不全局禁用 DSH sandbox**：DSH `bwrap` 沙箱只包裹 DSH 自身的 `bash`/`fs` 工具，不影响外部 `agy acp` 子进程；只需在 `acp` preset 里去掉 DSH 的 `bash`/`fs` 工具，并把界面上的权限 UI 与审批流对齐到 ACP。

---

## 2. 四块模块拆解与接口契约

### 模块 A：`packages/preset-models`（`dsh-preset-models`，独立通用包）

职责：在不 fork DSH 核心的前提下，实现 `preset ↔ provider` 双向隔离，并与 `dsh-handoff` 联动。与 `dsh-acp-provider` 拆包，便于后续复用。

- **已核实契约**：`@deepseek-ai/dsh-client-ui-model-selection` 在 `deepseek-harness` 中是叶子客户端插件，无下游包 `inject` 它；替换 `id: ui-model-selection` 行零副作用。
- **Host 侧**：
  - 配置结构（示例）：
    ```yaml
    presets:
      acp:
        allowProviders: ['acp-antigravity']
        default: { provider: 'acp-antigravity', model: 'gemini-...' }
        exclusive: true # 仅允许出现在声明它的 preset 中，其余 preset 自动隐藏与拒跑
    ```
  - `agent/created`：新建空白会话命中 `acp` preset 时，自动调用 `agent.model.select(default)`，防止继承全局 `agentDefaultModel`。
  - `agent/pre-step`：双向硬门禁——读取当前 session 的 `agentPreset` 与 `payload.modelSelection.provider`，越界直接拒跑并给出明确错误（即使绕过前端也守得住）。
  - 独立 HTTP 通道（`/dsh-preset-models`）：
    - `GET /rules`：向浏览器下发当前规则表；
    - `POST /select-model`：为 `exclusive` preset 的会话调用 `agent.model.select(selected)`，**绕过** `SessionController.selectModel()` 里的 `agentDefaultModel.saveSelection()`，避免在 ACP 会话选完 Gemini 后污染普通会话的默认模型。
- **Web 客户端侧**：
  - `cordis.patch.yml` 禁用 `packages/bundle/web-app` 的 `id: ui-model-selection` 行，替换为过滤版浏览器半插件（保持相同的 `ctx.modelDirectories` 服务、`conversation.input.model` slot 与 `/model` 命令契约）。
  - 读取 `sessions.binding(sessionId)` 的 `agentPreset` 投影，按 `/dsh-preset-models/rules` 过滤 `groups`：`acp` 会话只见 ACP 模型，普通会话彻底隐藏 ACP 模型；命中 `exclusive` preset 时改走 `/dsh-preset-models/select-model`。
- **`packages/handoff` 联动**：
  - 浏览器配置卡读取同一规则，切目标 Preset 时联动过滤模型列表；
  - 从 `acp` preset 会话发起 `/handoff` 时，目标 Preset 默认切到配置的执行预设（如 `standard`），而非继承 `acp`。

### 模块 B：`dsh-acp-provider`（`agy acp` 接入 + DSH Tools MCP 桥）

职责：把 `agy acp` 接入为 DSH 的 `LlmAdapter`（provider route 如 `acp-antigravity`），并向其透传精选 DSH 工具。

1. **进程与模型目录**
   - 宿主侧按需拉起并复用 `agy acp`（stdio NDJSON JSON-RPC）；鉴权沿用本机 `agy` 登录态（SSH/无头场景由用户运行 `agy acp --login`）。
   - `listModels()` / `resolveModel()` 从 `agy acp` 的 `configOptions` 动态映射当前账号可用模型与思考强度（`reasoningEffort`），不写死静态表。
2. **流式会话与持久化**
   - 每个 DSH `sessionId` 维护一个 `acpSessionId` 映射（存入 `storageDomain` 或 `pluginRecord`）。
   - 首次对话调 `session/new`（传 `cwd` 与本地 HTTP `mcpServers`）；DSH 重启或冷会话恢复时调 `session/resume`（若本机版本不支持则降级 `session/load` 或新建会话并回放摘要）。
   - `LlmAdapter.stream(options)` 只提取本轮新增的 `user` 消息发给 `session/prompt`，把 ACP 的 `agent_message_chunk` / `agent_thought_chunk` 映射为 DSH `text-delta` / `reasoning-delta`，把 `tool_call` / `tool_call_update` 进度折叠展示，结束时吐 `finish: { kind: 'stop' }`；取消信号联动 `session/cancel`。
3. **DSH Tools → 本地 HTTP MCP 桥**
   - ACP v2 规范已移除 `clientCapabilities.fs` / `terminal`，明确规定客户端工具统一走 `mcpServers`（`stdio` / `http`）。
   - 在本插件的本地回环端口（或 `webServer` 内部路径）提供带 per-session bearer token 的 Streamable HTTP MCP 端点，在 `session/new` / `session/resume` 时注入。
   - **工具暴露策略（排除冲突工具，尽量全量透传）**：默认排除与 `agy acp` 内建能力重叠的基础工具（如 `bash` / `pwsh` / `read` / `write` / `edit` / `apply_patch` / `glob` / `grep` / `pty` / `spine_*`），将其余非冲突 DSH 工具（`trigger_signal`、`web_research`、`checkpoint_task`、`crew`、`remote_exec`、`jj` worktree 等）尽量全部通过本地 HTTP MCP 桥暴露；同时记录导出工具的总字符/token 估算，并在接近 `agy acp` ~20k eager token 上限（#1530/#1531）时打印告警，支持显式 `allow` / `deny` 覆盖。
   - **关键不变量**：MCP 桥在 `LlmAdapter.stream()` 期间调用 DSH 工具（如 `trigger_signal`）时，传入当前活动的 `exec.agent` 与 `signal`，**不向 DSH session 日志追加 `tool/call` / `tool/result`**（避免破坏 `assistant/message` 之前的事件序契约）。`trigger_signal` 只需 `exec.agent` 和 open turn 即可记录裁决，回合结束后 `dsh-triggers` 自动推进下一轮。
   - 关注 `agy acp` #1534（预加载 MCP 首轮工具声明竞态），桥接层记录 `initialize` / `tools/list` 完成日志并在必要时做就绪确认。
4. **System Prompt 策略（不覆盖，只按需追加）**
   - ACP v1/v2 正式规范不提供修改 Agent system prompt 的标准字段（System Prompt RFD 的 `session/new.systemPrompt` 为演进能力，需探针确认本机 `agy acp` 是否支持）。
   - **不覆盖** Antigravity 原生基础提示词（避免破坏其内建工具与 Gemini 原生沟通体验），也**不透传** DSH 的 `HARNESS_IDENTITY` / `TOOL_BASH` 等无关段落；仓库规则（`AGENTS.md`）由 Antigravity 自行发现，`/handoff` 与 `dsh-triggers` 指令本来就走普通 `user` 消息，天然生效。
   - 若 `acp` preset 需要追加自定义 Super Agent 协作提示词，按三级降级注入：
     1. 本机 `agy acp` 支持 System Prompt RFD → `session/new` 的 `systemPrompt: { mode: 'append', content }`；
     2. 否则利用本地 HTTP MCP 桥 `initialize.result.instructions` 字段承载 DSH 协作/工具说明（探针实测是否被消费）；
     3. 兜底在新建 ACP 会话的首条 `session/prompt` 前附加极简 `<dsh-preset-instructions>` 块（仅一次，不重拼）。

### 模块 C：权限 UI 对齐 + DSH 原生审批与 `auto-permit` / `cmd-permit` 复用

职责：避免 ACP 会话出现「无效的 DSH 沙箱控件」，同时让 ACP 的权限确认复用现有的自动审批瀑布。

1. **权限模式 UI 对齐（零 DOM Patch）**
   - DSH 输入栏的权限按钮（`PermissionSelect.tsx`）由会话的 `permissions` 投影驱动，提供三档：`read-only` / `workspace-write` / `danger-full-access`，切换时由 `PermissionPresetService` 提交标准 `session/event`（`event.type === 'permission/preset'`，`event.data.preset`）。
   - 对 `acp` preset 会话，监听 `permission/preset` 事件并同步调用 `agy acp` 的 `session/set_config_option` 切换模式：
     - `read-only` → `plan`
     - `workspace-write` → `default`（或 `accept-edits`，按实测配置）
     - `danger-full-access` → `auto`
   - 在本仓 [packages/session-write-access](../../packages/session-write-access/src/client/index.tsx) 中识别 `agentPreset === 'acp'` 并隐藏「写入范围」按钮（该面板控制 DSH `bwrap` bind，不控制 `agy acp`）。
   - `acp` preset 以官方 `minimal` preset（仅含 `persona` + `persistent-shell`）为 `base`，关闭 `persistent-shell`（不挂载 DSH 自身的 `bash` / `fs` 工具，避免与 Antigravity 工具混淆）；全局 DSH sandbox 与普通执行会话保持 100% 不变。
2. **ACP `session/request_permission` → DSH `ctx.approval.request()`**
   - 当 `agy acp` 发出 `session/request_permission` 时，插件在当前 open turn 内调用 `ctx.approval.request({ agent, toolName: 'acp:...', reason, signal })`（已核实 `ui-approval` 不要求 `callId`，且 `ApprovalPanel` 预留了 `conversation.approval.detail` 子 slot）。
   - 取消联动：`signal` 触发时 `ctx.approval.request` 返回 `'cancelled'`，同步向 ACP 返回取消/拒绝并通知 `session/cancel`。
   - **本仓 `cmd-permit` 与 `auto-permit` 的轻量适配**：
     - 现状：[packages/auto-permit/src/index.ts](../../packages/auto-permit/src/index.ts#L155-L176) 与 [packages/cmd-permit/src/index.ts](../../packages/cmd-permit/src/index.ts#L108-L119) 仅处理 `req.toolName === 'bash' && req.callId !== undefined`，并从 session 日志反查 `tool/call` 证据；且放行/拒绝后会调 `deliverNotice(agent, ...)` 向 `agent.inject()` 注入消息。
     - 适配方案：新增一个轻量的同进程审批上下文传递接口（按 `ApprovalRequest` 引用或 `WeakMap` 携带 `{ source: 'acp', kind: 'command' | 'write' | 'tool', command?, paths?, summary }`）：
       1. `cmd-permit` 对 `kind === 'command'` 复用同一套 `denyShapes` 高危表与白名单；
       2. `auto-permit` 判官直接消费该结构化证据（shell 命令沿用现有判官，文件写如 `.dsh/handoff/*.md` 按工作区边界判定），高危/边界操作 `next()` 落回 DSH 原生审批卡（Web + `dsh-mobile` 开箱可用，写入 `approval/asked` / `approval/decided` 审计）；
       3. **ACP 来源的审批跳过 `agent.inject()` 通知**，防止本轮 `finish: stop` 后 `inbox.nextStep` 非空而在 DSH `agent-loop` 里多触发一次多余的 `session/prompt`。
   - 取舍说明：DSH 原生 `ApprovalOutcome` 仅含 `allowed-once` / `rejected` / `cancelled` / `unavailable`，没有 `allow-always`。因常规安全操作已由 `cmd-permit` / `auto-permit` 自动放行，落到人工审批卡的本就是边界/高危操作，只保留单次允许反而更安全。

### 模块 D：`@kabxx/dsh-spinejit` 按 Preset 旁路（Nix `pkgs.dsh-spinejit`）

实际生产通过 Nix 的 [pkgs/dsh-plugins/spinejit/package.nix](file:///home/sikongjueluo/.config/nixos/pkgs/dsh-plugins/spinejit/package.nix) 装配 `@kabxx/dsh-spinejit@0.1.4-kabxx.2`（挂在 [plugins.nix](file:///home/sikongjueluo/.config/nixos/home/ai/dsh/plugins.nix#L36) 全局列表，原 `~/Projects/spine-sdk-plugin` 已废弃）。

实施前先核对 `0.1.4-kabxx.2` 产物中 `cordis.patch.yml` 与 `dist/index.js` / `dist/display.js` 的实际挂载方式：

1. 若上游已支持按 preset 启用或自带跳过配置 → 直接在 `programs.dsh` 配置；
2. 若仍为 Host 单例且无跳过开关 → 按以下四点补齐 `disabledPresets: ['acp']`（可通过 Nix patch 或本仓薄包装插件拦截 `apply()`，避免维护完整 fork）：
   - `agent/created` 命中跳过 preset 时不创建 `SpineAgent`，后续 `session/event` / `agent/pre-step` / `agent/request` / `llm/stream` 自动 `next()` 直通；
   - 工具注册加 `{ when: ({ agent }) => !isDisabled(agent) }`；
   - 系统提示词改按 `context.agent` 返回空串；
   - `treeProjection` 对跳过列表中的 preset 不标记 `legacy: true`（避免前端 `spine-dock` 锁死输入框）。

---

## 3. 本机 `agy acp` 实测结果（2026-12-03，Antigravity ACP Server `1.5.13`）

已通过 `probe-agy-acp.mjs` 在本机完成 `initialize`、`session/new`、本地 HTTP MCP 握手与首轮 `session/prompt` 实测，协议契约已基本钉死：

1. **协议与能力**：`protocolVersion: 1`，支持 `promptCapabilities: { image: true, embeddedContext: true }`（`inputModalities` 可直接声明 `['text', 'image']`），`sessionCapabilities` 完整支持 `resume` / `load` / `close` / `list` / `additionalDirectories`。
2. **System Prompt 追加能力原生存在**：`initialize.agentCapabilities._meta.antigravity.systemPrompt.append === true`。实测本地 MCP 的 `initialize.result.instructions` 未被首轮回复消费，因此附加提示词应**首选 Antigravity 原生 `systemPrompt.append`**，兜底首条 `session/prompt` 前缀。
3. **模型与思考强度精确映射**：
   - `sessionNew.configOptions` 返回 `id: "model"`（基模型，如 `gemini-4-neon`、`gemini-4-carbon`、`gemini-4-hydrogen`、`gemini-pro-orchestrator-*`、`claude-opus-5-5`、`claude-sonnet-5-5`）与 `id: "thought_level"`（`low` / `medium` / `high` / `xhigh`）；
   - `sessionNew.models.availableModels` 返回展开后的 `model × effort` 组合（如 `gemini-4-neon-xhigh`、`claude-opus-5-5-high`、`gemini-pro-orchestrator-neon` 无后缀）。交叉两表即可在 `LlmAdapter.resolveModel()` 精确导出每个模型各自支持的 `reasoning.efforts`。
4. **权限模式 4 档齐全**：`configOptions`（`id: "mode"`）提供 `default` / `accept-edits` / `auto` / `plan`，与 DSH `PermissionSelect`（`read-only` → `plan`、`workspace-write` → `default`、`danger-full-access` → `auto`）1:1 对齐。
5. **流式块、Token 计费与上下文窗口全对齐**：
   - `agent_thought_chunk` → `reasoning-delta`，`agent_message_chunk` → `text-delta`；
   - `usage_update` 提供 `{ used, size: 1048576 }`（可映射为 `contextWindow`）；
   - `promptResult.usage` 提供 `{ inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens }`，与 DSH `TokenUsage` 全字段对齐。
6. **本地 HTTP MCP 一次通关**：`session/new` 传入 `type: 'http'` + `Authorization: Bearer ...` 后，`agy acp` 按 `server/discover` → `initialize` → `notifications/initialized` → `tools/list` 正常握手，首轮 prompt 立即识别工具（命名格式为 `mcp_<serverName>_<toolName>`，例 `mcp_dsh-probe_dsh_probe_echo`）。桥接层对 `server/discover` 返回 `-32601`、对 `/.well-known/oauth-protected-resource*` 返回 `404` 即可。

仅余 2 个细节在 Phase 3/4 联调时顺带核对：
- `session/new` 传入 `_meta.antigravity.systemPrompt.append` 的确切字段位置；
- 一次真实触发的 `session/request_permission` 报文中 `toolCall` 的命令/路径字段形状（用于 `cmd-permit` / `auto-permit` 提取证据）。

---

## 4. 分阶段实施路线

- **Phase 0（协议探针）**：用户在本机运行探针脚本，回传 `agy acp` 真实报文，冻结 `dsh-acp-provider` 的协议类型与配置映射。
- **Phase 1（SpineJIT 旁路 + Preset 骨架）**：先完成 `spine-sdk-plugin` 的 `disabledPresets` 与 0.2.2-rc.5 子代理适配，准备最小 `acp` preset `composition.yml`（去掉 DSH `bash`/`fs`/压缩插件）。
- **Phase 2（`dsh-preset-models` + `handoff` / `session-write-access` 联动）**：实现 Host 门禁、不污染默认模型的选模路由、过滤版 `ui-model-selection`、`session-write-access` 隐藏写入范围按钮，以及 `handoff` 配置卡联动。
- **Phase 3（`dsh-acp-provider` MVP）**：完成 `agy acp` 进程池、动态 `configOptions` 模型目录、`session/resume`、流式输出与取消联动。
- **Phase 4（MCP 桥 + 原生审批与 `auto-permit` 闭环）**：上线本地 HTTP MCP 桥透传精选 DSH 工具（首验 `trigger_signal` + `web_research`），打通 `PermissionSelect` ↔ ACP Mode 同步，以及 `session/request_permission` → `ctx.approval.request()` → `cmd-permit` / `auto-permit` 闭环。

## 5. 已知边界（如实记录）

- **前端替换面**：替换 `ui-model-selection` 意味着随 DSH 升级需复核 `@deepseek-ai/dsh-client-ui-model-selection` 的 `ctx.modelDirectories` 与 slot 契约（与仓库现有 `packages/ui/src/host` 钉版策略一致）。
- **ACP 内部工具展示**：`LlmAdapter` 的 `StreamChunk` 只有 `text` / `reasoning` / `tool-call`（DSH 自执行），ACP 内部执行的工具进度不会渲染成 DSH 原生 tool card，首版以流式状态/折叠文本呈现。
- **`agy acp` 20k eager MCP 上限**：透传的 DSH 工具必须保持精简白名单；不要把全部几十个 DSH 工具导出给 `agy acp`。
- **宿主落点**：本文档对应的插件与 preset 最终通过用户的 Nix flake / profile 配置启用；agent 只负责仓库内代码、构建与单测/smoke，不直接改动 `~/.dsh`。
