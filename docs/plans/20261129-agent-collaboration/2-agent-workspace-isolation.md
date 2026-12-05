# Loop contract: worker 隔离工作区（jj workspace + 自动快照）

- 日期：2026-11-29
- 来源：`AI-Agent-协作优化.md`（15 轮讨论稿）+ 本目录 1 号 loop 的 review
- 前序 loop：`1-blackboard.md`（会话树共享黑板，已验收）

## Final goal

把 handoff 式「物理隔离」改造成「隔离 + 一条窄管道」：lead 与 worker 各自独立的 jj 工作区，lead 用 change 审查 worker 的产出，不再共享同一个工作目录、也不靠人同步。

## Starting point

- 1 号 loop 的黑板已可用（`packages/blackboard`，18 tests + R1 通过）。
- 调研结论（2026-11-29，宿主 `dsh` 0.2.2-rc.5）：
  - `SubagentStartRequest.cwd?: string` 已存在；相对路径按父当前目录解析，省略则继承父（`dsh-subagent/src/types.ts:146`、`manager.ts:495-500`）；生效走 `workingDirectory.set(child, cwd)`，目录必须已存在（`dsh-working-directory/src/index.ts:188-215`）。
  - 我们的 `crew` 禁用了宿主 `tool-subagent` 两行，自己的 `subagent` / `create_agent` 的 `startRequest` **没有 cwd**（`packages/crew/src/index.ts:440-447`、`461-468`、`604-700`）。
  - 仓库已有 `createJjWorkspace`（`packages/jj-workspace/src/jj.ts:352`，barrel 已导出），但唯一入口 `worktrees.create()` 会切换**调用者自己**的 cwd（`service.ts:367`），没有「为别人建」的口子。
  - 沙箱可写根沿父 `header.cwd`（`dsh-subagent/src/child-agent.ts:144`、`dsh-sandbox-policy/src/index.ts:223-228`）→ worker 换 cwd 只是**软隔离**。
  - 实测（本仓库，573 个受跟踪文件）：`jj util snapshot` 无变化 0.00–0.01s，有变化 0.03s；`jj -R <path> util snapshot` 可替任意 workspace 快照且幂等。
  - 实测：`jj diff -r '<ws>@'` **不会**自动快照那个 workspace（worker 新文件不出现）；worker 的 change 在 `jj workspace add` 时分配，之后改文件不变。
  - `tools/post-execute` 是 cordis `waterfall`，listener 返回的 Promise 会被 await（`cordis/lib/index.js:906-918`）→ 在这里 `await` 快照是确定性的；`subagent/end` 与 `agent/status` 走 `emit`（不等待，`index.js:861-868`）。

## Minimum closed loop

- **Endpoint**：lead 用 bash 建 `jj workspace`，派 worker 时给 `cwd`；worker 在该工作区改文件；插件在 worker 每 turn 首次写后自动快照，并在 lead 等待它时补一次；lead 在自己工作区用 `jj diff -r '<workspace名>@'` 看到完整增量，且 lead 自己的 `@` 与工作区未被移动。
- **Boundary（本轮不做）**：
  - 自动建 workspace / 自动删 workspace（`jj workspace remove` 留给人或 lead）
  - 沙箱级硬隔离（需改宿主，另出计划文档）
  - `bash` 写文件后的快照（只覆盖 `edit` / `write` / `apply_patch`）
  - 新增 `create_isolated_workspace` 工具
  - `snapshotOn` 之类配置项（固定 turn 模式）
  - `writeScopes` 硬写锁（本轮明确砍掉）、`send_message` 自动等待（C）、防打断（D）、活跃 agent 上限（E）

## Interface and decisions

### crew 工具参数（新增可选 `cwd`）

```text
subagent({ route, description, prompt, cwd?, run_in_background? })
create_agent({ route, description, role, cwd? })
```

- `cwd` 原样进 `startRequest`，由宿主解析：绝对路径原样，相对路径相对父当前 cwd。
- 目录必须已存在；不存在时宿主报 `WORKING_DIRECTORY_NOT_FOUND`，crew 不吞错、不创建 agent。
- 不传 = 继承父目录（现有行为，回归项）。

### 自动快照（`packages/jj-workspace` 内新增 listener）

- **触发 A**：任意非 root agent 的 `edit` / `write` / `apply_patch` 成功后，本 turn 尚未快照 → `await jj -R <该 agent 的逻辑 cwd> util snapshot`；本 turn 已快照 → 只置 dirty。
- **触发 B（确定性兜底）**：`wait_agent` / `send_message` 的 post-execute 返回前，对 dirty 的记录逐个 `await` 快照（worker 数量个位数，每个约 30ms）。
- **turn 边界**：`agent/status === 'idle'` 清该 agent 的 turn 标记（`emit`，只清标记，无时序依赖）。
- **非 jj 目录**：快照命令失败即缓存 negative 并跳过，不刷日志。
- **失败隔离**：任何快照错误只 `ctx.logger.warn`，绝不改工具结果、绝不阻塞工具。
- 不加配置项：固定上面的「turn 首次 + lead 等待兜底」。

### 审查

- lead 在**自己**的工作区执行 `jj diff -r '<workspace名>@'`（revset 直接引用 worker 那个 workspace 的 working copy）。
- 不需要额外工具，也不需要在创建时记录 change id。

### 包与依赖

- `crew`：`subagent` / `create_agent` 的 schema 各加 `cwd`，`startChild` 的 spec 与之透传，进 `startRequest`。
- `jj-workspace`：在 `JjWorktreeService` 内挂 `tools/post-execute` 与 `agent/status` 监听，复用既有 `subprocess` 与 `workingDirectory`；不新增依赖、不新增包、不改 patch 行。
- 无新工具、无新配置键。

## Acceptance

### 自动化

- 命令：
  ```sh
  pnpm --filter dsh-crew test        # 若该包已有测试入口
  pnpm --filter dsh-jj-workspace test
  pnpm typecheck && pnpm build
  ```
- 用例：

| # | input | assertion |
|---|---|---|
| A1 | `subagent({ route, description, prompt, cwd: ".agents/workspaces/w1" })` | `startActivation` 收到该 `cwd` 字符串（mock provider 捕获） |
| A2 | `create_agent({ route, description, role, cwd })` | 同上 |
| A3 | 不传 `cwd` | `startActivation` 的请求里没有 `cwd` 键（回归） |
| A4 | 临时 jj 仓库：worker 的 `edit` 成功 | post-execute 返回时 `jj diff -r '<ws>@'` 已非空 |
| A5 | 同一 turn 内第二次 `edit` | 不再执行快照（只置 dirty；用命令计数断言） |
| A6 | lead `wait_agent` 返回前，worker 有 dirty | 返回时已快照，`jj diff -r '<ws>@'` 含最后一次改动 |
| A7 | 非 jj 目录里 `edit` | 不快照、不抛错、工具结果与原生 `content` 不变 |
| A8 | 快照命令失败（如 `jjCommand` 指向不存在） | 工具结果不变，只有 warn |

### 手动（M1）

1. `pnpm build`，用 `packages/jj-workspace/dev.patch.yml`（或已装 bundle）起临时 dsh。
2. lead：`jj workspace add --name w1 -r @ -- .agents/workspaces/w1`，再 `subagent({ ..., cwd: ".agents/workspaces/w1" })` 让 worker 改一个文件。
3. 断言：worker 不跑任何 jj 命令；lead 不跑快照命令，直接 `jj diff -r 'w1@'` 就能看到增量；lead 的 `@` 与工作区未动；`jj workspace list` 两个 workspace 共存。
4. 红线：不改原生工具参数/语义；除 `.dsh/` 与 `.agents/` 外不产生文件；`bash` 写文件不触发快照（预期行为）。

## Key path

1. `crew`：两处 schema 加 `cwd`，`startChild` spec 与 `startRequest` 透传；补 A1–A3 单测。
2. `jj-workspace`：`JjWorktreeService` 挂 `tools/post-execute`（写工具触发 A + `wait_agent`/`send_message` 触发 B）与 `agent/status` 清标记；维护 `Map<agentId, {cwd, dirty, snappedThisTurn}>`；jj 判定缓存 negative。
3. 单测 A4–A8：临时 jj 仓库 + 假工具执行上下文，不启 LLM。
4. `pnpm typecheck` / `build` / 门禁全绿。
5. M1 真机跑通，把 lead 的 `jj diff -r 'w1@'` 输出与两个 workspace 状态贴给用户。

## Review

> 评审日期 2026-12-05。方式：`review` 路由独立 agent 三轮——首轮逐条对照契约，第二、三轮验证返工。实现方按发现返工三轮并复跑门禁。第三轮后按契约「最多 3 轮」停下汇报，剩余两项经用户同意直接修复，**未再开第四轮独立评审**，在此留档。
> 范围：`packages/jj-workspace` 的 worker 自动快照与 `packages/crew` 的 `cwd` 透传；父层 preset-kit 改动无关。
> 手动验收（M1）：lead 已用真实委派跑通端点（证据见下），运行时加载的是返工前的 0.1.0 构建；修复后的 `lib/index.js` 已重建（profile 以符号链接指向本仓库），下次重启 dsh 生效。真实双 agent 手感待用户确认。

### Against expectations

- **Met（Endpoint）**：worker 在自己的 workspace 写文件后，lead 在自己的工作区用 `jj diff -r '<workspace名>@'` 能看到增量；lead 的 `@` 与工作区不动；`jj workspace list` 两个 workspace 共存。
  - M1 真机（当前运行的 dsh 会话，真实 `subagent` 委派）：临时 jj 仓库放在 `<repo>/.tmp/m1-sandbox`（忽略目录），`jj workspace add --name w1 -r @ -- .agents/workspaces/w1` 后 default 与 w1 并存；worker 的 `cwd` 指向 w1，只创建 `m1-proof.txt` 且被明确要求不运行任何 jj 命令。lead 不跑快照命令，`jj -R <repo> diff -r 'w1@' --summary` 输出 `A m1-proof.txt`；`jj -R <repo> diff -r '@' --summary` 只有 base 的 `README.md`。
  - 边界：这次运行发生在返工之前，证明的是端点与接线在真实宿主成立；三轮评审发现的竞态由单测覆盖，不在这条 M1 里。
- **Met（自动化）**：`pnpm --filter dsh-jj-workspace test` 72 passed（6 个文件，`worker-snapshot.test.ts` 从 13 增到 28）；`pnpm --filter dsh-crew test` 6 passed；`pnpm typecheck`、`pnpm build`、`oxlint packages/{jj-workspace,crew}`（0/0）、`oxfmt --check`、`check:comments`、`smoke` 全绿。
  - A1–A8：A1–A3 用真实注册工具捕获 `startActivation` 请求（绝对 cwd、相对 cwd、缺省无 cwd 键三种）；A4–A6 用真实临时 jj 仓库与真实 `jj diff` 断言落盘与 lead 工作区不动；A7/A8 用真实 tools pipeline 与「不装插件」控制组逐字节对比，并补了失败重试与真实恢复落盘。
- **Not met（审查发现，已在本轮返工修复并复验）**：
  1. 快照完成时无条件清 `pending`，会删掉快照期间新到的写 → 改为先认领再快照（`pending.delete` 移到 `await` 前），失败/取消回填；补 gate 回归。
  2. `createPostExecute` 未使用 `ToolExecution.signal`，取消要等快照跑完（单命令上限 60s） → `AbortSignal.any([lifetime, signal])` 贯穿探根与 jj 子进程，取消静默且保留 dirty；补两条 abort 用例。
  3. 根探测只找 `.jj`，worker 在嵌套 Git worktree 时会穿到外层 jj 根，误快照 lead 工作区 → 改为复用 `findVcsRoot`（更近的 `.git` 截断，colocated 仍认 jj）；补嵌套 Git 用例。
  4. 失败记录补偿成功后不释放，`agent/disposed` 直接丢 dirty → 记录改持 `session`，加 `active`/`inFlight`/`unresolved`，`retire` 后异步补拍，干净才释放。
  5. README 把「尽力快照」写成「一定看得到增量」、测试数写死、`jj workspace forget` 语义与 0.47 不符、crew README 说 `create_agent` 目录「创建时固定」 → 全部收窄/更正，验证段不再写死数字。
  6. 在途快照被 `resetTurn` 当成「已干净」删记录，失败回填到脱离 Map 的旧 record，之后永不重试；`flushDirty` 结尾按 id 删还可能删掉同 id 的新 turn 记录 → `inFlight` 计数 + `releaseIfDone` 身份校验（`records.get(session.id) === record`）。
  7. `agent/turn-stopping` 里清 turn 标记与宿主 steering 语义冲突（同一 turn 被续写时会重复 eager 快照） → stopping 只 flush，turn 标记只在 `agent/status === 'idle'` 清。
  8. 取消探根会把一次已成功写的通知丢掉（既没进 pending 也没建记录） → 新增 `unresolved` 待补队列，下一次 flush 重新探根。
  9. `flushDirty` 只遍历 pending、不等别的 flush 正在跑的 snapshot；正常两个 worker 就能让 lead 的 `wait_agent` 提前返回、少最后一个文件（破 A6） → 按 root 串行化并保存 Promise，`flushDirty` 先 `joinRunning`（等待可被本次调用者取消）。
  10. `unresolved` 在重新探根遇到暂时性 I/O/权限错误时被当成「确定不是 jj」永久删除 → `RootProbe` 区分「确定无根」与「探测失败/取消」，后者保留重试。
  - 第 9、10 项是第三轮评审发现、修复后未再复核的部分；其余项均经下一轮独立核实。
- **Carried（留给后续 loop）**：
  - 记录积压无上限：快照持续失败或已注销的 worker 会保留记录（session 引用）直到成功或实例卸载，Session 本身还持有完整日志；后续 loop 需要定清理/排空策略，不能为了释放内存丢掉 dirty。
  - 契约措辞待修订：「每 turn 首次写」实际是「每个 idle 周期、每个 workspace 首次写」；正常 turn 收尾仍有最终可见性，取消/错误退出留给下一次有效 flush。
  - 未覆盖测试：真实 `workspace-write` 沙箱可写根下的接线（现有接线测试用直通 confine）、真实 steering 端到端（现为事件级模拟）、多 worker 并发 flush 的端到端（只有单元级门闩）。
  - 已知边界（契约 Boundary 内）：`bash` 改文件不单独触发快照；worker 用绝对路径写到自身 cwd workspace 之外不追踪。
- **契约偏离（review 不改正文）**：
  - 契约只写 `agent/status === 'idle'` 清标记；实现在 `agent/turn-stopping` 多做一次待补 flush（契约外增强，补齐「连续 turn 之间不经过 idle」的可见性），但不在那里清标记。
  - 契约写「非 jj 目录：快照命令失败即缓存 negative」；实现只在探根**确定**没有 jj 根时永久缓存，命令失败保留待补重试。
  - 去重粒度是 per-agent per-workspace，turn 标记在 idle 清，与契约的「每 turn 首次写」表述不同。

### Environment and harness

- M1 可以在当前 dsh 会话里跑（临时 jj 仓库放忽略目录 `.tmp/`），不必起临时 dsh 进程；代价是验证的是会话启动时加载的构建，修复要重启 dsh 才生效。
- 执行方两次忘记先格式化再跑门禁，`format:check` 失败一次；返工流程里应把 `oxfmt` 放在跑测试之前。
- 全仓 `pnpm lint` 现有 2 个错误来自父层 preset-kit 未完成改动，与 loop 2 无关；本轮用包级 `oxlint` 验证。
- 三轮评审各挖出一层更深的并发问题。`worker-snapshot.ts` 现在有 `snapped`/`pending`/`unresolved`/`inFlight` 四个状态字段、按 root 的串行闸与两条 flush 路径；复杂度本身是信号：下个 loop 宜简化或收紧这个机制，而不是继续叠加。最后两项修复未经独立复核，若后续改这块，优先审 `running`/`joinRunning`/`RootProbe` 三处。

### Input to the next loop

- **Big circle**：stands —— 「隔离 + 一条窄管道」已经成立：worker 不用碰 jj，lead 用 change 审查增量。
- **New starting point**：`packages/jj-workspace` 的 worker 自动快照可用（并发、取消、生命周期、嵌套 VCS 边界都有防护与回归）；`packages/crew` 的 `cwd` 透传可用。下一 loop 建议从用户当前痛点切：主 agent 承担了过多串行工作，任务排队等 lead；花名册/防自审、workspace 生命周期自动化、`writeScopes` 硬写锁仍未做。
