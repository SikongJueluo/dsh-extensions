# Loop contract: 团队花名册与防自审

- 日期：2026-12-05
- 来源：`AI-Agent-协作优化.md`（Turn 6 动态花名册 / Turn 15 最小防自审花名册）+ 本目录 loop 1、2 的 review
- 前序 loop：`1-blackboard.md`（黑板）、`2-agent-workspace-isolation.md`（worker 隔离，已验收）

## Final goal

让 lead 在每一步思考前和主动查团队时，都看到成员的真实状态（谁在、在哪、上下文多满、在改哪个 workspace），靠可见性减少乱开新 agent 和把审查派回给作者；插件只做观测与一行软提示，路由权留在主模型。

## Starting point

- loop 1 的黑板验证了「插件上下文」的表示法：`createUserMessage` + `source: {kind, form:'notice', summary}`；新注入必须能与黑板共存。
- loop 2 之后 worker 的隔离目录就是 `jj workspace` 路径，lead 用 `jj diff -r '<ws>@'` 审查；`ws` 短名就是 revset 前缀。
- 宿主 0.2.2-rc.5 的现成能力（本轮只用这些，不新增持久状态）：
  - `ctx.subagents.rootOf(agent)` → 树根 Agent；
  - `ctx.subagents.listDescendants(root.id, signal)` → continuable 成员带 `id`/`name`/`path`/`label`/`mode`/`depth`；
  - `ctx.agents.get(id)?.status` → `running` 或 inactive（与宿主 `list_agents` 同口径）；
  - `ctx.workingDirectory.get(session)` → 该成员的逻辑目录；
  - `ctx.tokenMeter.contextPressure(session)` → `{pressureTokens?, contextWindow?}`（`tokenMeter` 由 `dsh-base` 默认挂载）；
  - `agent/pre-step` 是 waterfall，返回 `{kind:'enter', messages: UserMessage[]}`，可以在**每次模型调用前**追加一条插件上下文消息。
- 工具覆盖的限制：全局注册同名工具会因重复失败，`tool-subagent-control` 这一行只有 `interrupt` 一个开关，关不掉单独的 `list_agents`。因此「替换 `list_agents`」= 保留工具名与 schema，用 `tools/post-execute` 替换它的 model-visible `content`，`value` 原样保留。
- crew 0.2.0 已在 profile 里且符号链接到仓库：扩展它，重建 + 重启 dsh 即生效，不需要新的安装行。

## Minimum closed loop

- Endpoint：三个注入面共用一个渲染器。
  1. **pre-step 花名册（推）**：root agent（lead）每次模型调用前，若无冷却限制，追加一条 `source.kind='roster'` 的 notice 消息，内容为 ≤6 行花名册；成员为 0 时不注入。
  2. **`list_agents` 输出替换（拉）**：模型主动查团队时，看到的 `content` 变成同一份花名册；`value`、schema、工具名保持不变。
  3. **自审提醒**：lead 用 `send_message` 把含 `<ws>@` 的审查任务发给该 workspace 的所有者时，追加一行非阻断提醒。

```text
[Team | 2 members, 1 running]
- agent-2 (独立评审 loop 2) | inactive | ctx: 28%   | ws: w1
- agent-3 (修快照缺陷)      | running  | ctx: 61% ! | ws: w2
[Team] agent-3 (61%) 已过 50% 换人区间：追改优先派给空闲且 <50% 的成员，或新起实例。
```

- 冷却：两次 pre-step 注入之间至少 3 分钟；成员集合（新增 / 注销）变化时绕过冷却；`running ↔ inactive` 变化**不**绕过。
- 不改任何工具的入参、`value`、`isError`；pre-step 只追加消息，不动 `next()` 已准入的消息。
- Boundary（本轮不做）：
  - worker 侧不注入（只有 root 有花名册，pre-step 与 list_agents 都不给 worker）
  - 不显示 route（宿主树没有；crew 内存映射会在重启后失配）
  - 不列 one-shot / external / diagnostic 成员，不列 root 自己
  - 不显示绝对 token，只有百分比
  - 不注册新工具、不改工具名与 schema
  - 不做自动路由、不硬拦 `send_message`、不改 `maxActiveSubagents`
  - 不新增配置键、浏览器半、patch 行
  - 不在 `wait_agent` / `send_message` / `team_task_*` 上注入花名册（由 pre-step 取代）
  - 不与黑板/任务板联动（花名册只读宿主树与 tokenMeter）
  - 不做 Web UI 与历史统计

## Interface and decisions

### 位置与包

- 扩展 `packages/crew`：新增 `src/roster.ts`（纯函数：筛选、渲染、ctx、ws 解析、自审判定、冷却判断）与 `src/roster-context.ts`（`additionalContexts` / pre-step 消息包装）；`src/index.ts` 只加两个事件挂载与 inject 依赖。
- `packages/crew/package.json` 版本 `0.2.0` → `0.3.0`；不新增 patch 行、不改 `cordis.patch.yml`。
- inject 增加 `tokenMeter`、`workingDirectory`（其余沿用 `tools` / `agents` / `subagents`）。
- 花名册不依赖 crew 的策略状态：`crew.yaml` 不可用时委派 fail-closed，但花名册照常工作。

### 注入面 1：pre-step

```ts
ctx.on('agent/pre-step', async ({ agent, messages }, next) => {
  const decision = await next()
  if (decision.kind !== 'enter') return decision
  if (!isRoot(agent)) return decision
  if (!shouldInject(agent.id, membershipSignature())) return decision
  return { ...decision, messages: [...decision.messages, rosterMessage(text)] }
})
```

- 冷却状态只存在内存：`Map<rootSessionId, { at: number; members: string }>`，插件重载后重置。
- `membershipSignature` = 排序后的成员 session id 串；与上次不同即绕过冷却。
- 消息 `source: { kind: 'roster', form: 'notice', summary: 'team roster' }`；需要 `declare module '@deepseek-ai/dsh-llm'` 扩 `MessageSourceMap.roster`。
- 除 `kind === 'enter'` 之外的 decision 原样返回；`next()` 抛错不吞。

### 注入面 2：`list_agents` 输出替换

- `tools/post-execute` 中，`exec.name === 'list_agents'` 且 `!result.isError` 时，用同一渲染器生成文本，返回 `{ kind: 'accept', content: [{ type: 'text', text }] }`；`value` / `isError` / 其他字段不动。
- `list_agents` 失败结果不动。
- 该注入不受冷却限制（模型主动查）。

### 注入面 3：自审提醒

- 只在 `send_message` 的 post-execute 做，非阻断，每次最多一行；追加到 `additionalContexts`（保留已有项）。
- 收件人解析：`exec.arguments.agent` 是名字 → 在 `listDescendants` 结果里按 `name` / `path` 找；找不到就跳过。
- 触发条件（全部满足）：
  1. 收件人能解析出 workspace 短名 `w`；
  2. `exec.arguments.message` 含 `w@`（或完整 workspace 路径）；
  3. 消息含评审词：`review`、`审查`、`审一下`、`复核`、`检查一下`、`再检查`。
- 文本：`[Team] <name> 的目录是 <ws>，把审查派给它等于自审。建议改派空闲且 <50% 的另一成员，或新起一个只读 reviewer，cwd 留在你的工作区。`

### 花名册渲染（共用）

- 标题：`[Team | <members> members, <running> running]`。
- 成员行：`- <name or path> (<label>) | <running|inactive> | ctx: <pct>%[ !] | <ws|cwd>`。
- 成员筛选：只取 `mode === 'continuable'`；`kind === 'diagnostic'` 跳过；root 不列。
- 名字：优先 `path`，退回 `id` 前 8 位。
- `ctx`：`pressureTokens / contextWindow` 四舍五入；任一缺省显示 `ctx: —`；≥50% 追加 ` !`。
- workspace：cwd 在 `<rootCwd>/.agents/workspaces/<name>/` 下 → `ws: <name>`；否则 `cwd: <相对 rootCwd 的路径，越界用绝对路径>`；cwd 读不到则整列省略。
- 截断：最多 6 行成员，超出追加 `… +<N> more`。
- 有人 ≥50% 时末尾追加一行：`[Team] <name> (<pct>%) 已过 50% 换人区间：追改优先派给空闲且 <50% 的成员，或新起实例。` 多人越线只点名百分比最高者。
- 模型可见内容一律是文本；结构化数据只留在 `list_agents` 的 `value` 里。

### 失败隔离

- `listDescendants` / `agents.get` / `workingDirectory.get` / `tokenMeter` 任一步抛错：该注入面跳过，`ctx.logger.warn` 一条，工具结果与原生 `content` / `value` / `isError` 不变。

## Acceptance

### 自动化

- 命令：

  ```sh
  pnpm --filter dsh-crew test
  pnpm --filter dsh-crew typecheck
  pnpm typecheck && pnpm build
  pnpm format:check && pnpm check:comments
  npx oxlint packages/crew
  ```

- 用例（vitest，真实 Cordis Context + 假 `subagents` / `agents` / `tokenMeter` / `workingDirectory`，不启 LLM）：

| # | input | assertion |
|---|---|---|
| R1 | 树里 2 个 continuable + 1 个 one-shot + 1 个 external + 1 个 diagnostic | 只渲染 2 行；标题 `[Team \| 2 members, <running> running]` 正确；root 不出现 |
| R2 | tokenMeter 返回 `{pressureTokens: 73400, contextWindow: 262144}` | 行内 `ctx: 28%`；无换人提示 |
| R3 | 同上换算 61% | 行内 `ctx: 61% !`；末尾恰好一行换人提示，只点名越线成员 |
| R4 | 缺 `pressureTokens` 或 `contextWindow` | `ctx: —`，不算越线 |
| R5 | 7 个成员 | 6 行后 `… +1 more` |
| R6 | cwd 为 `<root>/.agents/workspaces/w2` | 行内 `ws: w2`；cwd 在根外显示绝对路径；cwd 缺失时无该列 |
| R7 | root 的 `agent/pre-step` | 返回的 `messages` 末尾多一条 `source.kind==='roster'`、`form==='notice'`、`summary==='team roster'` 的消息；`next()` 已准入的消息顺序与内容不变 |
| R8 | 同一 root 3 分钟内连续两次 pre-step | 只有第一次追加；第二次的 `messages` 与 `next()` 原样 |
| R9 | 假时钟拨过 3 分钟后再次 pre-step | 再次追加 |
| R10 | 冷却期内新增/注销一个成员后再 pre-step | 立即追加（成员集合变化绕过） |
| R11 | 冷却期内仅 `running ↔ inactive` 变化 | 不追加 |
| R12 | worker（`origin:'subagent'`）的 pre-step；或成员为 0 | 不追加 |
| R13 | `list_agents` 成功结果 | `content` 被替换为花名册文本；`value` 与 `isError` 逐字节不变 |
| R14 | `list_agents` 失败结果 | `content` 原样，无注入 |
| R15 | `edit` / `bash` / `subagent` / `wait_agent` 的 post-execute | 不修改任何字段 |
| R16 | `send_message({agent: 'agent-3', message: '请 review w2@ 的并发部分'})`，agent-3 的 cwd 是 w2 | `additionalContexts` 追加一行自审提醒；已有项保留 |
| R17 | 消息无评审词（`继续 w2@ 的活`） | 不提醒 |
| R18 | 消息提 `w1@`，收件人是 w2 的成员 | 不提醒 |
| R19 | 收件人 cwd 不在 `workspaces/` 下，或 cwd 缺失 | 不提醒 |
| R20 | `listDescendants` 或 `tokenMeter` 抛错 | 三个注入面都跳过、各一条 warn；materialized 结果与不装 listener 时逐字节相同 |

### 手动（M1）

1. `pnpm build`，重启现有 dsh（crew 是符号链接，不用重装）。
2. 两个 worker（实现 + 审查，各给独立 workspace 的 cwd）；让 lead 观察到下一步思考前出现的花名册，ctx 百分比与 Web UI 里对应会话一致；3 分钟内不应重复出现。
3. 让 lead 调 `list_agents`：输出是同一份花名册文本。
4. 让 lead 把带 `w2@` 的审查任务发给 w2 的作者：出现一行自审提醒；改派空闲成员：不出现。
5. 红线：不改原生工具入参/语义/`value`；除 `.dsh/` 外不产生文件；花名册 ≤6 行 + 至多 1 行提示；worker 侧看不到花名册；不硬拦 `send_message`；pre-step 注入不改变已准入消息的顺序。

## Key path

1. `src/roster.ts`：`collectMembers`（筛选 continuable、拼状态与 ctx 与 ws）、`renderRoster`、`findReviewTarget`、`shouldInject`（冷却 + 成员签名）；纯函数，输入是宿主快照。
2. `src/roster-context.ts`：`rosterMessage(text)`（pre-step 用）与 `rosterContext(text)`（additionalContexts 用），扩 `MessageSourceMap.roster`。
3. `src/index.ts`：`agent/pre-step` 与 `tools/post-execute` 两处挂载；只在 root / 触发条件满足时动作；整段 try/catch + warn。
4. 单测 R1–R20；`package.json` 升 `0.3.0`；README 加「团队花名册」一节。
5. 门禁：test / typecheck / build / format / comments / lint 全绿。
6. M1 真机跑通，把花名册（pre-step 与 `list_agents` 两种来源）和自审提醒输出贴给用户。
7. Independent review：实现与自动化通过后，另起没参与编写的独立 agent 对照本契约评审；有阻塞就修到通过，最多 3 轮；3 轮不收敛立即停下汇报。
8. Hand off to the loop review：独立评审通过、手动验收项交给用户确认后，主动提示进入 `loop-iterate`。

## Review

> 评审日期 2026-12-05。方式：`review` 路由独立 agent 两轮——首轮抓到两处单测没覆盖的宿主行为，修复并补单测后第二轮通过（2 轮，未达 3 轮上限）。评审原文没有单独归档，本节按执行方复盘与本轮复核记录。
> 范围：`packages/crew` 的团队花名册与自审提醒；父层 preset-kit 无关。
> 手动验收（M1）：**已执行**（2026-12-05 23:28–23:36，会话 `e469e958`）。宿主已加载 loop 3 构建，三个注入面全部生效；同时抓到一个单测覆盖不到的宿主行为：空闲成员读不到 cwd 与 tokenMeter，`ws` / `ctx` 两列丢失，不满足本循环的示例与 Final goal。缺陷不在本节修，转入下个 loop。

### M1 实测（2026-12-05）

沙箱 `--unshare-pid`，`ps` 只看得到自己，宿主进程启动时间无法比对，改用行为取证：`list_agents` 返回 `[Team | 0 members, 0 running]`，旧构建只会返回宿主原生列表，说明新构建已加载（产物 `packages/crew/lib/index.js` 修改时间 16:12:53）。

| #   | 项                                                        | 结果                                                                                               |
| --- | --------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 1   | 两个独立 jj workspace（`m1-alpha` 实现 / `m1-beta` 审查） | 观察 5 次 pre-step 注入（1 / 2 / 3 / 7 成员）                                                      |
| 2   | 成员集合变化绕过冷却                                      | 0→1、1→2、2→3、3→7 每次立即注入                                                                   |
| 3   | 3 分钟冷却                                                | 23:32:55、23:33:19、23:34:08 三次工具结束后都没注入；23:35:10 跨过窗口后注入                       |
| 4   | `list_agents` 与注入同文                                  | 2、3、7 成员时输出同一份文本                                                                       |
| 5   | 自审提醒                                                  | 给 `agent-1` 发「请复核 m1-alpha@…」→ 触发一行提醒；同样文本发给 `agent-2`（ws 是 m1-beta）→ 不触发 |
| 6   | 空闲收件人                                                | 第 5 项触发时收件人已 inactive，提醒照常出现（`send_message` 把它唤醒，post-execute 读得到 cwd）   |
| 7   | worker 侧不可见                                           | `agent-2` 自报上下文没有 `[Team` 段落；模型自报，代码 root 守卫与 R12 兜底                          |
| 8   | 截断                                                      | 7 成员 → 6 行 + `… +1 more`；根目录成员显示 `cwd: .`                                               |
| 9   | 运行中成员                                                | `agent-3 (M1 gamma long task) \| running \| ctx: 3% \| ws: m1-alpha`                               |
| 10  | 副作用                                                    | 全程 `jj st` 只有本节改动；测试 workspace 已 forget、目录已删、空提交已 abandon                     |

未覆盖：`value` / `isError` 逐字节不变（模型侧只看得到 `content`，由 R13 与 smoke 兜底）；ctx 百分比与 Web UI 数值的对照（本次没开 UI）。

**发现（Not met）**：inactive 成员行没有 `ws` 与 `ctx`，与本页 Minimum closed loop 的示例（`inactive | ctx: 28% | ws: w1`）不符。根因是 `ctx.agents.get(row.id)` 只对正在运行的成员返回 live Agent——成员跑完一轮后实例被回收，`readMembers` 走 `continue`，cwd 与 tokenMeter 都读不到；`status` 落到默认 `inactive`，看上去正常，把缺失掩盖了。后果是 50% 换人提示只能对正在跑的成员触发，而派活前最需要看的「谁在哪、上下文多满」恰好只在空闲时才要看。

可用的修法：`listDescendants` 的行已带 `activity: 'running' | 'inactive'`，状态列不必读 live Agent；cwd 与上下文压力要从 session 记录读（`ctx.sessionQuery.observeSession(id).projections` 里的 `workingDirectory` 与 `contextPressure`），代价是每个成员一次异步读，需要批量或缓存。按流程转入下个 loop，不在本节改代码。

### Against expectations

- **Met（Endpoint，自动化面）**：三个注入面都已落地且共用 `renderRoster`。
  - pre-step：`src/roster-context.ts` 的 `agent/pre-step` 监听，只对 root、成员为 0 不注入、3 分钟冷却、成员集合变化绕过；R7–R12 覆盖。
  - `list_agents`：同文件 `tools/post-execute` 分支，只替换 `content`，`value` / `isError` 不动；R13 / R14 覆盖。
  - 自审提醒：同分支的 `send_message` 处理，非阻断、保留已有 `additionalContexts`；R16–R19 覆盖（含完整 session ID）。
  - 渲染：`src/roster.ts`，R1–R6 覆盖（筛选、ctx 百分比、50% 提示、截断、ws/cwd）。
- **Met（自动化）**：`dsh-crew` 46 passed（`cwd.test.ts` 6 + `roster.test.ts` 40）；`typecheck`、`pnpm typecheck && pnpm build`、`format:check`、`check:comments`、`oxlint packages/crew`（0/0）、`pnpm lint`（0/0）、`crew smoke`（81 checks）全绿；`node scripts/check-quality.mjs --only=lint` ok。
- **Met（Boundary）**：逐项核实——没有 route 列；只列 continuable，不列 root / one-shot / external / diagnostic；≤6 行 + `… +N more`；没有新工具、新配置键、patch 行或浏览器半；worker 侧不注入；`running ↔ inactive` 不绕过冷却；不改原生工具入参、`value`、`isError`。
- **Met（手动，M1）**：清单 5 条实测通过，逐项证据见上节表格。
- **Not met（M1 实测发现，未修）**：空闲成员丢失 `ws` / `ctx` 两列，与示例和 Final goal 不符；根因与修法见上节，转入下个 loop。
- **Not met（首轮评审发现，已修复并复验）**：
  1. 宿主本应跳过的「空准入」首步被花名册注入变成一次模型调用 → `roster-context.ts` 的 `decision.messages.length === 0` 守卫；单测「preserves an emptied admission…」+ smoke 两条。
  2. 用完整 session ID 派评审漏掉自审提醒 → `findReviewTarget` 同时匹配 `row.path` 与 `row.id`；单测 + smoke。
  - 两处都用反向变异验证过：回退守卫或 ID 匹配，smoke 恰好 4 条 FAIL。
- **Carried（留给后续）**：
  - M1 抓到的空闲成员状态缺陷（已立为 loop 4：`4-idle-member-state.md`）。
  - 6 名上限按 catalog 顺序截断，被藏的成员没有提示；本轮判断够用，不改。
  - loop 2 的两条旧债仍在：快照记录积压无上限、契约「每 turn 首次写」措辞未改准。
  - `pnpm lint` 曾出现的 JSON EOF 根因未定位；当前 `pnpm lint` 与 CI 入口都通过。

### Environment and harness

- 新增 `docs/decisions/host-restart-acceptance.md`，并从 `AGENTS.md` 宿主边界链接：谁重启、怎么用产物 mtime 与进程启动时间确认新构建、总线不可连通时怎么办，附 M1 操作清单。
- `AGENTS.md` 命令清单收窄：删掉重复的脚本列表与写死的 smoke 数量（原写 11，实际发现 14、排除 1），改由 `package.json` 与 `pnpm check:smoke` 自报。
- `packages/crew/smoke.mjs` 增加 10 条宿主行为探针（空首步跳过、名字与完整 ID 各一条提醒、`list_agents` 结构化结果不变、失败隔离），接进既有 smoke 入口，不调用模型。
- 约定：lint 报错先用 `node scripts/check-quality.mjs --only=lint` 复现再归因，不要先怀疑包装命令。

### Input to the next loop

- **Big circle**：stands —— 「可见性 + 一行软提示」已经落到 crew，lead 的决策权没有被插件接管。
- **New starting point**：`dsh-crew` 0.3.0 的花名册与自审提醒在真实宿主生效（M1 已跑），但空闲成员读不到 cwd 与上下文压力，`ws` / `ctx` 只在运行中可见——这是下一 loop 的第一优先，否则 50% 换人提示基本不会触发。修完再谈「并行派得出去」：花名册只解决「看得见」，主 agent 串行瓶颈还在。
