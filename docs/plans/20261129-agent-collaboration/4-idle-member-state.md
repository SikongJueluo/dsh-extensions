# Loop contract: 空闲成员的状态读取

- 日期：2026-12-06
- 来源：`3-roster-and-self-review.md` 的 M1 实测缺陷（Review「发现（Not met）」）
- 前序 loop：`1-blackboard.md`（黑板）、`2-agent-workspace-isolation.md`（worker 隔离）、`3-roster-and-self-review.md`（团队花名册与防自审）

## Final goal

给 lead 一份「谁在、在哪、上下文多满」的真实花名册，让它自己决定怎么派活。本循环只补「空闲成员也看得见」，不碰路由权，也不解决并行派不出去的问题。

## Starting point

- crew 0.3.0 的三个注入面已在真实宿主生效，但只有运行中的成员带 `ctx` 与 `ws`。
- 根因：`readMembers` 用 `ctx.agents.get(row.id)` 取 live Agent。成员跑完一轮后 Agent 实例被回收，函数走 `continue`，cwd 与 tokenMeter 一起读不到；`status` 落到默认 `inactive`，把缺失掩盖成了正常。
- 宿主现成能力（本机 0.2.2-rc.5 已核对源码）：
  - `listDescendants` 的行带 `activity: 'running' | 'inactive'`，是宿主自己的驻留会话信号，与宿主 `list_agents` 同口径；
  - `ctx.sessionQuery.inspectSession(id, read, signal)`：live-preferred，冷会话 prepare 之后同步跑 `read`，不附着也不恢复；
  - `workingDirectory` 投影 `init: header.cwd ?? null`，之后由 `working-directory/change` 改值；
  - `contextPressure` 投影给 `{pressureTokens?, projectedTokens?, contextWindow?}`；
  - 两个投影都按需折叠内存里的 log，冷会话同样可读；`sessionQuery` 由 `dsh-base` 的 `session-query-sqlite` 行提供，本机已确认挂着。
- 宿主限制：冷读并发上限 4（`SESSION_QUERY_DEFAULT_PERSISTED_INSPECT_CONCURRENCY`），prepared 会话缓存只有 5 条。7 个冷成员会互相淘汰，所以缓存必须落在 crew 侧。
- 本会话现有的 7 个成员本身就是冷会话，是现成的验收样本，不必再造夹具。

## Minimum closed loop

- Endpoint：空闲成员的行补回两列，数据全部来自 session 记录：

```text
[Team | 2 members, 1 running]
- agent-2 (M1 beta reviewer)  | inactive | ctx: 28%   | ws: m1-beta
- agent-3 (M1 gamma long task) | running | ctx: 61% ! | ws: m1-alpha
[Team] agent-3 (61%) 已过 50% 换人区间：追改优先派给空闲且 <50% 的成员，或新起实例。
```

  50% 换人提示对空闲成员生效；从未上报过 usage 或读取失败的成员保持 `ctx: —`。

- Boundary（本轮不做）：
  - 并行委派、任务认领（下一个 loop）
  - 花名册格式、6 行截断、`… +N more`、三个注入面与冷却规则
  - 工具入参、`value`、`isError`、工具名与 schema
  - 配置键、patch 行、浏览器半、新工具
  - loop 2 的两条 Carried（快照记录积压无上限、契约「每 turn 首次写」措辞）
  - Web UI 显示、历史统计、ctx% 与 Web UI 数值对照
  - running → inactive 那一帧的补读状态机（显示「最近一次观测」即可）

## Interface and decisions

### 数据源

- 状态列一律取 `row.activity`；不再读 `ctx.agents`，`agents` 从 inject 列表移除。
- cwd 与上下文压力每个成员走同一条路径，不保留同步 store 分支：

```ts
interface MemberState {
  cwd?: string
  pressureTokens?: number
  contextWindow?: number
}

function snapshotOf(ctx: Context, session: Session): MemberState {
  return { cwd: ctx.workingDirectory.get(session), ...ctx.tokenMeter.contextPressure(session) }
}

await ctx.sessionQuery.inspectSession(row.id, (session) => snapshotOf(ctx, session), signal)
```

- inject 增 `sessionQuery`，保留 `workingDirectory` / `tokenMeter`，移除 `agents`。
- `packages/crew/package.json`：版本 `0.3.0` → `0.3.1`；`peerDependencies` 与 `devDependencies` 增 `@deepseek-ai/dsh-session-query`（catalog 钉版）。不改 `cordis.patch.yml`。
- 已排除的方案：
  - `observeSession(id, {projectionMode: 'all'})`——一次要把所有注册单元折一遍，冷读成本高于只碰两个单元；
  - 保留 `ctx.sessions.get()` 的同步优先分支——同一份数据开两个来源，省下的只是一次微任务；
  - 改契约放宽显示（空闲成员不显示 `ws` / `ctx`）——等于放弃 50% 换人提示的主要场景。

### 读取与缓存

- 每次渲染前读一次全部成员状态；pre-step、`list_agents`、`send_message` 自审判定共用同一次读取。
- 并发用 `Promise.allSettled`，单成员失败只影响该行。
- crew 侧缓存 `Map<SessionId, MemberState>`：
  - `activity === 'inactive'` 且已有缓存 → 直接用缓存（空闲期会话日志不再增长）；
  - running，或缓存缺失 → 读一次并写缓存；
  - 每次读取后按当前成员 id 集合裁剪，缓存规模随花名册大小有界；
  - 失败不入缓存，下次渲染重试。
- 已接受的代价：空闲成员显示最近一次观测到的数字，最多差最后一轮的量；宿主刚重启、成员全冷时首次渲染要付一次冷读，按宿主并发上限分波。

### 失败隔离

- 单成员读取失败：该行 `ctx: —`、无位置列，不影响其他行，也不放弃整条花名册。
- 整条花名册的失败隔离沿用 loop 3：pre-step 跳过注入并 `log.warn`，`tools/post-execute` 原样返回 decision。

### 渲染与状态

- `MemberSnapshot` 更名 `MemberState`，去掉 `status` 字段；`collectMembers` 用 `row.activity` 填状态。
- 渲染规则不变：`ctx: {n}%`、≥50% 加 ` !`、`ws:` / `cwd:`、≤6 行 + `… +N more`。

## Acceptance

### 自动化

- 命令：`pnpm --filter dsh-crew test`、`pnpm --filter dsh-crew smoke`、`pnpm typecheck && pnpm build`、`pnpm format:check`、`pnpm check:comments`、`npx oxlint packages/crew`、`pnpm lint`。
- 单测（`packages/crew/test/roster.test.ts`，fixture 的 `agents.get` 换成 `sessionQuery.inspectSession`）：
  - 空闲成员补齐两列：`activity: 'inactive'`，cwd 为 `.agents/workspaces/m1-beta`，压力 28/100 → 行 `… | inactive | ctx: 28% | ws: m1-beta`。
  - 50% 提示覆盖空闲成员：同样的行压力 61 → 末尾出现 `[Team] <name> (61%) 已过 50% 换人区间`。
  - 状态取 `row.activity`：`running` 行在无压力数据时仍显示 `running`（旧实现显示 `inactive`）。
  - 空闲期不重复读：连续两次渲染同一 inactive 成员，`inspectSession` 恰好调用 1 次。
  - 回到 running 重读：第二次渲染把行改回 `running`，调用次数变 2，并显示新压力值。
  - 单成员失败隔离：第二个成员的读取 reject，该行 `ctx: —` 且无位置列，其余行完整。
  - 失败不缓存：第一次 reject、第二次 resolve，第二次显示正常数据（调用 2 次）。
  - 没有 usage 数据：只返回 cwd 时 `ctx: —`，位置列照常。
  - 离开后重新出现要重读：渲染 `[A,B]` → `[A]` → `[A,B]`，B 第二次被读取（缓存已裁剪）。
- 冒烟（`packages/crew/smoke.mjs` 新增 3 条）：
  - fixture 的 `agents.get` 直接抛错，pre-step 与 `list_agents` 仍产出花名册——证明花名册不再碰 live Agent。
  - 空闲成员的 pre-step 注入文本里出现 `ws:`。
  - 一个成员读取抛错时，`list_agents` 的 `content` 仍被替换，`value` 与 `isError` 不变。
- 既有 40 个单测与 81 条冒烟必须全绿；`list_agents` 替换与自审提醒行为不变。

### 手动（M1）

重建后由用户重启 dsh，直接在本会话复验——现有的 7 个成员是冷会话，正是缺陷现场。

- 首次注入：`agent-1` 显示 `ws: m1-alpha`，`agent-2` 显示 `ws: m1-beta`，`agent-3` 显示它的 workspace；pad 成员若没有 workspace 显示 `cwd: .`。
- `ctx: N%` 只在该成员真的上报过 usage 时出现；从没跑过模型的成员保持 `ctx: —`，不算缺陷。
- 红线 1：首次注入的额外延迟。7 个冷成员按宿主并发上限分两波；单次注入超过 2 秒判不通过，回来改读取策略（先注入无 ctx 的行、后台补齐），不硬扛。
- 红线 2：worker 侧仍看不到花名册；`list_agents` 与注入同文；工具 `value` / schema / `isError` 不变。
- 50% 提示不专门造压力验证，由单测覆盖。

## Key path

1. 改 `packages/crew/src/roster.ts`（`MemberState`、状态取 `row.activity`）、`src/roster-context.ts`（`readMembers` 变 async、加缓存与裁剪、`Promise.allSettled`）、`src/index.ts`（inject 增 `sessionQuery`、去 `agents`）与 `package.json`（0.3.1 与依赖）；同步改单测和冒烟 fixture。自检命令见验收。
2. 独立评审：实现与自动化验收通过后，交给一个没参与编写它的 sub-agent，对照本契约审代码与测试；发现阻塞问题就修到通过，最多 3 轮；3 轮不收敛立即停下报告，不硬改。
3. 交接 loop review：独立评审通过、手动项交给用户确认后，主动提示进入 `loop-iterate`。

## Review

> 评审日期 2026-12-06。方式：`review` 路由独立 agent 两轮——首轮抓到两处缓存边界缺陷，修复并补单测后第二轮通过（2 轮，未达 3 轮上限）。评审 agent 未参与实现。
> 范围：`packages/crew` 的空闲成员状态读取；本页契约正文未改。
> 手动验收（M1）：**已执行并由用户签收**（2026-12-06 00:50–01:00，会话 `e469e958`）。宿主加载的是 00:41:44 的构建，含评审修复。

### M1 实测

| # | 项 | 结果 |
| --- | --- | --- |
| 1 | 空闲成员两列 | 8 个 inactive 成员：agent-1 `ws: m1-alpha`、agent-2 `ws: m1-beta`、agent-3 `ws: m1-alpha`、pad 成员 `cwd: .`，全部 `ctx: 3%` |
| 2 | running 刷新 | agent-1 跑完一轮后 `ctx` 3% → 4% |
| 3 | 红线 1：首次注入延迟 | 重启后首轮 8 个冷会话：`step/start` → 花名册消息 **13 ms**；冷却到期后全缓存命中 **1 ms**（上限 2 s） |
| 4 | 红线 2：worker 侧不可见 | agent-1 / agent-3 的宿主会话日志中 `kind: roster` 消息 0 条；根会话日志有注入记录 |
| 5 | `list_agents` 同文 | 与注入逐行一致 |
| 6 | 截断与根目录 | 8 成员 → 6 行 + `… +2 more`；无 workspace 成员 `cwd: .` |
| 7 | 未覆盖 | `value` / `isError` 模型侧不可见，由单测与 smoke 断言；从没上报 usage 的成员在真机样本里没有，`ctx: —` 分支只由 R4 / R28 覆盖；50% 提示只由 R22 覆盖 |

### Against expectations

- **Met（Endpoint）**：
  - 空闲成员的行补回 `ctx` 与 `ws`，数据全部来自 session 记录（`row.activity` 定状态，`sessionQuery.inspectSession` 读 cwd 与压力）；R21 / R23 / R28 与 M1 第 1 项。
  - 50% 换人提示对空闲成员生效：提示遍历全部成员，不看 `activity`；R22 断言。
  - 从未上报 usage 或读取失败的成员保持 `ctx: —`：R4、R26、R27、R28。
- **Met（Boundary）**：逐项核实——未碰并行委派与任务认领；渲染格式、6 行截断、三个注入面与冷却规则不变（M1 第 6 项仍为 6 行 + `… +2 more`）；工具入参、`value`、`isError`、工具名与 schema 未动（smoke 断言）；无配置键、patch 行、浏览器半、新工具；loop 2 两条 Carried 未碰；无 Web UI 与历史统计；未加 running → inactive 补读状态机。
- **Met（Interface）**：状态取 `row.activity`；cwd 与压力只走 `inspectSession` 一条路径，未保留同步 store 分支；inject 增 `sessionQuery`、去 `agents`；`package.json` 0.3.1 + catalog 依赖，`cordis.patch.yml` 未动；契约排除的三种方案都未使用。
- **Met（读取与缓存）**：每次渲染统一读一次、`Promise.allSettled`；inactive 命中缓存、running 或缺失才读、按当前成员集合裁剪、失败不入缓存。R24–R29 覆盖主路径，R30 / R31 覆盖空名单裁剪与失败重试。
- **Met（自动化）**：`dsh-crew` 57 passed（roster 51 + cwd 6；原 40 条保留，6 条随数据源调整夹具与断言，覆盖点未减）；`smoke` 85 checks 全 ok（81 → 85，3 个探针共 4 条断言）；`typecheck`、`build`、`format:check`、`check:comments`、`oxlint packages/crew`（0/0）全绿；`pnpm lint` 通过，`node scripts/check-quality.mjs --only=lint` ok。
- **Met（手动，M1）**：上表，用户签收。
- **Not met**：无。
- **Not met（首轮评审发现，已修复并复验）**：
  1. pre-step 空名单分支直接 return，跳过缓存裁剪：`[A] → [] → [A]` 后 A 回来不重读，一直显示旧值。修法 `states.clear()`；R30 断言总读取 2 次且显示新压力。
  2. 已有缓存成员刷新失败时未失效旧缓存：inactive 缓存 10% → 转 running 时读取失败显示 `ctx: —` → 回到 inactive 仍复用 10%，不再重试。修法在 settled 循环里失败即 `cache.delete`；R31 断言恢复后重读、总读取 3 次。
  - 两条都在缓存边界，原单测夹具的 `inspectSession` 总是成功，覆盖不到；修复后第 2 轮复审通过。
- **Carried**：
  - loop 2 的两条旧债仍未处理：快照记录积压无上限、契约「每 turn 首次写」措辞未改准。留待下个 loop 裁决。
  - 花名册对「workspace 已被删除」的成员会继续显示投影里的旧 `ws`，直到该成员下次唤醒被宿主改回项目根（本轮 `00:53:19` 两条 `working-directory/change` 实测）。显示的是 session 记录真值，不算缺陷；要「实时位置」需另立 loop。

### Environment and harness

- [host-restart-acceptance.md](../../decisions/host-restart-acceptance.md) 增「会话日志取证」：日志路径规则、zstd + JSONL 结构、三个配方（注入耗时、worker 是否收到花名册、cwd 变更），并写明 worker 自报上下文不可靠、以会话日志为准。
- 同页 M1 清单补一条：验收期间保留夹具 workspace 目录；删除后成员唤醒会被宿主把 cwd 改回项目根，`ws` 断言与自审提醒随之失效。
- [quality-gates.md](../../decisions/quality-gates.md) 第 7 节记录 `pnpm lint` 偶发 JSON EOF 输出但退出码 0 的现象与复核方式。
- 过程事实：M1 取证时 21 条 bash 里 19 条用于摸会话日志，上面第一条修复即为消除这项成本。

### Input to the next loop

- **Big circle**：stands——「看得见」现在对空闲成员也成立，lead 的决策权未被插件接管。
- **New starting point**：`dsh-crew` 0.3.1 的空闲成员状态已在真机验证，下一步切「派得出去」：主 agent 串行瓶颈（并行委派 / 任务认领）。loop 2 的两条 Carried 需要在那个 loop 里裁决并入或清掉。
