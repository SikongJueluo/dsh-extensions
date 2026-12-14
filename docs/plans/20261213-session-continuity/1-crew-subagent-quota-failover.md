# Loop contract: 子 agent 撞配额时按 crew 候选换道续跑

## Final goal

会话中断不再需要人重新点火：能续的当场换道继续，不该续的立刻停住并留下可核查的现场。crew 的路由候选表成为唯一的「换谁」依据，auto-continue 成为唯一的「什么时候续」的依据，两者都不猜。

## Starting point

- crew 的 `selectRoute`（`packages/crew/src/index.ts`）按 `crew.yaml` 的候选顺序挑选，判定有三条：ACP 候选缺 `preset` 跳过、`ctx.llm.resolveCallConfig` 失败跳过、`ctx.get('planUsage')` 报窗口耗尽跳过；选中结果只作为 `agentOptions` 传给 `startActivation`，**不记录 child 用了哪条路由的第几个候选**。
- auto-continue 的 `agent/request-error` 监听（`packages/auto-continue/src/recovery.ts`）只接管 `QUOTA`/`RATE_LIMIT`（等待 reset 后 `{kind:'retry'}`）和 `SERVER`/`TIMEOUT`/`TRANSPORT`/`EMPTY_RESPONSE`（退避后 `{kind:'retry'}`），对子 agent 与根会话一视同仁，不知道 crew 的存在。
- 宿主限制（已核 dsh 0.2.2-rc.5）：`RequestErrorAction` 只有 `{kind:'retry'} | undefined`；重试循环每次复用本 step 在 preStep 冻结的 `decision.selection`；`agent/request` 想改 provider/model 会直接抛错。**同一 step 内换 provider 不可能**。
- `agent.model.select()` 只追加一条 `model/selection`，下一个 turn 的请求即用新路由，历史与上下文保留。
- 子 agent 的会话结算（`dsh-subagent` 的 `watchLocalSettlement`）在 `whenIdle()` 上等 driver；`followup()` 在 phase 为 idle 时立刻建新 driver 并替换 `activityDone`，因此 idle 那一刻投递不会让 epoch 提前结算；`foldConsumedWork().end` 取最后一个被消费的 turn，换道后的成功 turn 会让 epoch 判 `completed`。
- 仓库里没有真 Agent 的测试替身：crew 的 `smoke.mjs` 和 `test/*.test.ts` 都是 fake ctx。`dsh headless` 在隔离 `DSH_HOME` 下可用（已实测 `dsh headless --help` 会在临时 `DSH_HOME` 内建 profile 并正常解析参数）；`ctx.llm.registerAdapter(providers, adapter)` 是假 provider 的落点，adapter 只需实现 `stream`。

## Minimum closed loop

- Endpoint: crew 在启动子 agent 后记录 `childId → 路由 + 候选下标 + preset`，并对外提供 `crew.advance(childId)`；auto-continue 遇到配额类失败且目标是 crew 启动的子 agent 时，调 `advance` 取下一个可用候选、`agent.model.select()` 切过去、放掉本 step（不 retry、不写 spool），在子 agent 回到 idle 的那一刻投一条续跑消息，让它在新 provider/model 上把原任务做完，前台 `subagent` 调用最终返回成功结果。换无可换时完整退回现有的配额等待。
- Boundary: 不做事前预判换道（turn 运行中提前切）；不持久化 `childId → route`，进程重启即失效并回退等待；不改宿主代码；不改变瞬时故障、根会话、非 crew 子 agent 的任何行为；只在同一条路由的候选表内移动，绝不跨路由；不做子 agent 中断与插件就绪等待（后续 loop）。

## Principle and decisions

### 为什么不是 retry，而是「放掉本 step + idle 后续跑」

三条源码事实封死了 retry 携带 model 的路：`RequestErrorAction` 没有字段位；重试循环复用 `decision.selection`；`agent/request` 改 provider 直接抛错。所以换道必须跨 turn，状态机固定为三步：

1. `agent/request-error` 命中配额、且 `ctx.get('crew')?.advance(sessionId)` 返回候选 → `agent.model.select(候选)`（当前 step 的选择已冻结，此刻 select 安全）→ 记 pending（按 sessionId）→ 返回 `undefined`，本 step 不 retry，该 turn 以 `error` 结束。
2. `agent/status` 里该 session 变为 `idle` → **同步**投 `agent.followup(...)`（同步是硬约束：宿主在 driver 的 finally 里同步发 `agent/status`，此时 phase 已是 idle，followup 会立刻重开 driver 并替换 `activityDone`；改成微任务或定时器就会让 `whenIdle()` 先返回、epoch 提前结算）。
3. 换道后的 turn 正常完成，前台结果由最后一个 turn 决定，返回 `completed`。

### crew 侧数据与判定

- 记录：`Map<SessionId, { routeId, index, preset }>`，只在内存；启动成功后写入，`advance` 成功后更新 `index`；容量上限 256 条，超出按插入顺序淘汰。父 agent 的 disposal 不清空（child 可能比父的 tool 调用活得久），进程重启自然丢失。
- `selectRoute` 增加 `from` 参数并返回选中的 `index`（默认 0，既有调用与断言不变）。`advance` 从 `index + 1` 起按同一套三条判定往后试，并额外加一条：候选的 `preset` 必须与原候选**完全相同**（都无 preset 或同一 id）。理由：子 agent 的 preset 在启动时绑定，mid-session 换 preset 不支持，ACP adapter 又要求 preset 与 provider 对齐。
- `advance` 的失败语义：未知 child、无记录、全部候选不可用、`selectRoute` 抛错，一律返回 `undefined` 且**不改记录**（下一次请求仍从同一位置重试）；不向调用方抛错，也不写日志噪音，只在 crew 侧 `warn` 一条说明跳过了谁。
- 服务面（auto-continue 用 `ctx.get('crew')` 可选读取，不写进 `inject`，插件加载顺序无关）：

```ts
// dsh-crew 通过 ctx.provide('crew', ...) 暴露
interface CrewFailover {
  /** 把 crew 启动的子 agent 移到候选表里的下一个可用候选；不适用时给 undefined。 */
  advance(childId: string): Promise<
    { provider: string; model: string; reasoningEffort?: string } | undefined
  >
}
```

- auto-continue 侧在自己的 `shims.d.ts` 里按结构声明同形状的 `crew`，不新增包间依赖（与 `planUsage` 的 shim 惯例一致）。

### auto-continue 侧判定顺序

`agent/request-error` 里，在现有逻辑之前加一个前置分支，命中条件全部成立才换道：`failure.code` 属于现有 `QUOTA_CODES`；`crew.advance` 存在；`advance` 返回候选。命中则走上面三步，其余情况（瞬时故障、根会话、crew 缺席、`advance` 给 undefined、`advance` 抛错）一律落回**现有代码路径，不加任何判断**。现有 `plan`/spool/`cancellableSleep` 一行不改。

监听器必须 **prepend**：宿主的 `dsh-llm-retry` 把下游返回的 `undefined` 当作「可以重试」的许可（`always` 策略下尤其如此），普通注册会被它抢先，于是重试的仍是已冻结的旧 selection。prepend 之后换道在所有已加载的重试插件之前接管配额失败。

- 续跑消息沿用现有风格：`[auto-continue] The <provider> <code> limit ... ; continue the delegated task from where it stopped`，并把换道目标写进去，方便事后看会话日志的人知道发生了什么。
- 可见代价（已确认接受）：子 agent 日志里多一条 `error` turn，界面上看得见一次失败。
- 不新增配置项：装上 crew 与 auto-continue 即默认生效；想关掉就停用 auto-continue。

## Acceptance

- Automated:
  - Command: `pnpm check:quality`（全量：format、comments、lint、types、smoke、tests、build、client、pack、storybook）。迭代期用 `pnpm check:quality --only=format,comments,lint,types,smoke,tests` 收敛，交付前跑全量。端到端脚本 `node packages/auto-continue/scripts/smoke-failover-e2e.mjs` 由 `check:smoke` 自动发现并执行（需实机 boot `dsh headless`，实测耗时在实现时回填；若实测超过 `check-smoke` 的 180s 上限，改为 `packages/auto-continue/scripts/e2e-failover.mjs` 手动脚本并在本页记录原因）。
  - Cases:
    - crew（`packages/crew/test/failover.test.ts`，fake ctx 风格照现有 `test/preset.test.ts`）:
      - `advance` 从记录下标 +1 起试：第一个候选 `resolveCallConfig` 抛错、第二个 `planUsage` 耗尽、第三个可用 → 返回第三个的 provider/model/effort，记录下标推到第三个。
      - 全部不可用 → `undefined`，记录下标不变。
      - 未知 childId、未记录的 child → `undefined`。
      - preset 不同即跳过（原候选无 preset vs 候选有 preset；`acp-x` vs `acp-y`）；相同则可用。
      - 连续两次 `advance`：第二次从第一次成功位置之后继续，不会重复同一候选。
      - `selectRoute` 回归：既有三条跳过判定、`notice` 文本、「无候选可用」的报错文本都不变；`from` 省略时行为与今天一致。
    - auto-continue（`packages/auto-continue/test/failover.test.ts`，fake ctx 照 `smoke.mjs` 的 `makeCtx`）:
      - 配额命中 + `advance` 给候选 → `advance` 调一次、`agent.model.select` 收到该候选、本 step 返回 `undefined`（断言没有写 `llm/retry`、没有写 spool）。
      - 随后 `agent/status` 变 `idle` → `followup` 恰一次，文本含 `[auto-continue]` 与目标 provider/model；同一 session 再变 idle 不重复投递。
      - `advance` 给 `undefined` → 走现有等待：写一条 `llm/retry` + spool 有该 session，且没有 select、没有 followup。
      - `advance` 抛错 → 同「给 undefined」，并多一条 warn；不 select、不投续跑消息。
      - 换道成功时即使持久化开启也不写 spool、不写 `llm/retry`。
      - 已有原生重试监听器先注册（模拟 `llm-retry` 的 `always` 策略，或把 `QUOTA`/`RATE_LIMIT` 列入 `retryableCodes` 的 normal 策略）时，换道仍先接管：原生监听器一次都不被调用，`select` 照常，本 step 仍返回 `undefined`。
      - 根会话配额失败 → 与今天字节级一致（`llm/retry` + spool）；crew 已装但 `advance` 对根会话返回 `undefined` 时同样。
      - 瞬时故障（`SERVER`）、crew 服务缺席 → 与今天一致。
      - pending 清理：换成非 idle 状态、agent disposed 之后不再投递。
    - 端到端（`packages/auto-continue/scripts/smoke-failover-e2e.mjs`）：隔离 `DSH_HOME`（`mkdtemp` 于 `$DSH_SCRATCH`），overlay 加载 `packages/crew/dev.patch.yml` 的 preset-standard + crew、auto-continue、以及 fixture 插件 `packages/auto-continue/test/fixtures/fake-providers.mjs`（`registerAdapter(['fake-root','fake-a','fake-b'])`：`fake-a` 恒抛 `LlmError(...,'QUOTA')`；`fake-b` 返回固定文本；`fake-root` 首轮发 `subagent` 工具调用（`route: execute`），拿到工具结果后返回文本）；`agent-default-model` 覆盖为 `fake-root/fake-root`；`$DSH_HOME/crew.yaml` 的 `execute` 候选为 `fake-a` → `fake-b`。断言：
      - 退出码 0，stdout 最终文本等于 `fake-b` 的固定串。
      - 子会话日志里存在一条 `turn/end` reason `error`；其后**第一条**请求的 header 是 `fake-b`；该请求之后的**第一条** `turn/end` 判 `completed`（不接受「后面某处出现过 fake-b」或「后面某处完成过」这种弱断言）。
      - 会话日志里 `subagent` 工具的 result 不是 error。
      - 该子会话没有 `llm/retry` 事件。
    - 实测（2026-12-13 回填，本机 dsh 0.2.2-rc.5）：`pnpm check:quality` 14 步全绿；新增用例 crew 13 例（该包合计 155 例）、auto-continue 16 例（独立评审后补了优先级、spool 与根会话用例）；e2e 单次耗时 2.5–2.6 s，远低于 `check-smoke` 的 180 s 上限，因此保留为门禁内 smoke，不需要降级为手动脚本。`dead-code` 步为让端到端 fixture 与 `dsh` CLI 如实入图，按批准新增 3 条 Fallow 入口建模，记在 quality-gates.md §4.6。
- Default behaviour: 同时装上 crew 与 auto-continue 后立即生效，无需配置；子 agent 撞配额且同路由还有可用候选时自动换道并续跑，界面上该子会话会看到一条失败、一条续跑。crew 未安装或未启用时，auto-continue 行为与今天完全一致（等待 reset 后 retry）。候选表全部不可用时回到等待，不会擅自跨路由选模型。子 agent 中断、插件就绪等待尚不存在，相关竞态仍按今天的表现。
- Manual: 无。这一圈全部可自动断言；界面上那一条失败 turn 是接受的行为，不需要人工确认。

## Key path

1. 按层实现并自检：crew（`selectRoute` 的 `from`/`index`、记录、`ctx.provide('crew')`、`advance`）→ crew 测试 → auto-continue（shim、request-error 前置分支、idle 投递、pending 清理）→ auto-continue 测试与 `smoke.mjs` 回归 → e2e fixture 与脚本。每层一个 `jj` 层，测过再 `jj new`。
2. Independent review: 自动化验收通过后，另起一个未参与实现的 subagent，钉死被审范围（`jj diff -r <change-id>`）与本契约，禁止全仓探索；有阻塞问题就修并复审，最多 3 轮；评审期间冻结该层，不在原层上改写。3 轮不收敛立即停下报告。
3. Hand off to the loop review: 评审通过后进入 `loop-iterate`，把实测数字与偏差补进本页。

## Review

### Reviewed revision
- Round 1（agent-3）：`lzuvuyzxxxol..mwsqwlnpqxzs`（契约 + 四层实现），判 **rework**，三条阻塞：原生重试可先于换道接管、e2e 断言过弱、缺少否定断言。
- Rework 层：`wlnvwrrx`（父 `mwsqwlnpqxzs`），同一层里同步收紧了契约 Acceptance（补 prepend 要求与「下一条请求/该请求自己的 turn」断言）。
- Round 2（agent-4）：只审 `wlnvwrrx`，逐条 resolved、无新阻塞，判 **pass**。
- 评审后六层 commit id 未再变动（`wlnvwrrx` = `c33982b`）；唯一的历史变动是并发会话的 `feat(reme)` 提交被 rebase 到本圈之上。

### Against expectations
- Met：Endpoint 全部达成——crew 记录 `childId → 路由/下标/preset` 并 `ctx.provide('crew', { advance })`（`packages/crew/src/index.ts:390`）；auto-continue 在 prepend 的 `agent/request-error` 分支里换道、`idle` 时同步投续跑消息、候选用尽回退现有等待（`packages/auto-continue/src/failover.ts`）。Boundary 全部守住：无预判换道、无持久化、未改宿主、瞬时故障/根会话/crew 缺席行为由测试钉住、只在同路由候选表内移动。
- Met（验收）：`pnpm check:quality` 14 步全绿（2026-12-13 18:46，在全部本圈内容上跑的全量门禁）；crew 155 例、auto-continue 换道 16 例；端到端真实 `dsh headless` 1.8–2.7 s，`check:smoke` 自动发现。2026-12-14 环境修复完成后再跑全量 15 步全绿（新增了 `script-tests` 步）。
- Not met：本圈无。
- Carried：无业务债。2026-12-14 复核时全量门禁有 3 步红，红点全在另一会话提交的 `docs/plans/20261213-profile-reload-kills-turns/repro.mjs`（非本圈内容），已在本轮环境修复里清掉。

### Environment and harness
- 端到端补上守卫：`fake-a` 现在声明 `always` 重试策略，e2e 开跑前先 `--dump-config` 断言 `llm-retry` 已挂载。这样「原生重试抢先」这类回归会被门禁抓住，而不是只靠评审手工复现。
- `vitest` 收进 `pnpm-workspace.yaml` 的 catalog（23 个包改 `catalog:`，解析版本不变），以后加测试不再手改锁文件。最新是 5.1.2，3→5 的大版本升级是独立任务，不在本圈。
- 一次性 repro 脚本从 `docs/plans/` 移到 `scripts/profile-reload-repro.mjs` 并登记 `pnpm repro:profile-reload`，同时修掉它的注释与 lint 违规；三条红门禁恢复绿。
- 仓库 `AGENTS.md` 增加端到端验收模板指针。
- 全局 `~/.dsh/AGENTS.md`（nix 管理）待落地三条会话卫生规则，文本见 `docs/plans/dsh-agents-md-session-hygiene.md`：jj 单写者（过渡规则）、`docs/plans` 只放契约/评审、评审一轮一实例。
- 清掉 `packages/oauth-providers` 这类无 `package.json` 的历史残留（已移到 `/tmp`），消除 fallow 的 workspace 警告。
- 观察到的偶发：全量门禁第一次跑时 `packages/handoff/smoke.mjs` 因 spawn-cycle 时序判失败（meta 缺 `marked`），单独跑 3/3 通过、`check:smoke` 重跑通过；未改它，作为已知 flake 记在这里。

### Input to the next loop
- Big circle：不变——会话中断不再需要人重新点火，能续的当场换道继续，不该续的立刻停住并留下可核查的现场。
- New starting point：下一圈做「子 agent 中断」（级联停止 + 止损条件）。「插件就绪等待」与「覆盖面补齐」排在其后；覆盖面与另一会话正在做的 profile-reload / restart-mirror 语义正面重叠，切进去前先划界。
- 新增候选 loop：`dsh-session-guard` 插件（检测两个 active session 对同一路径同时有写权限时插入提醒），替代过渡期的人工规则；仓库已有 `packages/jj-workspace` 负责按会话隔离 workspace，两者互补。
