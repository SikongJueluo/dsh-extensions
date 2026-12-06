# Loop contract: Preset Kit (`dsh-preset-kit`) 与模型/插件联动闭环

## Final goal

在 DeepSeek Harness 中以可复用的插件底座接入 Antigravity（ACP / Gemini Super Agent）工作流，实现「Preset 隔离 + 模型限定 + 精选 DSH 工具透传 + `/handoff` 与 `triggers` 自动复盘 + 原生审批复用」。

## Starting point

- DSH `0.2.2-rc.5` 运行时已提供一等 `ctx.agentPresets.register(definition)`（`plugins: []` 合法），且 `@deepseek-ai/dsh-client-ui-model-selection` 是无下游包依赖的叶子客户端插件（详见 [docs/plans/dsh-acp-provider.md](../../plans/dsh-acp-provider.md) §3.1）。
- Phase 0 探针已完成，`agy acp` 协议、已部署 `@kabxx/dsh-spinejit@0.1.4-kabxx.2` 与 `ui-model-selection` 静态契约已全部核实（详见 [docs/plans/dsh-acp-provider.md](../../plans/dsh-acp-provider.md)）。
- 仓库 `packages/session-write-access` 与 `packages/handoff` 均为本仓可安装 bundle，遵循 [AGENTS.md](../../../AGENTS.md) 与 [docs/decisions/comment-policy.md](../../decisions/comment-policy.md) 门禁；宿主 `~/.dsh` 与 Nix flake 不由本闭环直接修改。

## Minimum closed loop

- **Endpoint**：交付可安装的共享运行时服务包 `packages/preset-kit`（`dsh-preset-kit`，Cordis 服务 `ctx.presetKit` + 过滤版 `ui-model-selection` 客户端半插件），支持其他插件一键注册新 Preset 并声明「模型约束 + 插件特性开关」；同时完成 `packages/session-write-access` 与 `packages/handoff` 两个首批消费方联动。
- **Boundary**（本轮显式排除或推迟）：
  - 不做运行期修改已有官方/Nix preset 内部 `plugins` 树（继续归 DSH `cordis.patch.yml` / Nix `presets.nix` 管理）；
  - 不隐藏或侵入 `ui-conversation` 内置的 `PermissionSelect`（留作下一轮 `acp-provider` 映射 `agy acp` 的 `plan / default / auto` 模式）；
  - 不包含 `packages/acp-provider` 本体、`cmd-permit`/`auto-permit` 适配（下一轮闭环）；
  - 不直接修改宿主 `~/.dsh` 或 Nix flake 中的 `pkgs.dsh-spinejit`（宿主侧落点交用户执行）。

## Interface and decisions

### 1. 不可逆架构决定

- **包形态**：`packages/preset-kit` 为可独立安装的 DSH 双半插件 bundle（Host Service + Browser Client），同时导出 TypeScript 类型供其他插件消费。
- **三合一职责**：
  1. `definePreset`：封装 `ctx.agentPresets.register(...)` 注册新 Preset，并同时绑定其运行期策略，随调用方 Cordis fiber 自动卸载回收；
  2. `registerPolicy`：给已有 Preset（官方或 Nix 声明）附加运行期策略，不触碰其 `plugins` 树；
  3. 统一通过 `/dsh-preset-kit/*` 向所有浏览器半插件暴露生效快照与隔离选模端点。
- **规则合并优先级**：`dsh-preset-kit` 插件行 `config.policies`（用户 Nix / Settings 配置）**高于**插件代码注册的默认值（`features` 按 key 合并，`models` 字段级覆盖）；重复 `definePreset` 同一 `id` 时 fail-closed 抛错。
- **`features` 扩展机制**：采用与 DSH 一致的 TypeScript 声明合并（`export interface PresetFeatureMap`）+ 运行时校验 JSON 标量值（`boolean | string | number`）。首版内置 `writeAccessUi?: boolean` 与 `handoffDefaultPreset?: string`；未来新插件通过 `declare module 'dsh-preset-kit'` 扩展，无需修改 `preset-kit` 源码。
- **沙箱 UI 边界**：仅在 `packages/session-write-access` 中按 `writeAccessUi: false` 隐藏「写入范围」按钮；不修改官方 `ui-conversation` 的 `PermissionSelect`。

### 2. 核心接口样例

**Host 侧 Cordis Service（`ctx.presetKit`）**：

```ts
export interface PresetFeatureMap {
  writeAccessUi?: boolean
  handoffDefaultPreset?: string
}

export interface PresetModelPolicy {
  allowProviders?: readonly string[]
  exclusive?: boolean
  default?: { provider: string; model: string; reasoningEffort?: string }
}

export interface PresetPolicy {
  models?: PresetModelPolicy
  features?: PresetFeatureMap & Record<string, boolean | string | number | undefined>
}

// 1) 注册新 Preset + 策略（返回 Cordis disposer）
const dispose = ctx.presetKit.definePreset({
  id: 'acp',
  name: 'Antigravity (ACP)',
  description: 'Gemini Super Agent over ACP',
  order: 5,
  plugins: [],
  policy: {
    models: {
      allowProviders: ['acp-antigravity'],
      exclusive: true,
      default: { provider: 'acp-antigravity', model: 'gemini-4-neon' },
    },
    features: {
      writeAccessUi: false,
      handoffDefaultPreset: 'personal',
    },
  },
})

// 2) 给已有 Preset 附加策略（不动 plugins 树）
const disposePolicy = ctx.presetKit.registerPolicy('personal', {
  features: { writeAccessUi: true },
})

// 3) 同步查询与门禁
const policy = ctx.presetKit.policyFor('acp')
const verdict = ctx.presetKit.checkModel('acp', { provider: 'deepseek-official', model: 'deepseek-chat' })
// => { allowed: false, reason: 'Preset "acp" only allows providers: acp-antigravity' }
```

**浏览器通道（`/dsh-preset-kit/*`，走 `webServer.register` 相对路径以兼容 `dsh-mobile`）**：

```ts
// GET /dsh-preset-kit/snapshot
// => {
//   revision: number,
//   presets: Record<string, ResolvedPresetPolicy>,
//   exclusiveProviders: Record<string, string[]>, // providerId -> presetId[]
// }

// POST /dsh-preset-kit/select-model
// Body: { sessionId, provider, model, reasoningEffort? }
// 行为: 校验 checkModel + ctx.llm.resolveCallConfig 后调用 agent.model.select(selected)；
//       若当前会话 preset 声明 exclusive: true，跳过 ctx.agentDefaultModel.saveSelection()
// => { ok: true, selected } | { ok: false, error: { code, message } }
```

**默认约定**：
- 客户端通过 `cordis.patch.yml` 禁用 `id: ui-model-selection` 行，并由 `packages/preset-kit` 的浏览器半插件提供同等 `ctx.modelDirectories`、`conversation.input.model` 槽位与 `/model` popupSelect 契约；
- 消费方（`session-write-access`、`handoff`）在未安装 `preset-kit`（`/dsh-preset-kit/snapshot` 返回 404 或不可达）时优雅降级为既有默认行为，不报错。

## Acceptance

### Automated

- **Command**：`pnpm check:quality`
- **Cases**：
  1. **Preset 注册与回收**：调用 `definePreset({ id: 'acp', plugins: [], policy })` → `ctx.agentPresets` 存在 `acp`、`GET /dsh-preset-kit/snapshot` 含对应规则与 `exclusiveProviders` 反向索引；重复注册同 `id` 抛错；调用 `dispose()` 后 preset 与策略同步移除。
  2. **配置覆盖优先级**：代码注册 `handoffDefaultPreset: 'standard'`、插件行 `config.policies.acp.features` 覆盖为 `'personal'` → `policyFor('acp')` 返回 `'personal'` 且其余未覆盖字段完整保留。
  3. **Host 双向门禁与默认模型隔离**：
     - 空白 `acp` 会话创建 → `agent/created` 自动选中 `policy.models.default`；
     - `acp` 会话经 `POST /dsh-preset-kit/select-model` 切模 → `agent.model.current()` 更新，全局 `agentDefaultModel` 保持不变；
     - 绕过 UI 在 `acp` 会话发非 ACP 模型请求（或在普通会话发 `exclusive` ACP 模型请求）→ `agent/pre-step` 拒绝并返回原因。
  4. **模型选择器双向过滤（替代 `ui-model-selection`）**：catalog 同时含 `deepseek-official` 与 `acp-antigravity` → `acp` 会话的输入栏模型席位与 `/model` 仅显示 `acp-antigravity` 且选择走 `/dsh-preset-kit/select-model`；普通会话完全隐藏 `acp-antigravity` 且选择走原生 `session.selectModel`。
  5. **`session-write-access` 联动**：`writeAccessUi: false` 会话不渲染「写入范围」按钮；普通会话照常渲染；`/dsh-preset-kit/snapshot` 404 时默认渲染且无错误。
  6. **`handoff` 联动**：从 `acp` 会话发起 `/handoff` → 配置卡目标 Preset 默认切为 `handoffDefaultPreset`，模型列表跟随目标 Preset 过滤并在切换 Preset 时联动更新；未装 `preset-kit` 时保持原有「继承当前会话」行为。

### Manual

将构建产物装入隔离测试 Web 实例（含一个测试用 `acp` preset 与模拟/隔离 provider）后逐条核对以下红线：

1. **零污染红线**：在 `acp` 会话切换过模型后新建 `personal` 会话，默认模型必须仍是原非 ACP 模型。
2. **普通会话零退化**：在 `personal` / `standard` 会话里，`/model`、输入栏模型与思考强度选择、「写入范围」按钮、`/handoff` 行为均与改造前一致（仅隐藏 `exclusive` provider）。
3. **移动端红线**：窄屏 / `pointer: coarse` 触控下，过滤版模型选择器点按展开、选模型与思考强度、返回/关闭均顺畅，无 hover-only 死角，可点目标 ≥ 44px。
4. **独立降级红线**：不加载 `preset-kit` 时，单独运行 `handoff` 与 `session-write-access` 无报错、行为不变。

## Key path

1. 新建 `packages/preset-kit`（Host Service + `agent/created` / `agent/pre-step` 门禁 + `/dsh-preset-kit` 通道 + 替换 `ui-model-selection` 的浏览器半插件 + 完整单测与 smoke），并完成 `packages/session-write-access` 与 `packages/handoff` 的消费联动；自检跑通 `pnpm check:quality`。
2. 独立审查：实现与自动化验收全部通过后，启动未参与编写的独立 sub-agent 对照本契约审查代码与测试；若有阻塞问题则修复并复审直至通过，最多 3 轮；超过 3 轮未收敛则立即停止并汇报。
3. 交接复盘：独立审查通过且人工验收红线清单交付用户确认后，主动提示进入 `loop-iterate`。

## Review

### Against expectations

- **Met**：
  - 交付 `packages/preset-kit`（`dsh-preset-kit` 双半插件）及 `packages/session-write-access`、`packages/handoff` 首批消费联动，严格遵守本轮边界（未触碰官方/Nix preset 树、未侵入 `PermissionSelect`、未含 `acp-provider`、未改 `~/.dsh` 或 Nix flake）。
  - 自动化验收 6 条核心场景全部落地并经执行方实测 `pnpm check:quality` 13 项全过 + 第 3 轮独立审查无阻塞通过：
    1. `definePreset` / `registerPolicy` / `snapshot` 与 fiber 回收（因 DSH `ctx.agentPresets.register` 为异步，实现为 `async definePreset()`）；
    2. `config.policies[id]` 覆盖代码默认值（`features` 按 key 合并、`models` 按字段覆盖，校验有限 JSON 标量）；
    3. `agent/created` 空白会话默认选模、`POST /dsh-preset-kit/select-model` 隔离不污染 `agentDefaultModel`、`agent/pre-step` 双向门禁（因 DSH 0.2.2 `PreStepDecision` 仅支持 `{ kind: 'reject' }` 不带原因字段，拒绝原因记入 Host warn 日志）；
    4. 禁用官方 `ui-model-selection`，接管 `conversation.input.model` 与 `/model` popupSelect 按 `agentPreset` 双向过滤（且已修复 `RemoteResult` 失败传播）；
    5. `session-write-access` 按 `features.writeAccessUi === false` 隐藏「写入范围」按钮并支持 404/网络异常优雅降级；
    6. `handoff` 联动 `features.handoffDefaultPreset` 与目标 preset 模型过滤，未装 `preset-kit` 时保持原行为。
- **Carried**：
  - 4 条 Web / 移动端人工验收红线（零污染、普通会话零退化、移动端触控无 hover-only 死角、独立降级）尚未在真实隔离 Web 实例核验，带入下一轮接入 `acp-provider` 后一并真机联调确认。
  - 过程信号：独立审查打满 3 轮上限，说明本轮同时纳入「全新双半插件 + 官方客户端 UI 替换 + 2 个消费方联动」切口偏大；后续循环应切得更小。

### Environment and harness

- 已修复 [scripts/check-quality.mjs](../../../scripts/check-quality.mjs)：步骤失败时将完整输出写入 `.tmp/check-quality/<step>.log` 并在终端打印日志路径 + 有界头尾摘要（前 15 行 + 后 25 行），避免仅截尾 20 行丢掉实际报错根因。（注：本复盘会话终端沙箱服务不可用，脚本格式/注释门禁待宿主复跑 `pnpm check:quality --only=format,comments,lint` 核验。）
- `modelDirectories` Client API 契约暂不扩张全局检查器（已在 `preset-kit` 内部钉死类型与回归测试）；`pnpm install` 与全量 `check:quality` 避免并发及迭代期先跑 `--only=` 记为协作流程约定。

### Input to the next loop

- **Big circle**：大圈目标不变。
- **New starting point**：`dsh-preset-kit` 底座与 `session-write-access` / `handoff` 联动已就绪；建议下一轮切小闭环，直接进入 **Loop 2：`packages/acp-provider` MVP**（`agy acp` 进程管理 + `definePreset('acp')` 注册 + 动态 `configOptions` 模型/思考强度目录 + `session/resume` + 流式输出与取消联动），把本地 HTTP MCP 桥与原生审批 / `auto-permit` 闭环放到 Loop 3。

