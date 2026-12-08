# Loop contract: 多 harness `AcpDialect` 泛化与 Qoder ACP 内置接入（Loop 6）

## Final goal

让 `dsh-acp-provider` 成为多 ACP harness 通用底座，在 DeepSeek Harness 中以统一体验（Preset 隔离 + 模型与思考强度选择 + 精选 DSH 工具透传 + 原生审批 + 多模态附件 + 原版 `ToolRow` 工具过程展示）平滑接入 Antigravity、Qoder 等外部代理。

## Starting point

- Loop 1–5 已在 Antigravity（`agy acp`）上打通全链路并通过自动与真机验收，且全仓 `pnpm check:quality` 已恢复全绿（详见 [1-preset-kit-and-plugin-sync.md](1-preset-kit-and-plugin-sync.md) 至 [5-acp-tool-call-cards.md](5-acp-tool-call-cards.md)）。
- 2026-12-08 对本机 `qodercli 1.1.105 --acp` 的真实 wire 探针结论：
  - **已直接兼容的能力**：`protocolVersion: 1`、`sessionCapabilities.close` / `resume`、`promptCapabilities.image: true`、`mcpCapabilities.http: true`（无状态 Streamable HTTP + `Authorization: Bearer` 已完成 `initialize` → `tools/list` 握手）、`session/set_config_option` 返回完整更新后的 `configOptions`；`tool_call` / `tool_call_update` 的 `kind`、`status`、`title`、`rawInput.command`/`description`、`rawOutput` 与现有 [tool-calls.ts](../../../packages/acp-provider/src/tool-calls.ts) 对齐，工具名额外放在 `_meta.qoder.toolName`；CLI 参数 `--append-system-prompt` 实测对 `--acp` 生效。
  - **真正卡住接入的 3 处差异**：
    1. Qoder 宣告的权限模式为 `default` / `acceptEdits` / `auto` / `dontAsk` / `yolo`（**无 `plan`**），而 [service.ts](../../../packages/acp-provider/src/service.ts) 与 [types.ts](../../../packages/acp-provider/src/types.ts) 将权限模式硬编码为 `'plan' | 'default' | 'auto'`，导致 `read-only` 直接触发 `UNSUPPORTED_OPTION`；
    2. `session/new` 返回 `model.currentValue = "auto"` 但 `options` 仅包含真实模型（如 `smodel` / `Sonus (default)`），按现有 [dialect.ts](../../../packages/acp-provider/src/dialect.ts) 会产出非法 `defaultModel: "auto"`；且 `thought_level`（`reasoning_effort`: `none` / `low` / `medium` / `high` / `xhigh` / `max`，默认 `xhigh`）仅在切到具体模型后动态下发；
    3. [config.ts](../../../packages/acp-provider/src/config.ts) 仅内置 `antigravity`（默认启用），尚未登记 `qoder` 内置配置与 dialect。
- 本轮涉及 `packages/acp-provider`（Host 侧代码、单测与 README，不改浏览器半插件），遵循 [AGENTS.md](../../../AGENTS.md)、[comment-policy.md](../../decisions/comment-policy.md) 与宿主边界（不改 `~/.dsh` 或 Nix flake）。

## Minimum closed loop

- **Endpoint**：
  1. 在 `AcpDialect` 中补齐多 harness 必需的扩展点（`spawnArgs`、`modeFor`、支持 `probe` 的 `parseCatalog`、`toolName`），放宽 `AcpTurn.mode` 为后端模式 `string`，并修复通用 `parseCatalog` 在 `currentValue` 不在 `options` 时的默认模型回退；
  2. 在 `packages/acp-provider` 中实现 `qoderDialect` 并在 [config.ts](../../../packages/acp-provider/src/config.ts) 登记为内置模板，同时把两个内置后端统一改为**按 PATH 探测启用**：`antigravity` 探测 `agy`、`qoder` 探测 `qodercli`，探测不到可执行文件即不注册对应 preset/provider；显式出现 `backends.<id>` 且 `enabled !== false` 时无条件注册并补全 `agy acp` / `qodercli --acp`、`acp` / `acp-qoder` preset 与完整模型/思考强度目录；
  3. 补齐 Qoder 真实 wire 形状的 fake ACP 单测与 README 文档，保持 Antigravity 全链路零回归。
- **Boundary**（本轮显式排除或推迟）：
  - 不实现 `session/load` 重放抑制或 `session/close` 可选降级（Antigravity 与 Qoder 均原生支持 `session/resume` + `session/close`）；
  - 不修改 `packages/auto-permit` 提示词或专项改动 Antigravity 审批体验（留作后续独立闭环）；
  - 不解析或展示 Qoder 的 `_meta.quota.total_credits`，不动 Session statistics 与 MCP 工具结果多模态块；
  - 不在 `Config` schema 中新增 `dialect` 枚举字段（本轮按已知内置 ID `antigravity` / `qoder` 绑定内置 dialect）；不新增子进程 `env` 配置项；
  - 不改浏览器半插件与 `packages/ui`；不修改 `~/.dsh`、Nix flake 或 `pkgs.dsh-spinejit`。

## Interface and decisions

### 1. 不可逆架构决定

- **内置配置启用策略（[config.ts](../../../packages/acp-provider/src/config.ts)）**：
  - 两个内置后端统一按 PATH 探测启用：`antigravity`（`command: 'agy'`、`args: ['acp']`、`displayName: 'Antigravity'`、`presetId: 'acp'`、`dialect: antigravityDialect`）与 `qoder`（`command: 'qodercli'`、`args: ['--acp']`、`displayName: 'Qoder'`、`presetId: 'acp-qoder'`、`dialect: qoderDialect`）默认启用，但注册前只在 PATH 中探测对应命令是否可执行：探测不到时不注册，避免给未安装该 CLI 的用户塞一个不可用的 preset；探测只读 PATH 与可执行位、不启动子进程，失败时由 `dsh-acp-provider` logger 输出一行 info；
  - 显式出现 `backends.<id>` 且 `enabled !== false` 时**无条件注册**（显式条目不再探测，便于用绝对路径或让缺失在首次使用时暴露），并自动补全该内置后端的默认字段（用户显式字段覆盖默认值）；`enabled: false` 关闭。
- **权限模式映射归属 `AcpDialect`**：
  - `AcpTurn.mode` 与 `runtime.setMode` 回调返回类型由 `'plan' | 'default' | 'auto'` 放宽为 `string`（依然由 `SessionControls.set` 对照后端宣告的可用模式 fail-closed 校验）；
  - 默认映射（无 `dialect.modeFor` 时，含 `antigravityDialect`）：`danger-full-access → 'auto'`、`workspace-write → 'default'`、其余 `'plan'`；
  - `qoderDialect.modeFor`：`danger-full-access → 'yolo'`、`workspace-write → 'acceptEdits'`、其余 `'dontAsk'`。
- **通用 `parseCatalog` 兜底与动态 `thought_level` 探测**：
  - 通用 `parseCatalog(sessionNew)` 校验 `model.entries.length > 0`（空列表仍抛 `INVALID_CATALOG`）；若 `model.current` 在 `model.entries` 中则用作 `defaultModel`，否则回退到 `model.entries[0].id`；
  - `runtime.ts` 在 `catalog()` 临时会话与首次 `openSession()` 构造目录时，通过复用当前会话 `SessionControls` 的 `AcpCatalogProbe`（`probe.setModel(modelId)` 调用 `SessionControls.set` 并返回更新后的配置）供 `dialect.parseCatalog(response, probe)` 按需探测各模型的 `thought_level`，确保本地 `SessionControls` 与远端会话状态一致且零 LLM 额度消耗；
  - `qoderDialect.parseCatalog` 在 `probe` 存在时遍历 `model.entries`，对未带 `efforts` 的模型调 `probe.setModel(entry.id)` 读取动态出现的 `thought_level` 选项与默认档位，并将 `defaultModel` 对应的 `defaultEffort` 提升到 `AcpCatalog.defaultEffort`。
- **启动参数与工具名提取**：
  - `AcpRuntime.connect()` 启动 `AcpClient` 时使用 `spec.dialect?.spawnArgs?.(spec.args, spec.systemPromptAppend) ?? spec.args`；`qoderDialect.spawnArgs` 在 `systemPromptAppend` 非空时追加 `['--append-system-prompt', systemPromptAppend]`；
  - `AcpToolCallJournal` 支持可选 `toolName?: (wire: Record<string, unknown>) => string | undefined`，当 `tool_call` / `tool_call_update` 顶层无 `name` 时调用 dialect 兜底；`qoderDialect.toolName` 提取 `_meta.qoder.toolName`。

### 2. 核心接口样例

**`AcpDialect` 与 `AcpCatalogProbe`（[types.ts](../../../packages/acp-provider/src/types.ts)）**：

```ts
export interface AcpCatalogProbe {
  setModel(modelId: string): Promise<unknown>
}

export interface AcpDialect {
  readonly spawnArgs?: (
    baseArgs: readonly string[],
    systemPromptAppend?: string,
  ) => readonly string[]
  readonly modeFor?: (preset?: string) => string
  readonly sessionNewMeta?: (systemPromptAppend: string) => Record<string, unknown> | undefined
  readonly parseCatalog?: (
    sessionNewResult: unknown,
    probe?: AcpCatalogProbe,
  ) => AcpCatalog | Promise<AcpCatalog>
  readonly extractApproval?: (params: unknown) => ExternalCommandApprovalEvidence | undefined
  readonly toolName?: (wire: Record<string, unknown>) => string | undefined
}
```

**用户启用 Qoder 的最小配置（`cordis.patch.yml` / DSH Settings）**：

```yaml
backends:
  qoder:
    enabled: true
```

**Qoder `catalog()` 探测输出样例**：

```json
{
  "defaultModel": "smodel",
  "defaultEffort": "xhigh",
  "models": [
    {
      "id": "smodel",
      "name": "Sonus (default)",
      "defaultEffort": "xhigh",
      "efforts": [
        { "id": "xhigh", "name": "Extra High" },
        { "id": "high", "name": "High" },
        { "id": "low", "name": "Low" },
        { "id": "max", "name": "Max" },
        { "id": "medium", "name": "Medium" },
        { "id": "none", "name": "None" }
      ]
    }
  ]
}
```

## Acceptance

### Automated

- **Command**：`pnpm check:quality`
- **Cases**：
  1. **内置配置与双后端隔离**：
     - PATH 探测不到可执行文件时，`configuredBackends({ backends: {} })` 不返回任何内置后端；PATH 中同时存在可执行的 `agy` 与 `qodercli` 时返回 `antigravity` 与 `qoder`（内置默认值）；只存在 `qodercli` 时只返回 `qoder`；
     - 显式 `configuredBackends({ backends: { qoder: { enabled: true } } })` 在探测不到时仍返回 `qoder`（`command: 'qodercli'`、`args: ['--acp']`、`presetId: 'acp-qoder'`、`dialect: qoderDialect`），同理显式 `backends.antigravity` 在探测不到 `agy` 时仍返回 `antigravity`；`backends: { qoder: { enabled: false } }` 即使探测到也不返回 `qoder`；
     - 在同一测试宿主同时启用 `antigravity` 与 `qoder` 时，两个 preset（`acp` / `acp-qoder`）与 provider（`acp-antigravity` / `acp-qoder`）互不串台。
  2. **Qoder 真实 wire 形状全链路（fake ACP）**：
     - fake ACP 模拟 `qodercli 1.1.105`：`session/new` 返回 5 档模式（`default` / `acceptEdits` / `auto` / `dontAsk` / `yolo`，无 `plan`）、`model.currentValue = "auto"` 且 `options = [{ value: "smodel", name: "Sonus (default)" }]`（初始无 `thought_level`），切到 `smodel` 后返回 `reasoning_effort`（`none..max`，当前 `xhigh`）；
     - 断言 `catalog()` 产出 `defaultModel: "smodel"`、`defaultEffort: "xhigh"` 与完整 `efforts`；首次不经 `catalog()` 直接 `openSession` 发消息时，`SessionControls` 状态同步正常、无漂移；
     - 切换 DSH 权限 `read-only` / `workspace-write` / `danger-full-access` 分别准确发送 `dontAsk` / `acceptEdits` / `yolo`；
     - 配置 `systemPromptAppend` 时，子进程启动参数追加 `['--append-system-prompt', <text>]` 且 `session/new` 不带 `_meta.antigravity`；
     - 收到顶层无 `name`、仅带 `_meta.qoder.toolName` 的 `tool_call` 时，`plugin:acp-provider/tool-call` 记录正确带上 `name`。
  3. **通用回退不变量与 Antigravity 零回归**：
     - 通用 `parseCatalog` 遇到 `current` 不在 `options` 时回退首个模型；`options` 为空仍抛 `INVALID_CATALOG`；
     - 既有 Antigravity 全部单测、`smoke.mjs` 与 `pnpm check:client` 零回归。
  4. **文档同步**：
     - 更新 [packages/acp-provider/README.md](../../../packages/acp-provider/README.md)，补充 `backends.qoder` 启用配置样例与两家内置后端的权限模式映射对照。

### Manual

在自动探测到 `qodercli`（或显式配置 `backends.qoder`）的隔离 Web 实例中（配真实 `qodercli --acp`，对照同实例的 `Antigravity` 会话）逐条核对以下红线：

- **红线 1（Preset 与目录隔离）**：能切换到 `Qoder` preset，模型选择器仅出现 `acp-qoder` 模型（如 `Sonus (default)`）且可直接切换思考强度（`none..max`），原有 `Antigravity` preset 不受影响。
- **红线 2（工具卡片与权限同步）**：在 `Qoder` 会话触发读文件/执行命令，工具过程由原版 `ToolRow` 正常渲染；分别在 `read-only` / `workspace-write` / `danger-full-access` 下发消息均不报 `UNSUPPORTED_OPTION`（且 `read-only` 不改写文件）。
- **红线 3（HTTP MCP 与多模态零断链）**：在 `Qoder` 会话能发现并调用透传的 DSH MCP 工具，且识图或上传文件可用；原有 `Antigravity` 会话零回归。

## Key path

1. 在 `packages/acp-provider` 中扩展 `AcpDialect` / `AcpCatalogProbe`（`types.ts`、`config-options.ts`、`dialect.ts`、`runtime.ts`、`service.ts`、`tool-calls.ts`、`config.ts`），落地通用 `parseCatalog` 默认模型回退、`qoderDialect` 与 `backends.qoder` 内置模板，升级单测（含 Qoder wire 形状 fake ACP 场景）与 [packages/acp-provider/README.md](../../../packages/acp-provider/README.md)；完成后跑通全量 `pnpm check:quality`。
2. 独立审查：实现与自动化验收全部通过后，启动未参与编写的独立 sub-agent 对照本契约审查代码与测试；**每份审核报告首行必须标明 `Round N · change-id <id>`**；若有阻塞问题则修复并复审直至通过，最多 3 轮；超过 3 轮未收敛则立即停止并汇报，不再强改。
3. 交接复盘：独立审查通过且人工验收红线清单交付用户确认后，主动提示进入 `loop-iterate`。

## Review

### Against expectations

- Met：
  - `AcpDialect` 扩展点（`spawnArgs` / `modeFor` / `toolName` / probe 版 `parseCatalog`）与 `AcpTurn.mode` 放宽为 `string`，`SessionControls` 保持 fail-closed。
  - 通用 `parseCatalog` 回退（`current` 不在 `options` 时取首个模型；空列表抛 `INVALID_CATALOG`），Antigravity 目录输出零变化。
  - `qoderDialect`：`dontAsk` / `acceptEdits` / `yolo` 映射、`--append-system-prompt`、`_meta.qoder.toolName`、探测式 `thought_level` 与目录级 `defaultEffort`。
  - 内置启用策略按修订后的 PATH 探测实现：`agy` / `qodercli` 是可执行普通文件才注册，显式 `backends.<id>` 无条件注册，`enabled: false` 关闭；真实 PATH 下探测出两个内置后端。
  - 自动化验收：包内 9 文件 103 用例（其中 Qoder 22 例）；`pnpm check:quality` 14/14 ok；PATH 收窄到只有 Node 后仍全绿；真实 `qodercli 1.1.105` 零额度探针输出与契约样例一致。
  - 独立审查 3 轮内收敛：`Round 1 · rkkrxtqy` rework（目录顶层 `defaultModel` / `defaultEffort` 未断言、空目录未校验 `INVALID_CATALOG`）→ `Round 2 · rkkrxtqy` pass；启用策略修订后 `Round 3 · rkkrxtqy` rework（测试依赖环境 PATH、目录被当可执行文件、空 PATH 项丢失）→ `Round 3 verification · rkkrxtqy` pass。
  - 人工验收 3 条红线（Preset 与目录隔离、ToolRow 与三档权限、MCP 与多模态）由用户 2026-12-08 确认通过。
- Not met：无。
- Carried：内置后端被 PATH 探测跳过时用户看不到原因（只有 `dsh-acp-provider` logger 一行 info）；记为体验债务，留待后续 loop 讨论。
- 契约修订：实现期发现「qoder 默认关闭」与用户预期不符，经用户批准改为两个内置后端统一 PATH 探测（`tmwqyrku`），实现按修订后的契约验收；契约正文未回改，修订记录保留在契约页与本节。

### Environment and harness

- 委派约定写入 [AGENTS.md](../../../AGENTS.md)（`ymxxtsvv`）：跨文件/契约实现默认由 lead 做，worker 只接单文件或单测试类任务，任务描述不要求通读契约——本轮 3 个 execute worker 中 2 个上下文耗尽、零产出。
- 零额度真包探针 recipe 写入 [packages/acp-provider/README.md](../../../packages/acp-provider/README.md)（`usywwrwk`）：`initialize` → `session/new` → 方言目录 → `session/close`，不发 `session/prompt`；含 agent 沙箱下 `~/.qoder` 只读、需 HOME 副本的注意点。
- `loop-discuss` skill 增加「默认行为必进验收」硬约束与契约模板条目（`SikongJueluo/skills` 工作区改动，provenance 已 `just skill-record`；提交、推送与 Nix `just skills-update` + 重建由用户执行）。本轮暴露的正是这条：不可逆默认值写进了契约，但人工验收项没覆盖「安装后默认看到什么」，直到真机才发现与预期不符。

### Input to the next loop

- Big circle：不变——`dsh-acp-provider` 继续作为多 ACP harness 通用底座。
- New starting point：`rkkrxtqy`（实现）与 `tmwqyrku`（启用策略修订）已验收；下一圈候选从「探测跳过的可见性」与真实 wire 漂移（1.1.105 现在 `session/new` 直接返回 `smodel` + `mode` configOption + `reasoning_effort`，与契约记录形状不同）切入，在 `loop-discuss` 里定。
