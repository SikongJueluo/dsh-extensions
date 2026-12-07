# Loop contract: ACP Preset 技能补全、图片与文件附件透传及检查脚本小修（Loop 4）

## Final goal

在 DeepSeek Harness 中以可复用的插件底座接入 Antigravity（ACP / Gemini Super Agent）工作流，实现「Preset 隔离 + 模型限定 + 精选 DSH 工具透传 + `/handoff` 与 `triggers` 自动复盘 + 原生审批复用」。

## Starting point

- Loop 1–3 核心 Host 能力均已在 `main` 就绪（详见 [1-preset-kit-and-plugin-sync.md](1-preset-kit-and-plugin-sync.md)、[2-acp-provider-mvp.md](2-acp-provider-mvp.md)、[3-mcp-bridge-and-approval.md](3-mcp-bridge-and-approval.md)）：`dsh-preset-kit` 与 `dsh-acp-provider`（通用注册底座、动态模型/思考强度目录、权限模式同步、持久化 `acp_provider` 域与 `session/resume`、LRU/空闲进程回收、本地 HTTP MCP 工具桥及原生审批与 `cmd-permit`/`auto-permit` 弱耦合复用）均已落地并通过自动化门禁。
- 本轮前置实测与源码核查结论（2026-12-06）：
  - **Skill 缺口根因**：`web` profile 由 `@deepseek-ai/dsh-web-app` 将 Host 全局层的 `@deepseek-ai/dsh-skill-filesystem` 设为 `disabled: true`，改由各具体 preset 自行挂载；`acp` preset 目前以 `plugins: []` 注册，导致 `acp` 会话缺失 depth 1 一级 skill、项目根目录 skill 与 preset 内置 skill（仅剩 `dsh-recursive-skills` 嵌套技能与全局 runtime skill）。`@deepseek-ai/dsh-skill-filesystem` 仅 `inject: ['skills']`，无 `ctx.fs` 时自动走 `node:fs/promises`。
  - **本机 `agy acp`（`1.5.23`）能力**：`initialize` 响应稳定返回 `agentCapabilities.promptCapabilities: { image: true, audio: false, embeddedContext: true }`；当前 `runtime.ts` 在 `connect()` 中未缓存 `agentCapabilities`，`adapter.ts` 硬编码 `inputModalities: ['text']` 并拒绝非文本块。
  - **DSH `0.2.2-rc.5` 图片与文件链路**：`LlmRuntime.adapterStream()` 按 `modelInfo.inputModalities` 保留或降级 `ImageBlock`，但会在调任何 `LlmAdapter.stream()` 前**无条件**将 `FileBlock` 投影成 `fileHandleText`（且路径依赖 `ctx.fs.processPathFromHostPath`）。`service.ts` 在 `step/start` 后已监听 `user/message` 追加事件，可直接保留当轮原始 `UserMessage` 以取回 `FileAttachmentRef` 与真实 `ctx.attachments.fileHostPath(ref)`。
  - **Harness 摩擦**：[scripts/check-quality.mjs](../../../scripts/check-quality.mjs) 的 `--only=` 解析未按逗号拆分，传入 `--only=format,comments,lint` 会直接报错退出。
- 本轮为纯 Host 变更（`packages/acp-provider` + `scripts/check-quality.mjs`），遵循 [AGENTS.md](../../../AGENTS.md)、[docs/decisions/comment-policy.md](../../decisions/comment-policy.md) 与宿主边界（不改 `~/.dsh` 或 Nix flake）。

## Minimum closed loop

- **Endpoint**：在 `packages/acp-provider` 中为 `acp` preset 默认挂载 `@deepseek-ai/dsh-skill-filesystem`、按后端 `initialize.agentCapabilities.promptCapabilities` 协商并打通用户输入的图片识别与文件上传透传（含纯图/纯文件无文字消息），同时修复 [scripts/check-quality.mjs](../../../scripts/check-quality.mjs) 的 `--only=` 逗号分隔支持。
- **Boundary**（本轮显式排除或推迟）：
  - 不做独立浏览器半插件工具卡片（自定义事件 + `conversation.chat.node`，留作独立 Loop 5）；
  - 不修改 Session statistics 的 Context window 100% 与 TPS 计算（TPS 受限于 ACP 无纯解码耗时且宿主单 step 挂钟计时；Context 占比涉及 `usage_update.used` 与整轮累计 `promptResult.usage` 的语义取舍，留待后续专门闭环或 Loop 5 再议）；
  - 不在 `acp` preset 中挂载 `@deepseek-ai/dsh-tool-skill`（仅提供用户 `/` 技能目录与显式 `/skill` 调用，不向 MCP 桥新增重复的 DSH `skill` 工具）；
  - 不做文件正文自动全量内联（`embeddedContext` / `resource`），统一走 `resource_link` + 带宿主机只读路径的文本句柄；
  - 不改动 MCP 工具返回给 ACP 的 `image`/`file` 结果块（维持现有文本占位符）；
  - 不修改 `~/.dsh`、Nix flake 或 `pkgs.dsh-spinejit`。

## Interface and decisions

### 1. 不可逆架构决定

- **`acp` preset 的 skill 挂载策略**：
  - `skills.enabled !== false`（默认启用）时，`definePreset` 的 `plugins` 默认声明 `{ id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' }`，透传可选 `customSkillDirs`，不挂载 `@deepseek-ai/dsh-tool-skill`；
  - `skills.enabled === false` 时 `plugins` 保持 `[]`。
- **图片能力协商与覆写**：
  - `AcpRuntime.connect()` 在完成 `initialize` 时解析并缓存 `agentCapabilities.promptCapabilities`（`image?: boolean`、`embeddedContext?: boolean`），随 `AcpCatalog` 暴露给 `AcpLlmAdapter`；
  - `listModels()` 与 `resolveModel()` 按「`spec.capabilities?.image` 显式覆写 ?? `catalog.promptCapabilities?.image` ?? `false`」决定 `inputModalities`（`['text', 'image']` 或 `['text']`）；不为单一厂商硬编码覆写。
- **图片预算与 fail-closed 规则**：
  - 未 offload 的 `ImageBlock` 通过 `ctx.get('attachments')?.readImageRequest(ref, { ...longEdgeDimensions(ref.width, ref.height, 2048), maxBytes: 10 * 1024 * 1024 }, signal)` 读取规范化压缩字节，按序发出 `requestImageHandleText(ref, version, access)` 与 ACP `{ type: 'image', mimeType, data: base64 }`（`access` 来自 `ctx.attachments.imageHostPath(ref)`）；
  - `block.offloaded === true` 时不读取字节，仅发出 `offloadedImageText(ref, access)`；
  - 后端不支持图片时，不发送 `image` 块，发出 `textOnlyImageText(ref)`；
  - 遇到未 offload 的 `ImageBlock` 且后端支持图片，但宿主未挂载 `ctx.attachments` 时，**fail-closed 抛 `LlmError(..., 'UNSUPPORTED_CONTENT')`**，绝不静默丢图。
- **文件上传透传（绕开 `LlmRuntime` 文本替换）**：
  - [service.ts](../../../packages/acp-provider/src/service.ts) 将 `stepInputs` 从 `Set<MessageId>` 升级为 `Map<MessageId, UserMessage>`，捕获 `step/start` 后追加的原始 `user/message`（含原始 `FileBlock` 引用），并在 `step/end` / `turn/end` 清理；
  - 组装 `session/prompt` 时结合当轮原始消息与 `options.messages`（以 `options.messages` 中的最新 `offloaded` 状态为准）：遇到 `FileBlock` 时读取 `ctx.get('attachments')?.fileHostPath(ref)`：
    - 若取得真实宿主机绝对路径，按序发出 ACP `{ type: 'resource_link', uri: pathToFileURL(hostPath).href, name: ref.name, size: ref.bytes }` 与 `{ type: 'text', text: fileHandleText(ref, hostPath) }`；
    - 若无法取得宿主机路径（`attachments` 缺失或 `fileHostPath` 返回 `undefined`），不伪造 `file://` URI，降级仅发出 `{ type: 'text', text: fileHandleText(ref, undefined) }`。
- **纯附件消息放行**：
  - `AcpTurn` 将 `text: string` 演进为 `prompt: readonly AcpPromptBlock[]`；仅在最终 `prompt` 为空时抛 `LlmError(..., 'INVALID_REQUEST')`，允许纯图片或纯文件（无文字）消息正常触发 `session/prompt`。
- **检查脚本参数兼容**：
  - [scripts/check-quality.mjs](../../../scripts/check-quality.mjs) 解析 `--only=` 时按 `,` 拆分并过滤空项，同时兼容重复传多个 `--only=`；未知步骤名仍报错并以退出码 `2` 退出。

### 2. 核心接口样例

**后端配置扩展（`AcpBackendSpec` / `BackendConfig`，`config: {}` 默认启用 `skills` 与自动图片协商）**：

```ts
export interface AcpSkillsConfig {
  readonly enabled?: boolean                 // 默认 true
  readonly customSkillDirs?: readonly string[]
}

export interface AcpCapabilitiesOverride {
  readonly image?: boolean                   // 不填时按 initialize.agentCapabilities.promptCapabilities.image 决定
}

// AcpBackendSpec / BackendConfig 新增可选字段：
// skills?: AcpSkillsConfig
// capabilities?: AcpCapabilitiesOverride
```

**发往 ACP `session/prompt` 的多模态 Wire 样例（文字 + 图片 + 文件）**：

```json
{
  "sessionId": "<acpSessionId>",
  "prompt": [
    { "type": "text", "text": "帮我看下这张截图和这份报告" },
    {
      "type": "text",
      "text": "[Image \"shot.png\" (1280x720, sha256:a1b2c3d4, request 1280x720): read-only normalized copy at \"/home/.../.dsh/attachments/...\"]"
    },
    {
      "type": "image",
      "mimeType": "image/png",
      "data": "<base64>"
    },
    {
      "type": "resource_link",
      "uri": "file:///home/.../.dsh/attachments/...",
      "name": "report.pdf",
      "size": 48120
    },
    {
      "type": "text",
      "text": "[File \"report.pdf\" (48120 bytes, sha256:e5f60718): verbatim read-only copy saved at \"/home/.../.dsh/attachments/...\". Read that path with your file tools when its contents are needed; copy it to a writable location before modifying it...]"
    }
  ]
}
```

**`scripts/check-quality.mjs` 调用形态**：

```sh
pnpm check:quality --only=format,comments,lint
pnpm check:quality --only=format --only=comments --only=lint
```

## Acceptance

### Automated

- **Command**：`pnpm check:quality`
- **Cases**（基于本地 fake stdio ACP 脚手架与真实/受控 `AttachmentStore` 替身，不依赖真实网络或账号）：
  1. **能力协商与覆写**：
     - fake ACP 在 `initialize` 返回 `promptCapabilities: { image: true }` → `listModels()` 与 `resolveModel()` 返回 `inputModalities: ['text', 'image']`；
     - 返回 `promptCapabilities: { image: false }` 或省略 → 返回 `inputModalities: ['text']`；
     - `capabilities.image: true` / `false` 显式覆写生效。
  2. **图片透传、纯图消息与边界保护**：
     - 发送「文字 + 图片」与「纯图片无文字」→ `readImageRequest` 收到 `{ ...longEdgeDimensions(w, h, 2048), maxBytes: 10 * 1024 * 1024 }` 与当前 turn `signal`，`session/prompt` 按序收到 `requestImageHandleText` 与 `{ type: 'image', mimeType, data }`（base64 与读取字节一致）；
     - `offloaded: true` 图片不调用 `readImageRequest`，仅发送 `offloadedImageText`；
     - 后端支持图片但宿主未挂载 `ctx.attachments` 时，发送未 offload 图片 fail-closed 抛 `UNSUPPORTED_CONTENT`。
  3. **文件上传透传与降级**：
     - 发送「文字 + 文件」与「纯文件无文字」→ 即使 `LlmRuntime` 已将 `options.messages` 中的 `FileBlock` 投影为文本，发往 `session/prompt` 仍按序收到 `{ type: 'resource_link', uri: 'file://...', name, size }` 与带真实 `fileHostPath` 的 `fileHandleText`；
     - `fileHostPath(ref)` 返回 `undefined`（或无 `ctx.attachments`）时，不发送 `resource_link`，仅发送 `fileHandleText(ref, undefined)`。
  4. **`acp` preset 的 `skill-filesystem` 挂载**：
     - 默认 `config: {}` 注册的 `acp` preset `plugins` 含 `{ id: 'skill-filesystem', name: '@deepseek-ai/dsh-skill-filesystem' }`，不含 `tool-skill`；
     - `skills.customSkillDirs` 透传进 `config.customSkillDirs`；`skills.enabled: false` 时 `plugins` 为 `[]`。
  5. **检查脚本与 Smoke 回归**：
     - `pnpm check:quality --only=format,comments` 与 `--only=format --only=comments` 均正确执行对应步骤；传入未知步骤名（含逗号列表中混入未知步骤名）仍以退出码 `2` 报错；
     - `packages/acp-provider/smoke.mjs` 升级覆盖图片与文件块透传及 `skill-filesystem` 预设声明。

### Manual

将构建产物装入隔离 Web 实例（配真实 `agy acp`、`dsh-preset-kit`、`dsh-acp-provider`，对照组为同一仓库的 `standard` / `personal` 会话）逐条核对以下红线：

- **可观察前置检查**：已登录浏览器打开 `/dsh-preset-kit/snapshot`，确认返回 JSON 且 `presets` 含 `acp`（`exclusive: true`）。
- **红线 1（Skill 补全）**：在 `acp` 会话输入 `/` 呼出技能列表，确认能看到原本缺失的 depth 1 一级 skill 与项目根 skill；触发一个 `/skill` 后 Gemini 按技能指令正常响应。
- **红线 2（图片识别）**：在 `acp` 会话分别发送「带文字截图 + 提问」与「纯截图无文字」，Gemini 准确读出图中内容，不报不支持图片，不退化为纯文本占位。
- **红线 3（文件上传）**：在 `acp` 会话上传一个本地文档或源码文件，Gemini 能读取真实内容并回答其中细节，不提示拿不到路径。
- **红线 4（零回归）**：顺手确认 MCP 工具调用（`web_research` / `trigger_signal`）与原生审批链路无回归。

## Key path

1. 修改 [scripts/check-quality.mjs](../../../scripts/check-quality.mjs) 支持 `--only=` 逗号分隔并验证；在 `packages/acp-provider` 中引入 `@deepseek-ai/dsh-attachment` 类型依赖（peer/dev），落地 `skills` 预设挂载、`initialize` `promptCapabilities` 缓存与 `capabilities.image` 覆写、多模态 `AcpPromptBlock`（`text` / `image` / `resource_link`）组装与 `smoke.mjs` / 单测升级，同步更新 `packages/acp-provider/README.md`；完成后跑通全量 `pnpm check:quality`。
2. 独立审查：实现与自动化验收全部通过后，启动未参与编写的独立 sub-agent 对照本契约审查代码与测试；**每份审核报告首行必须标明 `Round N · change-id <id>`**；若有阻塞问题则修复并复审直至通过，最多 3 轮；超过 3 轮未收敛则立即停止并汇报，不再强改。
3. 交接复盘：独立审查通过且人工验收红线清单交付用户确认后，主动提示进入 `loop-iterate`。

## Review

### Against expectations

- **Met**：
  - 核心变更随 commit `svulwwkz` 合入 `main`（14 文件），完整交付 `acp` preset 默认挂载 `@deepseek-ai/dsh-skill-filesystem`、基于 `initialize.agentCapabilities.promptCapabilities` 的图片能力协商与覆写、图片（`2048px / 10 MiB`）与文件（`resource_link` + 宿主机路径句柄）多模态透传（含纯图/纯文件无文字消息），以及 [scripts/check-quality.mjs](../../../scripts/check-quality.mjs) 的 `--only=` 逗号分隔支持。
  - Boundary 全部守住：未改 `src/mcp.ts`（MCP 工具结果图片/文件保持文本占位）、未引入浏览器半插件、未动 Session statistics、未做 `embeddedContext` 自动全文内联、未挂载 `@deepseek-ai/dsh-tool-skill`、未修改 `~/.dsh` 或 Nix flake。
  - 5 组自动化验收全部通过（复盘独立实跑 `dsh-acp-provider` 77/77 单测 + `smoke.mjs` + `typecheck`，`scripts/check-quality.mjs --only=format,comments,lint,suppressions` 与未知步骤名退出码 `2` 均通过；执行期另经真实 `agy acp` 端到端验证识图、文件读回、MCP 调用与审批）。
  - 独立审查 2 轮收敛（Round 1 `rework` 捕获 2 个逻辑缺陷：图片 offload 状态跨 occurrence 污染、文件透传测试未经过真实 `projectFilesToText()` 投影 → 修复并补齐回归用例 → Round 2 `pass`），未超过 3 轮上限。
  - 4 条真机 Manual 红线（`/` 技能列表补全、图片识别、文件读取、MCP + 审批零回归）已由用户全部正式签收为 **Met**。
- **Carried**：
  - `scripts/check-quality.mjs` 的 `--only=` 参数解析暂无持久化单测回归用例，留待后续需要改门禁时一并补齐。
  - 两条有意延后的跨闭环遗留债带入后续讨论：
    1. **Session statistics 偏差**：Context window 占用因整轮多步累计 `promptResult.usage` 与 `usage_update.used` 语义冲突常顶到 100%；TPS 因单 step 挂钟包含外部工具与审批等待而偏低。
    2. **MCP 工具结果多模态块**：`src/mcp.ts` 回传给 ACP 的 `image` / `file` 块目前仍降级为纯文本占位符。

### Environment and harness

- 已将本系列契约目录从 `docs/plan/` 统一迁入 `docs/plans/20261203-dsh-acp-provider/`。
- 已落地以下文档与约定小修（均为本轮暴露的真实摩擦）：
  - [AGENTS.md](../../../AGENTS.md)：在 `cordis_inspect_query` 说明旁补充「不要用 `listService` 静态目录判断第三方插件是否加载，也避免无参列目录以防 ~60KB spill」；在命令段补充迭代期可用 `pnpm check:quality --only=format,comments,lint,types,tests` 快速收敛、交付前跑全量。
  - [packages/acp-provider/README.md](../../../packages/acp-provider/README.md)：补充 adapter 测试约定——涉及文件或图片的用例必须先经宿主核心 `projectFilesToText` / `projectImagesForTextModel` 投影再喂给 adapter。
  - [docs/decisions/quality-gates.md](../../decisions/quality-gates.md)：在 §4.1 记录 Fallow 对 `*.test.mjs` 的边界（新增纯测试 fixture 导出须由 `smoke.mjs` 等已识别入口消费或收拢为非导出）。
- 注：执行期反馈的 `/tmp` 跨调用隔离问题已由后续 `session-tmp` 提交（`qrpkptoq`）在底层解决，无需在文档中标记 `/tmp` 不可用。

### Input to the next loop

- **Big circle**：大圈目标不变。
- **New starting point**：Loop 1–4 全部 Host 侧能力（Preset 隔离、ACP 多路复用引擎、本地 HTTP MCP 工具桥、原生审批与 `cmd-permit`/`auto-permit` 复用、Skill 补全、图片识别与文件上传透传）均已通过自动与真机验收并在 `main` 就绪。下一轮进入 **Loop 5：自定义工具卡片（`dsh-acp-provider` 升级为双半插件，增加浏览器半插件渲染 ACP 内部工具调用卡片）**，同时在 `loop-discuss` 决定是否顺带处理或继续排除 Session statistics 与 MCP 结果多模态块。
