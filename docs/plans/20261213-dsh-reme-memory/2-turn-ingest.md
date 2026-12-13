# Loop contract: turn 会话投递（DSH 侧）

## Final goal

记忆自动增长，而「记什么、怎么切、怎么提炼」全部归 ReMe：DSH 只做两件薄事——turn 结束把真实对话交出去，step 之前把召回注入回来；记忆本体是 `~/.reme` 里可读可改的 Markdown，可查可删、按 workspace 分区、换机器只改 endpoint。

## Starting point

- loop 1 已完成并上线：`reme` 由 nix 包 + systemd 用户单元常驻 `127.0.0.1:2333`、工作区 `%h/.reme`；读侧插件（`packages/reme`）在 `agent/pre-step` 召回并注入 `source.kind = "reme-memory"` 的消息；自动化验收与独立评审见 [loop 1 合同](./1-reme-service-and-recall-injection.md)。
- ReMe 侧的写回载体（Python 插件）尚未设计：用户会单独给出 formem 插件的设计。ReMe 的插件 API（`reme.plugins` entry point + `plugin.yaml` 声明 `backends`）只存在于 ≥ 0.4.2.3，当前安装的是 0.4.1.1，**本轮不升级、不实现 ReMe 侧**。
- 因此本轮投递的 endpoint 在真实服务上目前会 404；这不是失败，是本轮的预期状态，验收用本地 HTTP stub 代替。
- 可读取的会话表面：`agent/turn-stopping` 给出 `{agent, turn, signal}`（serial，turn 关闭前 await）；`agent.session.snapshotEvents()` 里 `turn/start` / `turn/end` 划分边界，`user/message` 事件不带 turn 号需按顺序归属，`assistant/message` 自带 `turn`/`step` 与 content blocks；`ctx.subagents.rootOf(agent)` 可判定 root。

## Minimum closed loop

- Endpoint：跑一轮 headless 会话，插件在 turn 结束时向配置的 ingest 地址 POST 一份 v1 payload（该 turn 的真实 user 文本 + assistant 的 text 块）；stub 收到且只收到一次，正文含用户原文与助手回答、不含 `[ReMe]` 注入块。 ingest 指向死端口或返回 404 时会话照常结束、无用户可见影响。
- Boundary（本轮不做）：
  - ReMe 侧 job / 存储策略 / 分片粒度 / frontmatter 写法（等用户给出 formem 插件设计）；
  - ReMe 升级到 0.4.2.3、nix 单元改动（本轮不改服务）；
  - 投递重试队列、磁盘缓冲、离线补投（失败即丢，只留 debug）；
  - 非 root agent 的 turn、工具调用参数、reasoning 块；
  - 多 workspace 分区、面板、删除/编辑 UI。

## Principle and decisions

- **投递是一个前向契约**：`POST {endpoint}{ingest.path}`（默认 `http://127.0.0.1:2333/ingest_turn`，`content-type: application/json`），body 固定为
  ```json
  { "v": 1, "session_id": "…", "turn": 12, "cwd": "/abs/path",
    "messages": [{ "role": "user", "text": "…" }, { "role": "assistant", "text": "…" }] }
  ```
  只追加字段不改既有语义才算兼容升级；`v` 不匹配时接收方自行拒绝。响应体不解析，只看 HTTP 2xx；失败日志只记 `HTTP <状态码>`，绝不回显服务端错误正文（它可能带着对话原文）。
- **取哪些消息**：订阅 `session/event`（post-commit append feed，非 deprecated 读取路径，**不用** `snapshotEvents`），用一个 per-session 的 `TurnBuffer` 按 `turn/start` 开新轮、在轮内收集消息；只保留 `source.kind === 'user'` 的 user 文本（注入的 `reme-memory`、其他插件通知一律丢弃）与 assistant 的 `text` 块（reasoning / tool-call 不发）。`agent/turn-stopping` 时 `take(turn)` 取走该轮并清空；没有任何真实 user 文本就跳过（工具轮、纯通知轮不投递）。
- **只在 root agent 上投递**（`rootOnly: true` 默认）：subagent 的 turn 不重复记；判定用 `ctx.subagents.rootOf(agent).id === agent.id`，`subagents` 缺失时降级为「照发」，不让记忆链路因服务缺失而中断对话。
- **不阻塞 turn**：监听器发起投递后立即返回；请求用 `AbortSignal.timeout(ingest.timeoutMs)`（默认 1000 ms）兜底，失败/非 2xx/超时只写一行 debug，不向用户报错、不重试。
- **截断是传输保护，不是记忆策略**：单段 `maxItemChars`（默认 8000）、整包 `maxTotalChars`（默认 32000），超限时按段截断并保留省略号；「记什么」由下游 Python 插件决定。
- **默认开、可关**：`ingest.enabled = true`、`ingest.path = "/ingest_turn"`；关掉后完全不注册监听。endpoint 复用读侧的同一个值，所以「换机器只改 endpoint」继续成立。`ingest` 段同时声明在 `Config` schema 里（有 `timeoutMs` 50–30000 等范围校验）并在插件内部按字段归一（`resolveIngest`）：schemastery 不会给「已出现的嵌套对象」补默认值，行配置只写 `path` 时其余字段必须自己兜底。
- **与读侧同源不同路**：投递和召回共用 `ReMeClient` 的传输约定（POST JSON、超时、错误脱敏），但投递不读响应体、不参与注入预算。

## Acceptance

- Automated:
  - Command: `pnpm -C packages/reme run build && pnpm -C packages/reme run test`；`pnpm typecheck`；`npx oxlint`；`pnpm check:quality`；`pnpm accept:reme`（读侧回归）；`node scripts/reme-ingest-accept.mjs`（本轮新增，stub e2e）。
  - Cases:
    - 缓冲：向 `TurnBuffer` 顺序喂 `turn/start` → `user/message`（真实）→ `user/message`（`reme-memory` 注入）→ `assistant/message`（text + reasoning + tool-call）→ `turn/end`，`take(turn)` 只返回真实 user 文本与 assistant 的 text 块。
    - 归属：两个相邻 turn 的事件先后喂进同一个 buffer，`take(1)` 不会带出 turn 2 的内容；`turn/start` 会重置缓冲；`take` 之后同一 turn 再取为空。
    - 跳过：只有注入消息的 turn、只有 tool 结果的 turn、空 turn 都不投递（stub 计数为 0）。
    - 截断：单段超过 `maxItemChars` 时按码点截断并以省略号结尾；整包超过 `maxTotalChars` 时后续消息被丢弃。
    - rootOnly：subagent 的 turn 不投递；`subagents` 服务缺失时仍投递（降级）。
    - 传输：断言 POST 到 `{endpoint}{path}`、`content-type: application/json`、body 是上述 JSON；404 / 500 / 死端口均返回失败结果且不抛出；500 响应体里的文本不得出现在错误结果里（只保留 `HTTP 500`）。
    - schema：`Config` 接受合法的 `ingest` 段、拒绝越界值（如 `timeoutMs: -1`）。
    - e2e stub：本地 HTTP stub 收请求 → `dsh headless --patch <stub patch>` 跑一轮带真实问题的会话 → stub 恰好收到一次，`messages` 里的 user 文本与 prompt **逐字相同**、含 assistant 回答，全部文本不含 `[ReMe]` 注入块。
    - 降级：同一个 patch 把 ingest 指到 `http://127.0.0.1:1`，headless 退出码 0，输出无 ingest 错误字样。
    - 回归：读侧 `reme-accept`（含 web 装载）保持全绿。
- Default behaviour: 安装后默认开启，`ingest.path = /ingest_turn`；ReMe 侧 job 未就位时每轮产生一次 404，只落 debug 日志、对用户与会话行为零影响；关掉（`ingest.enabled = false`）后不注册监听、不发任何请求。本轮的生效范围是 headless 与下一次 dsh-web 重启后的新会话——线上 web 进程要重启才会载入新插件代码。
- Manual: 无。

## Key path

1. 插件层实现与自检：`packages/reme/src/ingest.ts`（fold + payload + 发送）、`src/index.ts` 注册 `agent/turn-stopping`、`Config` 增 `ingest` 段；`scripts/reme-ingest-accept.mjs` 串 stub e2e 与降级；跑绿单元测试、typecheck、oxlint、check-quality、读侧回归。
2. Independent review：实现与自动化验收通过后，起一个未参与实现的独立子代理对照本契约评审；阻塞问题修到过为止，最多 3 轮；评审前记录被判的 change id（dsh-extensions）并冻结该层，不在飞行中重写。3 轮不收敛就停下报告。
3. Hand off to the loop review：独立评审通过后提示进入 `loop-iterate`。

## Review

### Reviewed revision
- R1：`kpxsolywwxpl`（初版 `5f140011`）→ rework（2 条阻塞：失败日志可能回显服务端错误正文；`Config` schema 漏了 `ingest` 段）
- 返工 squash 进同一层 → `91783af2`
- R2：`kpxsolywwxpl` + `tnvtlqmlvono` → **pass**
- 层在评审轮次之间被重写（返工 squash 进同层），不存在「评审飞行中重写」
- 评审通过后又补了两条覆盖缺口（未再评审）：`ingest.enabled=false` 的 e2e、stub 断言 POST 方法

### Against expectations
- Met：
  - 投递契约：stub 恰好收到一次 `POST /ingest_turn`，`content-type: application/json`，`v=1`、`session_id`、`turn`、`messages` 齐全；user 文本与 prompt 逐字相同，assistant 文本非空。
  - 消息过滤：注入的 `reme-memory` 消息与 assistant 的 reasoning / tool-call 都不出现在 payload 里（单测 + e2e）。
  - 轮次归属：`TurnBuffer` 按 `turn/start` 开轮、`take(turn)` 取走；相邻轮不串味，`take` 后不重复（单测）。
  - root-only：`isRootAgent` 三态单测；e2e 走真实 root。
  - 静默降级：死端口 headless 退出码 0、无 ingest 错误外泄；失败结果只含 `HTTP <status>`，不解响应体。
  - 关闭开关：`ingest.enabled=false` 的 headless 不产生任何投递（e2e）。
  - 传输保护：单段 8000 / 整包 32000 码点截断（单测含 emoji 边界）。
  - 配置：`Config` 有 `ingest` 嵌套 schema + 范围校验；`resolveIngest` 逐字段兜底（schemastery 不给已出现的嵌套对象补默认值）。
  - 回归：读侧 `reme-accept --skip-llm` 全绿；13 步 check-quality 全绿；读侧服务 `GET /health_check` 正常。
- Not met：无功能项未达成。线上 web 进程尚未重启，因此投递还没在 GUI 会话里生效（headless 已生效）。
- Carried：
  - `systemctl --user restart dsh-web` 后投递才在真实 GUI 会话生效；
  - 真实服务 `/ingest_turn` 仍是 404（等 ReMe 侧 formem 插件）；
  - 评审 non-blocking 的两条覆盖缺口已在评审后补齐（见上）。

### Environment and harness
- 新事实：DSH 0.2.2-rc.5 把 `session.snapshotEvents()` 标记为 deprecated（新代码禁止调用），合规路径是 `session/event` post-commit feed；本轮改为 per-session `TurnBuffer` 累积。已记知识板。
- 新事实：schemastery 不会给「已出现的嵌套对象」补字段默认值，嵌套配置必须逐字段兜底。已记知识板。
- `fallow` 对 scripts 目录里「导出但无人使用」的符号敏感：共用 harness 的内部常量不应 `export`。
- 真实服务还没有 ingest job，验收用本地 HTTP stub 代替；这是合同里写明的预期状态。

### Input to the next loop
- Big circle：不变 —— 记忆是 `~/.reme` 里可读可改的 Markdown，可查可删、按 workspace 分区、换机器只改 endpoint，写回与整理由 ReMe 自己的 job 完成。
- New starting point：DSH 侧投递契约已实现、评审通过（`kpxsolywwxpl`）；下一轮 = 升级 ReMe 到 0.4.2.3 + 写 formem Python 插件（用户设计）+ 真实 ingest job + 端到端验收（第一轮对话后 `~/.reme/daily/<今天>/` 出现文件，新会话召回原话，零 LLM key）；需要一次 `nh os switch`。
