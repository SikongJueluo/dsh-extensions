# Loop contract: 任务板可见性

- 日期：2026-12-06
- 来源：`4-idle-member-state.md` Review 的 Input to the next loop（主 agent 串行瓶颈：先让 lead 看得见「什么活待派、谁领了」）
- 前序 loop：`1-blackboard.md`（黑板）、`2-agent-workspace-isolation.md`（worker 隔离）、`3-roster-and-self-review.md`（团队花名册与防自审）、`4-idle-member-state.md`（空闲成员状态）

## Final goal

lead 先看得见「谁在、在哪、多满」，再看得见「什么活待派、谁领了」，然后一次把活分给多个成员并自己继续做。本循环只补「任务板看得见」，不接管派发权。

## Starting point

- crew 0.3.1 的花名册已在真机验证（loop 4 M1 通过），三个注入面与缓存规则稳定。
- 宿主已有完整任务板：`dsh-tool-agent-team` 提供 `team_task_create/get/list/update`，`ctx.agentTeams.listTasks(root)` 同步返回 `TeamTaskView[]`（`id` 形如 `task-<n>`、`ready`、`blockedBy`、`ownerName`、`writeScopes`、`revision` CAS）；`isEnabled(root)` 读 Team 模式选择。本机 0.2.2-rc.5 已核对源码。
- `agentTeams` 来自 `dsh-agent-team`（可选宿主件），不在 `dsh-base` 核心——与 `sessionQuery` 不同，不能进 crew 静态 inject。
- crew 与任务板零接线：花名册只读 subagent 树，派活不落任务，lead 得靠上下文记「谁领了哪条」。
- 依赖已钉版：`qnyzvqmk` 给 crew 加了 `@deepseek-ai/dsh-agent-team` devDependency（catalog 0.2.2-rc.5），`--frozen-lockfile` 已验证。

### 既有裁决（并入本页记录）

- **黑板条目与 workspace 快照记录不做自动清理/保留策略**：清不清、何时清由 lead 自行决定，插件不做细粒度控制。loop 2 Review 的「记录积压无上限」据此关闭；「契约措辞：每 turn 首次写」仍挂账，属文档修订，并入将来清理 loop。

## Minimum closed loop

- Endpoint：花名册与 `list_agents` 尾部多一段任务板摘要，形如：

```text
[Team | 2 members, 0 running]
- agent-2 (M1 beta reviewer) | inactive | ctx: 3% | ws: m1-beta
[Tasks | ready 2, claimed 1, blocked 0]
- task-3 (补 loop 2 记录上限) | scopes: src/board/
- task-4 (并行派发 M1 复验) | scopes: packages/crew/
- task-5 (crew README 更新) → agent-2
```

  计数行 ready = pending 且就绪、claimed = in_progress、blocked = pending 被依赖卡住，completed 不进摘要；ready 至多 3 行（创建序），claimed 至多 2 行（`→ ownerName`）；`scopes:` 显示第一个写范围（多则 `+1`）；任务板无未完成任务、Team 模式关闭、服务未提供时整段省略；worker 侧仍不注入。

- Boundary（本轮不做）：
  - 不新增工具，不自动建任务/派发/认领，不改任务板语义、CAS 与任何 `team_task_*` 工具行为
  - 不改冷却键（成员集合）、花名册成员段格式与截断
  - 不做 worker 侧「有活可领」推送
  - 不做黑板/快照记录的保留策略（见上裁决）
  - 不碰 loop 2 措辞修订挂账（并入将来清理 loop）

## Interface and decisions

### 数据源（运行时探测，不进静态 inject）

```ts
const teams = ctx.get('agentTeams')
if (teams !== undefined && teams.isEnabled(root)) {
  const summary = summarizeTasks(teams.listTasks(root))   // 同步、detached
}
```

- `ctx.get` 运行时探测；未提供（profile 没装 Team）或未启用时任务段省略，成员花名册不受影响——与「委派策略无效，花名册仍可用」同一条降级线。
- 已排除：进静态 `inject`——没装 Team 的 profile 里整个 crew 挂不起来，为一个增强段放弃主功能不值。

### 渲染

- `summarizeTasks(tasks: TeamTaskView[])` 纯函数：计数 + 截断 + 行文本，不落状态。
- memberLine / renderRoster 不动；任务段拼接在成员段之后、50% 提示行之前。
- 失败隔离：`isEnabled` 或 `listTasks` 抛错 → 任务段省略 + `log.warn` 一次，成员段与既有三个注入面行为不变；比整体跳过更贴近「任务板是增强不是前置」。
- 冷却键仍是成员集合：任务增删/认领不触发新注入（3 分钟节流保命）；`team_task_*` 工具结果本身是 lead 的实时反馈通道。

### 依赖与版本

- `packages/crew/package.json`：devDependencies 的 `@deepseek-ai/dsh-agent-team` 已钉（`qnyzvqmk`）；peerDependencies 不加（纯类型消费，运行期宿主已提供）。版本 0.3.1 → 0.3.2。

## Acceptance

### 自动化

- 命令：`pnpm --filter dsh-crew test`、`pnpm --filter dsh-crew smoke`、`pnpm typecheck && pnpm build`、`pnpm format:check`、`pnpm check:comments`、`npx oxlint packages/crew`、`pnpm lint`（含 `node scripts/check-quality.mjs --only=lint`）。既有 57 用例与 85 条冒烟全绿。
- 单测（fixture 增 `agentTeams` 假件：可注入/可抛错/可缺位）：
  - R32 任务段渲染：2 ready + 1 claimed + 1 blocked → `[Tasks | ready 2, claimed 1, blocked 1]`，ready 按创建序 ≤3 行带 `scopes:`，claimed 行 `→ ownerName`。
  - 截断：5 ready → 只列 3 行。
  - completed 不进摘要：计数只数 pending/in_progress。
  - 空板省略：`listTasks` 返回 `[]` → 无 `[Tasks` 行，文本与 loop 4 逐字节相同。
  - 未启用省略：`isEnabled` → false。
  - 未提供降级：`ctx.get` → undefined；且 crew `inject` 数组不含 `agentTeams`。
  - 认领计数：同一任务 claim 后 ready 减一、claimed 行 `→ owner`。
  - scopes 多范围：`['a/', 'b/']` → `scopes: a/ +1`。
  - `listTasks` 抛错：成员行完整、任务段省略、`log.warn` 一次、`list_agents` 仍替换 content。
  - `isEnabled` 抛错：同上（独立用例）。
  - 任务变化不绕过冷却：同成员集合、任务 0→5 条，3 分钟内不注入第二条。
  - worker 侧回归：worker pre-step 不注入。
- 冒烟（新增 3 条）：有 ready 任务时注入文本含 `task-N`；`agentTeams` 未提供时 `apply()` 挂载成功且花名册可用;`listTasks` 抛错时 `list_agents` 的 `content` 替换照常、`value`/`isError` 不变。

### 手动（M1）

重建后由用户重启 dsh，在本会话复验（Team 模式已开，8 成员现场）：

1. 提前 `team_task_create` 两条带 `write_scopes` 的任务，一条 blocked。
2. 重启后任发一句话：注入尾部出现 `[Tasks | ...]`，ready 行带 `scopes:`。
3. `list_agents` 同文；认领一条后再看（冷却内）：ready 减一、claimed 行 `→ agent-N`。
4. 红线 1：含任务段的注入延迟 ≤2 s（预期 <50 ms 级）。
5. 红线 2：worker 侧会话日志无 `[Tasks`；任务板工具 `value`/schema 不变。
6. 50% 提示不专门造压（单测覆盖）。

## Key path

1. `packages/crew/src/roster.ts` 增 `summarizeTasks`；`src/roster-context.ts` 两个注入面接 `agentTeams` 探测与任务段拼接；`test/roster.test.ts` 假件与用例；`smoke.mjs` 探针；`package.json` 0.3.2。自检命令见验收。
2. 独立评审：实现与自动化验收通过后，交给未参与编写的 sub-agent 对照本契约审代码与测试；阻塞问题修到通过，最多 3 轮，不收敛立即停下报告。
3. 交接 loop review：独立评审通过、手动项交用户确认后，主动提示进入 `loop-iterate`。
