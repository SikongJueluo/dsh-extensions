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
