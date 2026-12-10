# Loop contract: 交接投递到已有会话

## Final goal

`/handoff` 成为任意两个会话之间一键续力的唯一入口：目标可以是新会话或已有会话，跨 workspace 也成立，人工最多只做一次审美判断。

## Starting point

- 上一轮已落地：卡片单页配置、模型→强度连续选择、子页返回、英文简报（六节 + matt 要素）、team/goal 开关、受限预设「由目标预设决定」、sidecar 重试闸门、审核循环绑定。
- 宿主现成原语：`ctx.sessionController.prompt({ sessionId, requestId, mode: 'queue' | 'steer', content })` 会把冷会话自动 resume、按 `requestId` 幂等、不要求父子关系，并拒绝 `origin === 'subagent'` 的会话；`ctx.sessionController.list()` 给 `sessionId / updatedAt / running / blank / origin / cwd / projections`（标题在 `projections.values.title`）。
- `sessionQuery.listSessions()` 无标题、无分页，不适合做选择器数据源；自己 `resume + followup` 会撞 `session/writer-held`，且 resume 出的 agent 绑在插件 fiber 上，HMR 或卸载即死。
- 已有会话的模型/预设由日志投影恢复（`modelSelection` / `agentPreset`），`goals.create` 要求 live agent 且已有 active goal 抛 `GOAL_ALREADY_EXISTS`，`agentTeams.setEnabled` 只能对 root——这些都说明投递模式不该碰目标的执行形态。

## Minimum closed loop

- Endpoint：卡片顶部先选「新建会话 / 投递已有会话」，两个 mode 的行集互斥：
  - 新建：模型、思考强度、预设、工作区、agent team、goal、自动审核（与今天完全一致）；
  - 投递：只有「目标会话」一行 + 摘要；模型/预设/工作区/team/goal/自动审核都不出现，也不进 payload。
  - 选投递时列出**非 origin、非 subagent** 的会话（标题可搜，标出运行中/冷/空白，显示 workspace 尾部），确认后把英文简报投递到目标。
- Boundary（本轮不做）：
  - fork 或复制历史；
  - 运行态回报（不在源会话等目标结果）；
  - 审核循环挂到已有会话；
  - 跨进程 / 远端会话（只列本进程 `sessionController.list()` 能看到的会话）；
  - 改目标的模型 / 预设 / 工作区 / team / goal；
  - 把简报复制进目标工作区。

## Principle and decisions

- **模式是「目标类型」而不是开关**：wire 新增 `delivery` 块（`defaultMode` + 可选会话行），答案里投递是 `{ mode: 'session', sessionId }`；新建模式沿用今天的 payload（`mode` 缺省视为 `new`）。这样工作区天然只属于新建模式，不存在「已有会话 + 目标工作区」的组合。
- **交付只走 `sessionController.prompt`**：`mode: 'queue'`（不打断目标当前回合），`content` 是投递模板 + 简报全文；`requestId` 由交接 id 派生（`handoff:<brief 文件名>`），重试重投同一个 `requestId`，宿主侧去重。
- **投递模板是独立的一份英文提示**，不复用新建版 bootstrap：说明「本会话收到来自 <源会话> 的交接简报，你的历史仍然有效；简报自包含，冲突时以当前工作区与最新状态为准」，附六节简报，末尾仍要求直接开始 Task。
- **不写目标工作区**：简报文件留在源侧，消息里只引用路径；跨工作区判定从「目标 workspace」改成「目标会话 cwd ≠ 源 cwd」，沿用现有 cross 提示。
- **回执即结束**：投递成功后源会话收到一条可见通知（目标标题、session id、简报路径），交接结束，不挂运行态。
- **失败可见且不吞**：目标已删除 / 目标为 subagent 会话 / 宿主没有 sessionController → 源会话可见报错，sidecar 不标记完成，交接不假装成功。
- **sidecar 记录投递目标**：`delivery: { sessionId, title?, requestId }`，重试沿用；旧记录（无该字段）行为不变。
- 新建模式的解析链、team/goal、审核循环、受限预设逻辑一行不动。

## Acceptance

- Automated:
  - Command: `pnpm typecheck` + `pnpm -C packages/handoff test` + `pnpm lint` + `pnpm check:comments`；动过客户端产物再跑 `pnpm check`；交付前 `pnpm check:quality`。
  - Cases:
    - 卡片（`test/client.test.mjs`）：切到「投递已有会话」后模型/预设/工作区/team/goal/审核行全部消失，出现会话行；搜标题能过滤；提交 payload 为 `{ mode: 'session', sessionId }` 且不含 choice/preset/workspace/team/goal/review。
    - 卡片：切回「新建会话」后行集恢复、payload 与今天一致（不含 `mode` 或为 `new`）。
    - 会话行渲染：`running` / `blank` / 冷会话各带自己的标记；没有可投递会话时给出空态说明而不是空列表。
    - 宿主投递（`test/preferences-presets.test.mjs` 或新 `test/delivery.test.mjs`）：`--to <id>` 走通时 `sessionController.prompt` 恰被调用一次，参数含 `mode: 'queue'`、稳定的 `requestId`、内容含 `[handoff]`、源会话 id、简报全文。
    - 幂等：`/handoff` 重试（同一 brief 文件）重投同一个 `requestId`；sidecar 的 `delivery.requestId` 与调用一致。
    - 失败：目标不存在 / 目标为 subagent 会话 → 可见报错、`prompt` 未被调用、sidecar 未标记完成。
    - 新建模式回归：team/goal/review 的行为与上一轮完全一致（在投递模式下它们 0 次调用）。
    - 回归：现有 host 与 client 测试全绿。
- Default behaviour:
  - 默认仍是「新建会话」；不选投递时一切与今天一致。
  - 宿主没有 `sessionController`（无投递能力）时，卡片不显示模式切换。
  - 会话列表为空（或只有 origin/subagent）时模式切换仍可用但投递给出空态说明。
- Manual（审美判断）：模式切换与会话选择器的观感；用 `pnpm shot handoff-picker--delivery --theme light` 交样本。

## Key path

1. 数据与 wire：`SessionSummaryWire`、`ChoiceRequestWire.delivery`、`HandoffMeta.delivery`、`deliveryPrompt()`、shims 补 `sessionController.list/prompt` 与标题读取。
2. 宿主交付：`command.ts` 收集会话行与 `--to` 解析、`pending.ts` 分叉、`spawn.ts` 的投递分支（不建会话、不复制简报、失败可见）、回执。
3. 卡片：mode 切换、会话选择器（搜索/标记/空态）、互斥行集、payload。
4. 测试：新增 `test/delivery.test.mjs`，扩 `test/client.test.mjs`；补 storybook story。
5. 独立复核：按契约审 `jj diff -r <base>..<tip>`，最多 3 轮；有阻断先修再送审。
6. 转入 `loop-iterate`。
