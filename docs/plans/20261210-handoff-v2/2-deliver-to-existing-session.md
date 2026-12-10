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

## Review

### Reviewed revision

- 第 1 轮：`spzlxwlv..lqnnnvlz`，REWORK，4 阻断：标题投影按对象读导致真实标题全丢（fixture 同步错形状掩盖了它）；投递模式提交被新建配置的 `issueText` 禁用；双 flag 卡片提供投递却忽略答案（挂 triggers 时会误建新会话）；恢复的投递目标不回查 roster（已删/subagent 仍调 `prompt`），且丢 `cwd`、重算 `requestId`。
- 第 2 轮：`spzlxwlv..vrmnmnsq`，**PASS**，留 3 条非阻断（主卡删除竞态的报错文案、双 flag 分支缺显式 guard、3 个回归断言缺失）。
- 第 3 轮（用户 UI 反馈后的改版）：`xzqutpzt..ytvotmyx`，REWORK，2 阻断：触屏命中区 36px 低于 44px；`aria-label` 覆盖可见文字（2.5.3）。修复层 `xrmwtmwz` **未再送第 4 轮**（本轮评审预算用尽）。
- 过程修正：`twkxlroy` 曾把一个测试 flake 修复夹带进 UI 层，事后 `jj split` 拆为 `ytvotmyx`。

### Against expectations

- Met：
  - 卡片双模式互斥：`switches to delivery mode and submits the picked session only`（存在→隐藏→恢复 + `aria-pressed` 翻转 + payload `{mode:'session', sessionId}`）。
  - 会话选择器：标题/路径搜索、空 roster 说明与「无选择拒绝提交」、`--to Cold` 端到端标题解析。
  - 投递链路：`prompt` 恰一次、`mode:'queue'`、内容含 `[handoff]` 与源会话与简报；`createdAgents` 与 agency 调用均为 0。
  - 幂等：sidecar 存 `handoff:stored-key`（≠ 派生值）并断言重投沿用。
  - 失败可见：已删 / subagent 目标 → 报错、`prompt` 0 次、sidecar 未标记。
  - 新建回归：既有 host/vitest 用例全绿；无 `sessionController` 时无切换控件。
  - 门禁：`pnpm check:quality` 14 步全绿；host 34 项、vitest 35 项通过（含新增 a11y 检查）。
- Not met：自动化项无。Manual（观感）用户已确认满意；重启后的实机验收由用户延后自行完成。
- Carried（并入下一轮）：
  - `--to` 不支持带空格的标题（引号被当普通字符），只能 id 或单词片段；
  - 主卡「快照与点击之间目标被删」的报错文案不分场景；
  - 双 flag 分支缺显式 delivery guard（目前靠 channel 校验兜住）；
  - 缺 3 个回归断言（`issueText` 存在时切投递仍可提交、跨工作区提示、主卡 `--model`+delivery 拒绝）；
  - `xrmwtmwz` 未独立复核；
  - 触屏 44px 仍是文档规则而非自动检查（命名规则已自动化）。

### Environment and harness

- `scripts/story-shot.mjs` 默认输出改到 `.tmp/shots/`：原来默认 `$DSH_SCRATCH` 在 bash 里是沙箱内拼法，文件工具看不到；放到构建产物目录又会被 `check:quality` 的 `build:storybook` 清掉。两处都改为不会被门禁碰的位置，并打印绝对路径；AGENTS.md 的 `pnpm shot` 一行同步。
- 新增 `packages/handoff/test/a11y.test.mjs`：axe 查「控件有可访问名称」，另加本仓的 label-in-name 检查（可见文本逐段必须出现在可访问名称里）；用「把 `aria-label` 改回『切换交接目标』」做负向对照，确认会报 `hides "新建"/"投递"`。触屏尺寸不在其中（jsdom 无布局）。
- `docs/decisions/review-budget.md`：3 轮预算按验收基准计；PASS 之后的用户驱动改版只走门禁 + 自审并记录，或并入下一轮契约。
- AGENTS.md 两行：客户端纪律补「可访问名称必须包含可见文字 + 状态用 aria-pressed/aria-checked」；关键概念补「`projections.values.<key>` 是扁平值，不是事件对象」。

