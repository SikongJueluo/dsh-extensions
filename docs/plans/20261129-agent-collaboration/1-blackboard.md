# Loop contract: 会话树级共享黑板（board_write / board_read + 搭便车）

- 日期：2026-11-29
- 来源：`AI-Agent-协作优化.md`（15 轮讨论稿，2026-11-28）
- 前序 loop：无（本目录首个 loop）

## Final goal

把 handoff 式「物理隔离」改造成「隔离 + 一条窄管道」：lead 与 worker 保持各自独立的上下文与工作区，但通过同一棵 subagent 树共享的会话级黑板自动交换少量硬事实（契约 / 坑点 / 决策），不再需要人工复制同步。

## Starting point

- 讨论稿 15 轮已收敛：黑板 = 单文件 Markdown + 细粒度带锁工具；不引入 RAG / 记忆系统 / 打分；薄壳观测、保留主模型调度权；跨模型不 fork、只做洁净交接。
- 宿主事实（dsh 0.2.2-rc.5 源码与 Host Inspect 核实）：
  - 工具**参数不可改写**（`dsh-tools/src/contracts.ts:366-375`："Input rewriting is excluded because arguments are already logged and presented"）。讨论稿里「给 `team_task_update` / `send_message` 增加必填 `blackboard_delta`」不成立。
  - 工具返回值可经 `tools/post-execute` 替换：`PostToolDecision`（contracts.ts:386-389）支持 `{kind:'accept', content}`、`{kind:'accept', value}`、`{kind:'block', feedback}`；`dsh-spill-policy/src/index.ts:134-152` 是可抄模板。
  - `ctx.agentTeams` 是 CAS 任务板（`TeamTaskView` 含 revision / writeScopes / owner / writeScopeWarnings）；`maxMembers` 已从 `dsh-agent-team` 删除，成员上限改由 `dsh-subagent` 的 `maxActiveSubagents`（默认 8，volatile）提供。
  - `ctx.subagents` 没有 `listAgents`（需 `listDescendants` / `namesOf` 拼）；生命周期靠 `subagent/start`、`subagent/end`、`agent/status` 观测。
  - 宿主没有现成的共享黑板或 team 消息板（`team/message/*` 是 Historical 遗留）。
- 仓库现状：`packages/` 下已有 handoff、triggers、crew、jj-workspace、session-write-access、task-anchor、context-audit；**没有黑板包**。`.dsh/` 已在 `.gitignore` 中（第 188 行）。

## Minimum closed loop

- **Endpoint**：装上 `dsh-blackboard` 后，同一 root session 树内的 agent A 调 `board_write` 写一条事实；agent B 在 `wait_agent` / `send_message` / `team_task_list` / `team_task_update` 的返回尾部看到该条目标题；B 调 `board_read()` 能读到整板。全程不需要人手工复制。
- **Boundary（本轮不做）**：
  - `jj workspace` 自动创建与 change-id 溯源；`crew` 角色四元组与跨模型禁 `fork`
  - Progress Heartbeat、Grace Period
  - 防自审花名册 / authored 映射
  - `writeScopes` 硬写锁；`bash` 痛点计数器
  - RAG / 记忆系统 / 打分淘汰
  - 黑板条目删除（`resolve`）
  - Web UI（host-only 插件，无 client 半）

## Interface and decisions

### 工具（已与用户逐项敲定，2 必填 + 2 可选）

```
board_write({
  key: "auth-refresh-race",                                  // 必填；稳定键，同 key 即覆写
  summary: "Refresh token 并发会重复失效，测试需串行或 mock 时钟",  // 必填；≤120 字
  kind?: "gotcha",                                           // 可选：gotcha | contract | decision，默认 gotcha
  scope?: "src/auth/"                                        // 可选；路径前缀，默认 "global"
})
→ { version: 7, key: "auth-refresh-race", previous_summary?: "上一版内容" }

board_read()
→ { version: 7, entries: [{ key, summary, kind, scope, author, version }] }
```

- **无乐观锁**：文件级串行锁保证不损坏；同 key 冲突按后写覆盖，用 `previous_summary` 告知覆盖内容。
- **无批量**：多条就多调几次。
- **无删除**：本轮不做 `resolve`；过期条目靠覆写更新，或人手工清理。
- **权限**：整棵树内任意 agent（lead 与 worker）都可读写；`author` 取调用 agent 的树内名字。

### 文件与生命周期

- 路径：`<root session 的 working directory>/.dsh/blackboard/<rootSessionId>.md`；目录不存在自动创建。
- 只对 lead 的整棵 subagent 树可见；session 归档**不清理**（本轮），文件留给人可查。
- 格式（`## [key]` 分段，头部行是元数据，第二行起是 summary）：

```markdown
<!-- version: 7 -->

## [auth-refresh-race] (kind: gotcha | scope: src/auth/ | author: worker-a | v3)
Refresh token 并发会重复失效，测试需串行或 mock 时钟
```

- 写入：插件内单 Promise 队列串行执行读写；读也走同一队列，保证不读到半截文件。
- 软上限 `maxEntries: 40`：第 41 条仍写入成功，但结果尾部附 `[board] 41/40，考虑覆写旧 key`（不拒绝、不阻塞）。

### 读端搭便车

- 注入点：`tools/post-execute` 里对 `wait_agent` / `send_message` / `team_task_list` / `team_task_update` 四个工具的返回做 `{kind:'accept', content: 原文 + 追加块}`。
- 水位线：`Map<agentId, lastSeenVersion>`，每个 agent 独立；新 agent 从 0 开始（首次全量，最多 `firstHintLimit: 12` 行）。
- 追加块形态：

```
[board v7 | +2 since v5]
  auth-refresh-race — Refresh token 并发会重复失效…
  api-timeout — /v2/orders 超时统一 8s
```

- 只推 `key + summary` 标题，正文由 `board_read()` 主动拉（回应用户「不喜欢动态注入 context」的约束：不动 system prompt、不用 `additionalContexts`）。

### 写端提醒

- 触发：`team_task_update(action:"complete")` 且本 turn 未调过 `board_write`。
- 每个 `(agent, taskId)` 只提醒一次；追加 1 行：`[board v7] 本次有新契约/坑点/决策吗？board_write 一行即可。`
- **不阻断**（用户明确选「只提醒，不拦」）。

### 插件形态（默认项）

- 新包 `packages/blackboard`，包名 `dsh-blackboard`，host-only（无 `src/client`、无 `dsh.client`）。
- 源码：`src/service.ts`（文件 IO + 串行队列 + 解析 + 水位线）、`src/tools.ts`（两个工具）、`src/index.ts`（`apply` + Config 注册 + post-execute 挂载）。
- Config：`maxEntries: 40`、`summaryLimit: 120`、`firstHintLimit: 12`、`remindOnComplete: true`、`injectTools` 默认上表四个。
- 按 `packages/triggers` 的双半包骨架裁剪；`defineTool` 用宿主 `ValueSchemaSpec`（非 zod），`output` 必填 `{schema, render}`；类型名用 `ToolCallId`。

## Acceptance

### 自动化

- 命令：
  ```sh
  pnpm --filter dsh-blackboard test
  pnpm typecheck
  pnpm build
  ```
- 用例（vitest，真实 Cordis + 临时目录，不启 LLM）：

| # | input | assertion |
|---|---|---|
| U1 | `board_write({key:"k1", summary:"s1"})` | 返回 `{version:1, key:"k1"}`；文件出现 `## [k1]`；`author` 是调用者；kind 默认 gotcha、scope 默认 global |
| U2 | A 写 `k1=s1`；B 再写 `k1=s2` | version 变 2、返回 `previous_summary:"s1"`、作者变 B、文件里只有一条 |
| U3 | summary 121 字；或 kind 传 `"progress"` | 参数校验失败，文件不变 |
| U4 | 板已有 40 条，写第 41 条 | 写入成功，结果尾部带 `[board] 41/40，考虑覆写旧 key` |
| U5 | `board_read()` | 返回全板，每条含 key/summary/kind/scope/author/version |
| U6 | 新 agent B 首次调 `send_message`（板上有 12 条） | 尾部含 `[board v5 \| +12]`，最多列 12 行；再调一次不再含 |
| U7 | B 已看到 v5；A 写两条到 v7；B 调 `wait_agent` | 尾部含 `[board v7 \| +2 since v5]`，只列这 2 条 |
| U8 | worker 对同一任务调 `team_task_update(complete)` 两次 | 第一次尾部有 1 行提醒；第二次没有 |
| U9 | 两个 `board_write` 并发写不同 key | 两条都在、version 递增 2、文件无截断 |
| U10 | 两棵不同 root session 的树 | 两个文件、互不可见 |

### 手动（R1，由实现方起临时 dsh 进程）

1. `pnpm build`，用 `packages/blackboard/dev.patch.yml` 以 `--patch` 启动一个临时 dsh（非 9090 端口）。
2. lead 派一个 worker：「读 `src/auth/refresh.ts`，把并发重复失效的坑写进黑板」。
3. 断言：worker 调 `board_write`；lead 的 `wait_agent` 返回尾部出现该标题；lead 不读源文件能复述该坑点。
4. 红线：不出现重复提示轰炸、不卡住交卷、不改变原生工具的参数与语义、`.dsh/blackboard/` 之外不产生文件。

## Key path

1. `packages/blackboard` 骨架：manifest / `cordis.patch.yml` / `dev.patch.yml` / tsconfig / tsdown，删掉 client 半边。
2. `src/service.ts`：定位 root session 与 working directory → 建路径；单 Promise 队列；Markdown 解析/序列化；`version` 头；`maxEntries` 软警告；`Map<agentId, lastSeenVersion>`。
3. `src/tools.ts`：`board_write` / `board_read`，参数校验（长度、kind 枚举），违反时返回 `INVALID_ARGS` 风格错误。
4. `src/index.ts`：`ctx.on('tools/post-execute')` 实现读端搭便车与交卷提醒，用 `{kind:'accept', content}` 替换；不做 `additionalContexts`。
5. 单测覆盖 U1–U10；`pnpm typecheck` / `pnpm build` / `pnpm check:comments` 通过。
6. 起临时 dsh 跑 R1，把 lead 的返回值与黑板文件贴给用户。

## Review

> 评审日期 2026-11-29。方式：`review` 路由独立 agent 逐条对照契约 + 实现方复现核实，返工后重跑自动化门禁与 R1。
> 手动验收项（Web UI 原生卡片观感、真实双 agent 手感）按用户要求留待其统一测试，尚未签收。

### Against expectations

- **Met（Endpoint）**：同树 A `board_write` → B 在 `wait_agent` / `send_message` / `team_task_list` / `team_task_update` 结果之后收到 `additionalContexts` 提示 → `board_read()` 读到整板。R1 真机（headless 双 agent）复现：lead 收到 `[board v1 | +1]` 与新条目，落盘 `<rootCwd>/.dsh/blackboard/<rootSessionId>.md` 块式格式正确，`author: worker`。
- **Met（自动化）**：`pnpm --filter dsh-blackboard test` 18/18（U1–U11，含本轮新增 U3b / U6-bo / U7-bo / U10-fork / U8-abort / U11）；门禁 format / check:comments / lint(0/0) / fallow(exit 0) / typecheck / build / check:client 全绿。
- **Met（Boundary）**：`jj workspace` 自动建区、crew 角色四元组、Grace Period、防自审花名册、`writeScopes` 硬写锁、`bash` 痛点计数、RAG/打分、`resolve` 删除、Web UI 均确认未实现。
- **Not met（审查发现，已在本轮返工修复并复验）**：
  1. 解析器 round-trip 缺陷：summary 含 `## [` 或 `<!-- version: 0 -->` 会破坏板结构/版本头 → 改块式格式与按字段名解析。
  2. 树身份靠静态 `parentSession` 链，普通 fork 会串板 → 改宿主权威接口 `ctx.subagents.rootOf(agent)`。
  3. post-execute 读取未隔离，宿主会把 listener 抛错当成工具失败 → 整段 try/catch + `ctx.logger.warn`，原生结果不变。
  4. 首推截断却全量推进水位，最早一条永久漏 → 水位只推进已展示条目。
  5. `agent/turn-stopping` 在 abort/error 的 turn 不触发，写标志跨 turn 泄漏 → 改 `agent/status === 'idle'`。
  6. `board_read` 的 render 缺 kind/scope/author，模型看不到 → 已补全。
  7. 提示追加到原生 content 会打掉宿主工具卡片 → 改 `additionalContexts`（source kind `blackboard`、form `notice`），原生 content 不动。
- **Carried（留给后续 loop）**：
  - `INVALID_ARGS` 仍是普通 `Error`（文本前缀），无 `info.code`；正解是抛 `HarnessError` 子类（证据：`dsh-tools/lib/types/pipeline.js:622-626`、`dsh-tools/lib/types/schema.js:252-261`）。
  - 手动观感两项待用户统一测试后补签。
  - 契约正文与实现不一致 3 处，按「review 不改正文」记录于此：`previous_summary` 实际为 `previousSummary`（与宿主 camelCase 一致）；「不注入 additionalContexts」被用户当场改判为注入；落盘格式由单行 header 改为块式（round-trip 必需）。

### Environment and harness

- R1 依赖临时 `DSH_HOME`（`~/.dsh` 只读）与 `/run/user/1000/dsh-secrets/env`，目前手工拼命令，建议后续固化成脚本（未落地）。
- vitest 默认缓存写进仓库，并行改文件时可能被门禁扫到；本轮统一用 `--no-cache`（未改配置）。
- 并行改同一文件发生过一次覆盖（`additional-context.ts` 的 `boardContext` 被改成 `boardNotice`，build 报 MISSING_EXPORT）：派工必须逐文件写死写作用域、冲突立即停手——按此恢复，未改仓库规则。

### Input to the next loop

- **Big circle**：stands —— 把手动同步改造成「隔离 + 窄管道」，黑板这一环已经能跑。
- **New starting point**：`packages/blackboard` 可用（18 测试 + R1 通过）。下一 loop 从「隔离侧」继续，候选：A = `jj workspace` 自动隔离与 change-id 审查流；B = `writeScopes` 硬写锁（防 lead 抢写 worker 正在改的文件）；C = `resolve` 删除与条目生命周期。
