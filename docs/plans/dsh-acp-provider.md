# 计划：DSH 接入 ACP Provider（Antigravity / Gemini Super Agent 工作流）

状态（2026-12-03）：Phase 0 主机侧探针已完成；协议、SpineJIT、MCP schema 体量与模型选择客户端契约均有实测结论，进入分阶段实现前的冻结/审阅阶段。宿主侧 `~/.dsh` 与 Nix flake 改动仍遵循仓库边界，由用户按落点清单执行。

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
   - 首次对话调 `session/new`（传 `cwd` 与本地 HTTP `mcpServers`）；DSH 重启或冷会话恢复时先确保 MCP bridge 已监听，再调 `session/resume` 并传新的 `mcpServers` 地址。**本机 Antigravity ACP Server 1.5.13 已验证跨进程恢复与 MCP 重连可用**；`session/load` / 新建并回放摘要仅保留为旧版本不支持 `resume` 时的兼容降级。
   - `LlmAdapter.stream(options)` 只提取本轮新增的 `user` 消息发给 `session/prompt`，把 ACP 的 `agent_message_chunk` / `agent_thought_chunk` 映射为 DSH `text-delta` / `reasoning-delta`，把 `tool_call` / `tool_call_update` 进度折叠展示，结束时吐 `finish: { kind: 'stop' }`；取消信号联动 `session/cancel`。
3. **DSH Tools → 本地 HTTP MCP 桥**
   - ACP v2 规范已移除 `clientCapabilities.fs` / `terminal`，明确规定客户端工具统一走 `mcpServers`（`stdio` / `http`）。
   - 在本插件的本地回环端口（或 `webServer` 内部路径）提供带 per-session bearer token 的 Streamable HTTP MCP 端点，在 `session/new` / `session/resume` 时注入。
   - **工具暴露策略（按 `acp` preset 作用域自然收敛 + deny/allow 保护）**：MCP 桥读取的是 **`acp` agent 自身作用域**的 `ctx.tools.definitions(agentScope)`（而不是全局/其他 preset 的 57 个工具）。由于 `acp` preset 基于 `minimal` 且禁用 `persistent-shell`，DSH 的 `bash` / `fs` / `goal` / `schedule` / `workflow` / `plugin_manager` 等 preset 级工具本来就不会挂载进该作用域，实际可见的只有 Host 级工具（`trigger_signal`、`web_research`、`checkpoint_task`、`remote_exec`、`jj` worktree 等）以及用户显式加进 `presets.acp.plugins` 的工具（如 `crew`），自然大幅缩小体量。桥接层在此基础上仍默认 deny 与 `agy acp` 冲突的基础工具及 `spine_*`，记录紧凑 schema 字符/估算 token 并在逼近 ~20k eager 上限（#1530/#1531）时告警，支持显式 `allow` / `deny` 覆盖。
   - **关键不变量**：MCP 桥在 `LlmAdapter.stream()` 期间调用 DSH 工具（如 `trigger_signal`）时，传入当前活动的 `exec.agent` 与 `signal`，**不向 DSH session 日志追加 `tool/call` / `tool/result`**（避免破坏 `assistant/message` 之前的事件序契约）。`trigger_signal` 只需 `exec.agent` 和 open turn 即可记录裁决，回合结束后 `dsh-triggers` 自动推进下一轮。
   - 关注 `agy acp` #1534（预加载 MCP 首轮工具声明竞态），桥接层记录 `initialize` / `tools/list` 完成日志并在必要时做就绪确认。
4. **System Prompt 策略（不覆盖，只按需追加）**
   - ACP v1/v2 正式规范不提供修改 Agent system prompt 的标准字段（本机通过 `_meta.antigravity.systemPrompt.append` 扩展提供）。
   - **不覆盖** Antigravity 原生基础提示词（避免破坏其内建工具与 Gemini 原生沟通体验），也**不透传** DSH 的 `HARNESS_IDENTITY` / `TOOL_BASH` 等无关段落；仓库规则（`AGENTS.md`）由 Antigravity 自行发现，`/handoff` 与 `dsh-triggers` 指令本来就走普通 `user` 消息，天然生效。
   - **追加提示词首选已实测的 Antigravity 扩展字段**：`session/new` params 中 `_meta.antigravity.systemPrompt.append: string`，不覆盖原生提示词；实测 `initialize.result.instructions` 没有被首轮回复消费，不作为有效注入路径。若未来 ACP 版本不支持该扩展，再评估首条 `session/prompt` 前缀兜底。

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
   - 取舍说明：实测 `agy acp` 的 `session/request_permission` 本身只提供 `allow_once` 与 `reject_once` 两项，与 DSH 原生 `ApprovalOutcome`（`allowed-once` / `rejected` / `cancelled` / `unavailable`）**恰好 1:1 对应**，不存在功能折损；同时注意 JSON-RPC `id` 为字符串（如 `"1"`），响应时须原样保留 `id` 类型。

### 模块 D：`@kabxx/dsh-spinejit` 按 Preset 旁路（Nix `pkgs.dsh-spinejit`）

实际生产通过 Nix 的 [pkgs/dsh-plugins/spinejit/package.nix](file:///home/sikongjueluo/.config/nixos/pkgs/dsh-plugins/spinejit/package.nix) 装配 `@kabxx/dsh-spinejit@0.1.4-kabxx.2`（挂在 [plugins.nix](file:///home/sikongjueluo/.config/nixos/home/ai/dsh/plugins.nix#L36) 全局列表；原 `~/Projects/spine-sdk-plugin` 已废弃）。已只读检查 Nix store 中实际部署包 `/nix/store/1ibav7xla20nsvmfpbcw5r2h8plafs31-dsh-spinejit-0.1.4-kabxx.2/`：主插件 `apply(ctx)` 没有 `Config` / `disabledPresets`，`cordis.patch.yml` 是 Host 单例插入且没有行级 config；压缩插件是单独入口，另有自己的 config。

- `treeProjection.init()` 无参数且只返回 `null`，不会从 header 识别 preset；树 schema 也没有 `legacy` 字段。源码中 `legacy` 指早期消息正文内联 `[U#]` 的恢复逻辑，不是树状态。无 Spine 锚点的普通会话在已有 assistant 回复后恢复会抛 `SpineDshError`，所以 ACP preset 必须在创建/恢复 `SpineAgent` 之前旁路。
- 推荐由用户在 Nix 打包表达式里对实际 `dist/index.js` 做窄 patch，增加按精确 preset id 判断的 `disabledPresets` 并在 attach 调用点、全局 Spine 工具注册和 system prompt 装配处加 per-agent 门禁；不建议用本仓薄包装插件，因为 projection/provider 是进程级注册，二次注册易冲突。此项只记录落点，本仓不改 Nix。
- 不需改 `treeProjection` / 客户端 UI：跳过 Spine 后没有 Task 树，`spine-dock` 经 `showsTree` 检查自然不渲染。
- **不要为 ACP preset 重新启用 DSH 原生 compaction（也不要装 `spine-compact`）**：ACP 会话的上下文窗口与压缩由 `agy acp` 内部自行管理（`available_commands_update` 已含原生 `/compact`）。若在 ACP preset 启用 DSH 原生 compaction，它会向 `LlmAdapter.stream()` 发起总结请求并改写 DSH surface，不仅 `agy acp` 读不到，还会把总结 prompt 误灌进正在进行的 Antigravity 对话里。

---

## 3. 本机 `agy acp` 实测结果（2026-12-03，Antigravity ACP Server `1.5.13`）

已通过 `probe-agy-acp.mjs` 在本机完成 `initialize`、`session/new`、本地 HTTP MCP 握手与首轮 `session/prompt` 实测，协议契约已基本钉死：

1. **协议与能力**：`protocolVersion: 1`，支持 `promptCapabilities: { image: true, embeddedContext: true }`（`inputModalities` 可直接声明 `['text', 'image']`），`sessionCapabilities` 完整支持 `resume` / `load` / `close` / `list` / `additionalDirectories`。
2. **System Prompt 追加能力原生存在**：`initialize.agentCapabilities._meta.antigravity.systemPrompt.append === true`；详情探针已验证 `session/new` params 的 `_meta.antigravity.systemPrompt.append` 可生效，首选该原生扩展追加提示词。实测本地 MCP `initialize.result.instructions` 未被首轮回复消费，不应依赖；仅在未来版本不支持 append 时再评估首条 `session/prompt` 前缀兜底。
3. **模型与思考强度精确映射**：
   - `sessionNew.configOptions` 返回 `id: "model"`（基模型，如 `gemini-4-neon`、`gemini-4-carbon`、`gemini-4-hydrogen`、`gemini-pro-orchestrator-*`、`claude-opus-5-5`、`claude-sonnet-5-5`）与 `id: "thought_level"`（`low` / `medium` / `high` / `xhigh`）；
   - `sessionNew.models.availableModels` 返回展开后的 `model × effort` 组合（如 `gemini-4-neon-xhigh`、`claude-opus-5-5-high`、`gemini-pro-orchestrator-neon` 无后缀）。交叉两表即可在 `LlmAdapter.resolveModel()` 精确导出每个模型各自支持的 `reasoning.efforts`。
4. **权限模式 4 档齐全**：`configOptions`（`id: "mode"`）提供 `default` / `accept-edits` / `auto` / `plan`，与 DSH `PermissionSelect`（`read-only` → `plan`、`workspace-write` → `default`、`danger-full-access` → `auto`）1:1 对齐。
5. **流式块、Token 计费与上下文窗口全对齐**：
   - `agent_thought_chunk` → `reasoning-delta`，`agent_message_chunk` → `text-delta`；
   - `usage_update` 提供 `{ used, size: 1048576 }`（可映射为 `contextWindow`）；
   - `promptResult.usage` 提供 `{ inputTokens, outputTokens, cachedReadTokens, cachedWriteTokens, thoughtTokens, totalTokens }`，与 DSH `TokenUsage` 全字段对齐。
6. **本地 HTTP MCP 一次通关**：`session/new` 传入 `type: 'http'` + `Authorization: Bearer ...` 后，`agy acp` 按 `server/discover` → `initialize` → `notifications/initialized` → `tools/list` 正常握手，首轮 prompt 立即识别工具（命名格式为 `mcp_<serverName>_<toolName>`，例 `mcp_dsh-probe_dsh_probe_echo`）。桥接层对 `server/discover` 返回 `-32601`、对 `/.well-known/oauth-protected-resource*` 返回 `404` 即可。

### 3.1 Phase 0 后续探针结果（2026-12-03）

1. **实际部署的 SpineJIT**：检查的 Nix store 包为 `@kabxx/dsh-spinejit@0.1.4-kabxx.2`。主插件没有 `Config` / `disabledPresets`，导出的 `apply(ctx)` 只接收 `ctx`；`cordis.patch.yml` 无行级 config。`treeProjection.init()` 不读 header 且返回 `null`，Projection schema 没有 `legacy` 字段（包里的 `legacy` 只指旧消息中的 `[U#]` inline anchor）。非 Spine 会话已有 assistant 消息但缺 Spine anchor 时恢复会抛 `SpineDshError`，必须在 attach 前按精确 `agentPreset` 旁路。主插件还无条件注册全局 Spine 工具与系统提示词，因此绕过需同时按 agent 过滤工具和 prompt。推荐由用户在 Nix 打包表达式对实际 `dist/index.js` 加窄 patch，不用本仓薄包装插件；`spine-dock` / TUI 在没有 Task tree 时会自然不渲染，无需修改客户端。该 bundle 还全局禁用了若干 compaction 插件：ACP 组合若要压缩需考虑重新启用 DSH 原生 compaction，且不要挂载依赖 Spine attachment 的独立 `spine-compact`。
2. **system prompt、config option 与审批 wire**：`session/new` 的 params 顶层 `_meta.antigravity.systemPrompt.append` 生效，回复包含 `SYSPROMPT_OK_42`；`initialize.result.instructions` 没有被首轮回复消费。对应结构为：
   ```json
   { "_meta": { "antigravity": { "systemPrompt": { "append": "..." } } } }
   ```
   `session/set_config_option` 请求为 `{ sessionId, configId, value }`，响应为 `{ configOptions: [...] }`（刷新后的完整选项；`mode=plan`、`mode=default`、`thought_level=low` 均更新 `currentValue`）。实测的审批请求为：
   ```json
   {
     "jsonrpc": "2.0", "method": "session/request_permission", "id": "1",
     "params": {
       "sessionId": "b65db815-765f-44ac-973f-511cb5da4415",
       "toolCall": {
         "sessionUpdate": "tool_call", "toolCallId": "call_9919996201766134347",
         "name": "run_command", "args": { "CommandLine": "echo dsh_perm_probe", "WaitMsBeforeAsync": 5000, "toolSummary": "Run permission probe echo command" },
         "status": "pending", "kind": "execute", "title": "echo dsh_perm_probe",
         "rawInput": { "CommandLine": "echo dsh_perm_probe", "WaitMsBeforeAsync": 5000, "toolSummary": "Run permission probe echo command" }
       },
       "options": [
         { "optionId": "allow", "name": "Allow", "kind": "allow_once" },
         { "optionId": "deny", "name": "Deny", "kind": "reject_once" }
       ]
     }
   }
   ```
   客户端选择 deny 的 JSON-RPC 响应为 `{ "jsonrpc": "2.0", "id": "1", "result": { "outcome": { "outcome": "selected", "optionId": "deny" } } }`；`session/prompt` 正常 resolve、无文本回复，测试命令未执行。探针没有收集 prompt result，因此 `stopReason` 未验证。
3. **跨进程恢复与 HTTP MCP 重连**：第二个全新 `agy acp` 进程以新 localhost 端口成功 resume，使用的请求形状为：
   ```json
   {
     "sessionId": "<sessionId>", "cwd": "<cwd>",
     "mcpServers": [{ "type": "http", "name": "dsh", "url": "http://127.0.0.1:<new-port>/mcp" }]
   }
   ```
   恢复后的回复记得探针此前放入的测试码 `ALPHA_99`，并能使用 boot2 新注册的 `mcp_dsh_probe_boot2` 工具名。结论：`mcpServers` 必须在 resume 时以新 URL 重新提供，桥接需在 resume 前已监听。
4. **当前 DSH Tool schema 体量**：Host `Tool.listTools` 实测 57 个工具；排除实际存在的 `bash/read/write/edit/glob/grep` 与 `spine_open/close/next/spawn` 后为 47 个（计划中 `pwsh/apply_patch/pty` 当前均不存在）。紧凑 MCP `tools` 数组为 **43,947 字符 / 43,979 UTF-8 字节**，原始 57 项为 **57,194 字符 / 57,238 字节**。本机没有 Antigravity tokenizer；按仓库 `CHARS_PER_TOKEN=4` 估算过滤后约 10,987 tokens，按 3 字符/token 保守估算约 14,649，距 ~20k eager 上限约留 5.3k–9.0k；估算未含 MCP 名称前缀、transport、`initialize.instructions` 开销。仍须保留 allow/deny 与体量告警；优先审视较大的 `plugin_manager`（具 profile 修改能力）、`remote_exec`、`subagent`、`schedule_edit` 等是否应默认 deny。
5. **`ui-model-selection` 精确静态契约**：实际版本为 DSH `0.2.2-rc.5` 自带的客户端包。其 `dsh.client.platform` 为 `web`，`inject` 依赖 `dsh-api-session-controller`、`dsh-client-locale`、`dsh-client-ui-commands`、`dsh-api-remotes`，未声明 `external`；本仓构建规则不同，替代包仍须按本仓 `tooling/client` 精确处理宿主模块 external。客户端服务是 `ModelDirectoryResolver.directoryFor(sessionId)`，返回目录提供 `load/select/resetConnected/dispose`，目录 catalog 取自 `ctx.remote.session.modelCatalog()`。`conversation.input.model` 是 session-scoped 单槽，owner props 为 `{ locked }`；原插件还注册 label/options 子槽并注入 `available/directory/load/resolveText/select`。`/model` 经 `ctx.commandUi.register` 注册 `popupSelect`，options 与 onSelect 都按当前 session 取目录并选择 provider/model。**证据为安装包静态源码与产物**；未能做 live Slot tree/浏览器 graph 检查（本地 Web URL 要求鉴权），实现时仍需 runtime 验证。

---

## 4. 分阶段实施路线

- **Phase 0（协议探针）**：已完成本机 `agy acp` wire、SpineJIT、工具 schema 体量与 `ui-model-selection` 静态契约核查；合同细节见 §3 与 §3.1。
- **Phase 1（SpineJIT 旁路 + Preset 骨架）**：由用户在生产 Nix package expression 给已部署 `@kabxx/dsh-spinejit@0.1.4-kabxx.2` 加按精确 preset id 的 `disabledPresets` 窄 patch；准备基于 `minimal` 的 `acp` preset，关闭 `persistent-shell`，保持 DSH 原生 compaction 关闭且不装 `spine-compact`，按需在 `presets.acp.plugins` 中挂载 `crew` 等需要暴露给 Gemini 的 preset 级工具。
- **Phase 2（`dsh-preset-models` + `handoff` / `session-write-access` 联动）**：实现 Host 门禁、不污染默认模型的选模路由、过滤版 `ui-model-selection`、`session-write-access` 隐藏写入范围按钮，以及 `handoff` 配置卡联动。
- **Phase 3（`dsh-acp-provider` MVP）**：完成 `agy acp` 进程池、动态 `configOptions` 模型目录、`session/resume`、流式输出与取消联动。
- **Phase 4（MCP 桥 + 原生审批与 `auto-permit` 闭环）**：上线本地 HTTP MCP 桥透传精选 DSH 工具（首验 `trigger_signal` + `web_research`），打通 `PermissionSelect` ↔ ACP Mode 同步，以及 `session/request_permission` → `ctx.approval.request()` → `cmd-permit` / `auto-permit` 闭环。

## 5. 已知边界（如实记录）

- **前端替换面**：替换 `ui-model-selection` 意味着随 DSH 升级需复核 `@deepseek-ai/dsh-client-ui-model-selection` 的 `ctx.modelDirectories` 与 slot 契约（与仓库现有 `packages/ui/src/host` 钉版策略一致）。
- **ACP 内部工具展示**：`LlmAdapter` 的 `StreamChunk` 只有 `text` / `reasoning` / `tool-call`（DSH 自执行），ACP 内部执行的工具进度不会渲染成 DSH 原生 tool card，首版以流式状态/折叠文本呈现。
- **`agy acp` 20k eager MCP 上限**：当前按冲突工具过滤后的 47 项约 10,987–14,649 tokens（字符启发式区间，不是 Antigravity tokenizer 实测），表面余量约 5.3k–9.0k；尚未计 MCP 名称、transport 与 initialize 指令开销。上线仍须运行时计量/告警与 allow/deny，优先 deny 不需要的高权限或重复能力工具。
- **宿主落点**：本文档对应的插件与 preset 最终通过用户的 Nix flake / profile 配置启用；agent 只负责仓库内代码、构建与单测/smoke，不直接改动 `~/.dsh`。
