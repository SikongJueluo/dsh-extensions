# dsh-jj-workspace「工作区建了但 agent 仍在项目默认工作区」根因诊断

> **复核（2026-12-07，Lead）**：本文由子代理产出，关键结论已独立复核：
> 1. `dsh-sandbox-policy` 的可写根确实取 `session.header.cwd`（`lib/index.js` 的 `sessionWorkspaceRoot`），不跟逻辑 cwd；
> 2. 失败现场 `session-f1563e6e` 用真实日志复算：该会话 `working-directory/change` 之后，工具参数里
>    **工作区路径 23 处 / 项目根路径 63 处**，确实大量以绝对路径操作源工作树；
> 3. 6 个子会话（`a897db5e` 等）`header.cwd` 全为项目根、`working-directory/change` 计数为 0，确认 worker 落在项目根；
> 4. jj 分支确实从不写 `plugin:worktree/created`（全仓仅 `forge-request.ts` 读），而宿主 `forgeWorktree` 投影的
>    `created` 只按该记录更新（`dsh-experimental-client-ui-forge/lib/index.js` 的 `forgeWorktreeProjection`）⇒ rc.5 面板对 jj 永远判「未创建」；
> 5. 用户现场事实：入口是**新会话页勾选「新建工作树」**，观感是 **lead 和 worker 都在项目根干活**。
> 注意 §3.3 的对照：hero 的目录切换本身是生效的（`bash pwd` 在工作区），所以这不是「没切目录」的单点 bug。

调查范围：仓库 `packages/jj-workspace`（下称「插件」）、运行中的 dsh 0.2.2-rc.5
（`/nix/store/za6gf39bfiiirmflav2sd8qiz7q1x5jm-dsh-0.2.2-rc.5/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/`，
下称「宿主」）与 `~/.dsh/sessions/**` 真实日志。未修改任何仓库源码，未接触运行中的 dsh 进程。

> 结论先行（详见 §5）：**两条入口的目录切换本身都是成功的，日志里有 `working-directory/change` 事件且子会话 `pwd` 确在工作区**。
> 用户观察到的「两个 agent 都落在项目根目录」是另外两条机制叠加的结果：
> ① **会话逻辑 cwd 变了，但沙箱可写根没变**（`sandboxPolicy` 只读 `session.header.cwd`），所以对 `<project>/…` 的绝对路径读写全部放行；
> ② **子会话 `cwd` 传绝对值时被宿主原样采纳**（相对 `"."` 才继承父会话的逻辑目录），于是 lead 在 `cwd: "/home/.../BaseUI"` 派活时，6 个 worker 全部在项目根目录里干活。
> 触发这两条的引信是 **jj workspace 基线冻结**：会话跑了 20 小时，期间用户在 main 里又提交了两层，workspace 的 `@` 落后，agent 判断「工作区缺最新源码」后主动回到项目根目录改文件。

---

## 1. 两条入口的完整调用链

### 1.1 入口 A：`create_worktree` 工具

| # | 位置 | 行为 | 这一步的 agent/session 身份 |
|---|---|---|---|
| A1 | `packages/jj-workspace/src/tool.ts:29-79` | 注册 `create_worktree`（`inject: ['tools','worktrees']`，tool.ts:22） | 全局注册，无 session |
| A2 | `src/tool.ts:64-67` | `execute(args, exec)`：要求 `exec.agent`，`origin:'tool'`，调 `ctx.worktrees.create(exec.agent, request, exec.signal)` | **调用方 agent**（工具所属会话的 live Agent） |
| A3 | `src/service.ts:175-197` | `create()`：`await this.ctx.workingDirectory.ensure(agent, signal)`（:181）→ `findVcsRoot(cwd…)`（:182）→ jj 则 `createJj(...)`（:190） | 同上 |
| A4 | `src/service.ts:394-397` | `createJj`：`origin==='tool'` ⇒ `pending = null`（不查 Forge 投影），`seq = undefined` | 同上 |
| A5 | `src/service.ts:404-412` | `createJjWorkspace(host, {cwd, name, from, poolDirectory, signal})` | 同上 |
| A6 | `src/jj.ts:353-424` | `jj root`（:365）→ `projectRootOf`（:367）→ `prepare`（:397）→ `jj workspace add --name <name> -r @ -- <dest>`（:399-403）→ `bookmark create`（:404）→ 读 `@`/`@-` 的 change/commit（:407-409），返回 `path: destination`（:417，`resolve(poolPath, name)`） | 同上 |
| A7 | `src/service.ts:413-421` | 先写池内 JSONL 记录（`appendTaskRecord`，:415/461），再 `enterTask`（:422） | 同上 |
| A8 | `src/service.ts:425-453` | `enterTask`：`path = workingDirectory.get(agent.session)`；`path !== record.path` 时 `await workingDirectory.set(agent, record.path, signal)`（**:434**） | 同上 |

### 1.2 入口 B：新会话 hero「新建工作树」（Forge 请求）

| # | 位置 | 行为 | 身份 |
|---|---|---|---|
| B1 | `src/client/index.tsx` + `src/client/worktree-option.tsx`（覆盖 slot `forge-panel.worktree`，README:42） | 点 checkbox → `WorktreeOption.onCheckedChange` → `ctx.remote.forgePanel.requestWorktree(sessionId, from)`，jj 默认 `from=null`（README:42）；`sessionId` 来自 `worktreeFace(sessionId)`（宿主 `dsh-experimental-client-ui-forge/lib/client.js`） | **浏览器侧，session = 当前 hero 绑定的会话** |
| B2 | 宿主 `dsh-experimental-client-ui-forge/lib/index.js:4057-4068` `ForgePanelController.requestWorktree` | `editableWorktree(session)`（需未开始 turn）→ 追加 `plugin:client-ui-forge/worktree {action:'request', from}`（:4063-4066） | 目标 session |
| B3 | 宿主 `…/index.js:3535-3538` | `ctx.on('agent/inbox/inserted', ({agent}) => this.holdTurn(agent))`：**首条消息入队时**（delivery 还没唤醒 agent）触发 | **即将执行该消息的 Agent** |
| B4 | 宿主 `…/index.js:4163-4168` `holdTurn` | `state.request!==null && created===null && !locked` ⇒ `creations.holdCreation(agent)` | 同上 |
| B5 | 宿主 `…/index.js:1757-1766` `holdCreation` → `runCreation`（:1956-1980）→ `create(agent, from, signal, held=true)`（:1965）→ `createCheckout`（:1873-1910） | 在 `agent.runMaintenance()` 里执行，holding 住首条消息的唤醒 | 同上 |
| B6 | 宿主 `…/index.js:1889-1901` | `worktrees.create(agent, {name, from}, signal, onPhase)` —— **传的就是 B3 那个 agent** | 同上 |
| B7 | 之后的 A3→A8 | 插件 `create()`（`origin` 非 `tool` ⇒ 读 `forgeRequests.stateOf(agent.session).request`，service.ts:394-397 拿 `seq`）→ 若池内已有同 `seq` 记录则 `findForgeTask`+`enterTask` 直接复用（service.ts:400-403） | 同上 |
| B7' | 兜底：宿主 `…/index.js:2021-2035` `preStep` | 首条消息没被 hold 住时（step===1、request 开、未 stepped）在 `next()` 之前 `this.create(agent, …)` | 同上 |

**hero 路径上的身份一致性**：B2 写记录用的 session、B3/B6 创建用的 agent、A8 切目录用的 agent 是同一个。日志佐证
`session-f1563e6e`：会话 2026-12-04 建（只有 preset/sandbox 事件，seq0-2），2026-12-06 07:39 **blank 复用**
（`session/end-seed` seq3、`agent-preset/selected` seq4/8、`model/selection` seq5/9），07:41 hero request（seq6/7），
08:09:38 建工作区（记录 `createdAt=08:09:38.963Z`），08:09:39.130 `working-directory/change`（seq14），
08:09:39.132 `turn/start`(seq16)，08:09:39.959 首条 user/message 已写
`Current working directory: ".../.agents/workspaces/dsh-f1563e6e-8a58"`（seq24）。**blank session 复用没有丢 session 身份。**

---

## 2. 各失败假设的核实

### a) Forge 请求的 session ≠ 随后干活的 session —— **不成立**

- 投影按 session 重放：`dsh-working-directory/lib/index.js:52-62`（`init: header.cwd`、`apply: working-directory/change`）。
- Forge 请求记录写在目标 session 自己的日志里（B2），创建用的 agent 就是 `agent/inbox/inserted` 的 agent（B3），
  插件读 `forgeRequests.stateOf(agent.session)`（service.ts:394-395）、写记录用 `agent.session.id`（service.ts:413）。
- blank 复用：`dsh-api-session-controller/lib/index.js:300-350`（`createSession({sessionId})` → `claim` → 校验
  `header.cwd` 一致，否则 `ApiSessionCwdConflict`，:327/:348）——复用的是**同一个 session id**。
- 三个真实 hero 会话（`c326f002`、`f1563e6e`、`bfcc03d0`）里 request 事件、`working-directory/change`、
  后续 tool/call 全在同一个 `.jsonl`。**故 a 不成立**；即便请求落在别的 session，插件也只会看不到 request（不会误建+不切目录）。

### b) `working-directory/access` waterfall 被监听者拒绝/改写 —— **不是本 bug 的成因**

- 全宿主仅两处监听：`dsh-experimental-worktree/lib/index.js:36-45` 与 `lib/types/archive.js:31-40`，
  逻辑都是「`target` 落在**正在被删除的 checkout**（`this.removing`）之下时才 `exclusiveCheckout` 串行化」，否则直接 `next()`。
- 插件在 `ctx.isolate('worktrees')`（service.ts:158）里构造 stock `WorktreeService`；`isolate()` 只隔离**服务**
  （`cordis/lib/index.js:1795-1800`），事件仍走同一总线 ⇒ 这个 listener 全局生效，但 `removing` 只在归档 Git checkout 时非空。
- `dsh-working-directory/lib/index.js:142-153`：`set` 走 waterfall，listener 抛异常会让 `set` 失败并**冒泡**；
  插件把它包成 `jj workspace … could not be changed`（service.ts:434-440）。全库 1583 个 session 日志里**没有出现**
  该运行期错误文本（只有开发会话里回显源码的匹配）。**故 b 不是成因**（但它是「目录建好却没切」唯一可能的抛错源之一，见 §5-M1）。

### c) `enterTask` 的 `path !== record.path` 比较 —— **不会「永远相等」，最坏是「永远不等」**

- `workingDirectory.get()` 返回投影状态（`dsh-working-directory/lib/index.js:98-100`，init = `header.cwd`，之后由 `commit` 写入的
  `fs.processPath(target)`，:157-166/:172）。`record.path = resolve(poolPath, name)`（jj.ts:417），`projectRoot` 来自
  `jj root` / `workspace list -T root` 的输出（jj.ts:365/:158-182），本身已规范化。
- 若项目路径含符号链接，两者可能不等 ⇒ 只是**多调一次 `set`**（幂等，`commit` 在 `previous === directory` 时直接返回，
  :170-171），不会漏切。反之要「错判相等」需要当前目录与目标字符串完全相同——那只可能发生在已经进入该 workspace 之后（重入），
  此时跳过 `set` 是正确的。**故 c 不成立**。

### d) worker 的 `cwd` 是否被采纳 —— **被采纳，但绝对值原样透传，绕过父会话隔离**

- crew：`packages/crew/src/index.ts:433`（spec 字段）、`:454-460`（`startRequest` 里 `{cwd: spec.cwd}`）；工具入参见 `:642/:680`（`subagent`）与 `:722/:752`（`create_agent`）。
- 宿主 `dsh-subagent/lib/index.js:1631-1636`：
  `request.cwd !== undefined && isAbsolute(request.cwd) ? request.cwd : resolve(await workingDirectory.ensure(request.parent), request.cwd ?? ".")`。
- 落地时机：子会话发布前 `await workingDirectory.set(child, create.cwd, signal)`（`dsh-subagent/lib/index.js:1951`，在 `setup()` 内）。
- 子会话 `header.cwd` 继承父会话（`dsh-subagent/lib/index.js:296`：`...parentHeader.cwd`），**逻辑 cwd 写给投影**，
  两者在子会话里就不一致；`sandboxPolicy` 用的是 `header.cwd`（见 e）。
- 真实对照（BaseUI 同一 lead 的两个会话）：
  - `session-be8cff03`（2026-12-01，**成功**）：`cwd:"."` ⇒ 子会话 `07a1d7c9` 有 `working-directory/change`（seq3）到
    `.agents/workspaces/dsh-be8cff03-93c3`，隔离生效。
  - `session-f1563e6e`（2026-12-06/07）：`subagent` 的 `cwd` 全是绝对值 `/home/sikongjueluo/Projects/BaseUI`（seq1457/1458/1459/1631/1632/1733 共 6 次，全部绝对值）
    ⇒ 子会话 `a897db5e / e47af5dc / e457c19a / 71333705 / bc2bf38e / 216c0154` **`header.cwd`=项目根且 0 个
    `working-directory/change`**，随后用绝对路径编辑项目里的
    `core/src/main/java/.../UISession.java`、`SyncedSessionStore.java` 等。
  - `session-bfcc03d0`（buqi，2026-11-15，成功）：子会话 `40ec41de / 49bddf51 / 740faebe / 9eb4bec6 / d3d26652` 均有
    `working-directory/change`(seq3) 到 workspace。
  **故 d 的答案是：cwd 会被采纳；相对路径继承父会话逻辑目录，绝对路径直接生效——这正是「两 agent 混在一起」的直接机制。**

### e) 快照/持久化写错会话 —— **事件没写错会话；但 `header.cwd` 永久保留项目根，是第二个机制**

- `working-directory/change` 只由 `commit()` 追加到 `agent.session`（`dsh-working-directory/lib/index.js:167-172`），
  日志里事件与后续 tool/call 总在同一 session，未见串会话。
- **但**：`header.cwd` 从不更新。`dsh-sandbox-policy/lib/index.js:185-190` 取
  `const cwd = session?.header.cwd` 作为 `workspace-write` 的边界 ⇒ 进入 `.agents/workspaces/x` 后，**可写根仍是整个项目根**。
  现场证据：`session-f1563e6e` 的首次 runtime-reminder（seq24）同时写着
  `Current working directory: "/…/.agents/workspaces/dsh-f1563e6e-8a58"` 与
  `may modify files under the session workspace: "/home/sikongjueluo/Projects/BaseUI"`；worker 子会话
  `40ec41de` 同样（cwd=workspace，可写根=项目）。
  另一处同源读取：`dsh-api-workspace-files/lib/index.js:535`（`header.cwd ?? sandboxPolicy.workspaceRoot`）。
  **故 e 的「事件写错会话」不成立；但「header.cwd 与逻辑 cwd 分叉」是本 bug 的结构性放大因素。**

### f) 额外发现（本次新查）：jj 分支**不再写 `plugin:worktree/created` 记录**（rc.5 回归）

- stock Git 路径在进入 checkout 后追加该记录：`dsh-experimental-worktree/lib/index.js:893-898`。
- 插件 jj 分支只写池内 JSONL（service.ts:413-421），**从不** `appendPluginRecord(CREATED_RECORD)`；
  全仓 `grep CREATED_RECORD` 仅出现在 `src/forge-request.ts:1/38`（读，不写）。
- 日志验证：`c326f002`、`f1563e6e` 只有 `action:"request"` 的 Forge 记录（各 2 条），**0 条 `plugin:worktree/created` / `action:"created"`**；
  而 rc.1 时代的 `bfcc03d0` 有 seq10 `action:"created"`。
- 后果：rc.5 的 `forgeWorktreeProjection.created` 永远为 null ⇒ `wire.view` 返回 null（`…/client-ui-forge/lib/index.js:1520-1553`），
  `holdRestoration` / `restoreWorktree` / `continueInProject` 对 jj 工作区全部失效；面板/hero 永远显示「请求中」而不是「已创建」。
  这条**不直接导致不切目录**，但它让「创建成功但没切目录」这类失败**在会话日志里完全不可见**（见 §5-M1）。

---

## 3. 真实日志证据

### 3.1 hero 成功并切目录（对照组）

`/home/sikongjueluo/.dsh/sessions/--home-sikongjueluo-Projects-BaseUI--/session-bfcc03d0-…` 的兄弟 buqi 会话
`/home/sikongjueluo/.dsh/sessions/--home-sikongjueluo-Projects-buqi--/session-bfcc03d0-339a-41ba-b459-c96d47001802/session.v4.jsonl.zstd`：

```
FORGE seq3 request(null) / seq4 cancel / seq5 request(null)
WD    seq8 → /home/sikongjueluo/Projects/buqi/.agents/workspaces/dsh-bfcc03d0-86be
FORGE seq10 created {...}
CALL  seq40 bash pwd  →  RES seq43: /home/sikongjueluo/Projects/buqi/.agents/workspaces/dsh-bfcc03d0-86be
```
子会话 `40ec41de / 49bddf51 / 740faebe / 9eb4bec6 / d3d26652`（无 cwd 参数）都在 seq3 切到同一 workspace。

`/home/sikongjueluo/.dsh/sessions/--home-sikongjueluo-Projects-BaseUI--/session-c326f002-77af-477d-802f-564b69f0881b/session.v4.jsonl.zstd`：

```
FORGE seq4 request(null) / seq5 request("main")
WD    seq7 → /home/sikongjueluo/Projects/BaseUI/.agents/workspaces/dsh-c326f002-14c1
（后续 read/write 均落在 workspace 内，如 seq1315 的 ci.yml 更新结果）
```
记录文件 `/home/sikongjueluo/Projects/BaseUI/.agents/workspaces/.dsh-jj-workspace-records.jsonl`
`{"sessionId":"session-c326f002-…","origin":"ui","forgeRequestSeq":5,…}`。

### 3.2 失败现场：目录建好、会话逻辑 cwd 也在 workspace，但**实际编辑落在项目根**

`/home/sikongjueluo/.dsh/sessions/--home-sikongjueluo-Projects-BaseUI--/session-f1563e6e-d63a-4e5a-b675-ca9eced33290/session.v4.jsonl.zstd`

```
seq3   2026-12-06T07:39:02Z session/end-seed      （blank session 被复用）
seq6/7 07:41:08/10Z      plugin:client-ui-forge/worktree request null / request "refactor/reactive"
seq9   07:41:50Z         model/selection deepseek-flash
seq14  08:09:39.130Z     working-directory/change → …/.agents/workspaces/dsh-f1563e6e-8a58
seq16  08:09:39.132Z     turn/start turn=1
seq24  08:09:39.959Z     system-reminder：cwd=workspace，可写根=/home/sikongjueluo/Projects/BaseUI
```
记录：`{"sessionId":"session-f1563e6e-…","origin":"ui","forgeRequestSeq":7,
"path":"…/.agents/workspaces/dsh-f1563e6e-8a58","baseChange":"rkopmkmqpxwl…"}`。

**但**（统计该会话 `working-directory/change` 之后的全部 tool/call，只算以 `/home/sikongjueluo/Projects/BaseUI/` 开头、
且不在 workspace 下的 `file_path`/`path`）：

| 工具 | 次数 |
|---|---|
| read | 26 |
| grep | 16 |
| glob | 4 |
| **write** | **4** |
| **edit** | **13** |

首批写盘：`seq1319 write …/BaseUI/docs/plan/20261207-state-value-ownership/1-state-value-snapshot.md`、
`seq1450 write …/BaseUI/core/src/main/java/net/burgerfarm/baseuilib/common/util/StateValues.java`、
`seq1577 edit …/BaseUI/core/src/main/java/…/StateKey.java`。
同一会话 `seq1948` 的 `spine_close` 自述交付物「两个 jj change，**都在主仓库 `/home/sikongjueluo/Projects/BaseUI`**」
（`pukronnm` 契约层 + `swzkvvpk` 实现层）——workspace `uzvzvokm` 始终是空 change。

6 次 `subagent` 全部带 `cwd:"/home/sikongjueluo/Projects/BaseUI"`（seq1457/1458/1459/1631/1632/1733），
子会话 `a897db5e / e47af5dc / e457c19a / 71333705 / bc2bf38e / 216c0154` 全部 `header.cwd=/home/sikongjueluo/Projects/BaseUI`、
**0 个 `working-directory/change`**，并直接编辑项目里的 `core/src/main/java/.../UISession.java`、
`SyncedSessionStore.java`、`core/src/test/...` 等。→ **lead 与 6 个 worker 的实际编辑面完全重叠在项目根**。

**drift 的起因（同一会话内的 jj 诊断，2026-12-07T04:01Z，seq1408-1417）**：
```
=== main @ === pukronnmpskt (cf12d6f7) (no description set)
=== ws @ === uzvzvokmvxpq (empty)  === ws @- === rkopmkmqpxwl docs(reactive): record loop 6 review
```
agent 自己的结论（seq1417 reasoning）：workspace 缺 `api/ui/UI.java`、`ViewLifecycleHooks.java` 等最新内容，
「build (`./gradlew verify-core-and-apt`) 需要整模块编译」⇒ 决定「基于 main workspace 的 `@` 开工」。
workspace 建于 12-06 08:09（基线 `rkopmkmq`），到 12-07 04:01 用户在 main 里又落了 `yykzylnn`(feat: visual primitives)
与 `pukronnm`(docs 契约) 两层 ⇒ **20 小时的长会话里基线必然过期**，而插件按 README:11 不做自动 rebase/更新。

### 3.3 次要：workspace 内 cwd 是有效的（排除「目录没生效」的误判）

`session-f1563e6e` seq41 grep 的 `path`、seq51-56 read 的 `file_path` 都在 workspace 下；
`session-c326f002` seq1292 的 bash 输出 `--- pwd --- /home/sikongjueluo/Projects/BaseUI/.agents/workspaces/dsh-c326f002-14c1`。
即：**逻辑 cwd 切换确实生效，`bash`/`read`/`glob` 都按它解析相对路径。**

---

## 4. 其它被排除的线索

- `~/.dsh/sessions` 共扫 1583 个会话目录（31 个含 worktree/workspace 痕迹）。**没有**任何会话出现插件运行期错误文本
  （`were created at … but the session directory could not be changed` / `Error: Recorded jj workspace`）。
  注意：hero 路径的失败**不会**写进 session 日志（只有面板 toast，见 §2f/§5-M1），所以「日志里没有报错」不足以证明没失败过。
- `packages/dsh-extensions/.agents/workspaces/` 只有 `.gitignore`、无 records、无目标目录 ⇒ 12-05 有一次创建在
  `prepare` 之后、`jj workspace add` 之前/之中终止（或被测后清理），本轮不作为证据。
- 宿主加载状态（`cordis_inspect_query(host/Config)`）：`jj-worktree` = `schema`（生效），stock `worktree` /
  `tool-worktree` = `inactive`（被插件正确禁用），`forge-panel` = `schema` ⇒ 插件在跑，不是「没加载」。

---

## 5. hero 请求在什么条件下会「建出目录但不切 cwd」

正常路径不会：`createJj` 一定在 `jj workspace add` + 记录之后调 `enterTask`（service.ts:399-422），
`enterTask` 一定 `set`（service.ts:431-434，首次进入必然不等）。会留下的缺口有三条：

- **M1（唯一现实机制）`enterTask` 抛错，但目录/记录已存在。** 抛点：
  (i) `signal.throwIfAborted()`（service.ts:430）——面板 stop / agent 取消 / turn 被打断，而 `jj workspace add` 已成功；
  (ii) `workingDirectory.set` 本身失败（:434）：路径不是目录（`WORKING_DIRECTORY_NOT_FOUND`，`dsh-working-directory/lib/index.js:157-166`）、
  `agent.ctx.fiber.assertActive()` 失败（:169）、或 access listener 拒绝（:143，见 §2b）。
  此时 `createJj` 抛错、Forge 只把它记成面板的 `failures`（`…/client-ui-forge/lib/index.js:1889-1901` → `CreationFailure`），
  **会话日志里不留任何痕迹**；用户若取消等待/直接继续对话，`turn/start` 已把 `locked=true`、`stepped=true`，
  `holdTurn`（:4163-4168）与 `preStep`（:2021-2025）都不会再重试 ⇒ **目录留在盘上，会话一直在项目根干活**。
  唯一的自愈路径是面板「重试」（`retryWorktree` → `runCreation` → `createJj` → `findForgeTask` 命中同 seq 记录 → `enterTask`，service.ts:400-403）。
- **M2 `jj workspace add` 成功但 `bookmark create` 失败**（jj.ts:399-410）：workspace 已建、无记录、无 `enterTask`，
  报「Could not finish jj workspace …（不回滚）」——目录同样留下。
- **M3 不是机制**：A/B 两个 session 各建各的（§2a）；`get()/set()` 比较错（§2c）；worker 拿不到 cwd（§2d，实际是绝对值透传）。

---

## 6. 根因判定

| 层 | 判定 | 证据 |
|---|---|---|
| 插件「建目录 + 切 cwd」主路径 | **正确**（三个 hero 会话都有 `working-directory/change`，子会话 `pwd` 在工作区） | §3.1/§3.3 |
| 插件的 `plugin:worktree/created` 回写 | **缺失（rc.5 契约回归）**：jj 分支不 `appendPluginRecord(CREATED_RECORD)`，宿主 `forgeWorktree.created` 永远 null | §2f |
| 宿主沙箱边界 | **结构性缺口**：`workspace-write` 的可写根取 `session.header.cwd`（项目根），不跟逻辑 cwd；因此进入 workspace 后仍可写整个项目 = 隔离只是「默认目录」而非「权限边界」 | `dsh-sandbox-policy/lib/index.js:185-190`；§2e 现场 reminder |
| 宿主 subagent cwd | **绝对值原样透传**，不校验是否在父会话隔离范围内 ⇒ lead 传项目根即把 worker 放进项目根 | `dsh-subagent/lib/index.js:1631-1636`、:1951、:296 |
| jj 语义 | **基线冻结**（README:11 明示不自动 rebase），长会话 + 用户在 main 继续提交 ⇒ workspace 落后，agent 主动弃用 | §3.2 的 seq1408-1417 |
| 用户/agent 用法 | lead 用绝对路径读写 + 绝对 `cwd` 派活；相对 `cwd:"."` 的会话（be8cff03）隔离正常 | §2d 对照 |

**综合结论**：这不是「插件没切目录」的单点 bug。用户看到的「两个 agent 混在项目默认工作区」= **隔离仅作用于默认 cwd、不作用于可写范围**，
再加上 **worker 用绝对 `cwd` 被原样采纳** 与 **jj 基线冻结导致 lead 主动回项目根**。插件主流程可用；
需要修的是「让隔离成为硬边界 + 让 jj 创建在 rc.5 里被宿主看见 + 让基线漂移显式化」。

---

## 7. 最小复现

1. jj 仓库（如 BaseUI），记下 `jj log -r @`；打开新会话页（blank），勾「新建工作树」，发第一条消息。
   → 磁盘出现 `<project>/.agents/workspaces/dsh-<id>`，会话日志出现 `working-directory/change`，`bash pwd` = 该目录。（正常）
2. 保持该会话不结束，回到主工作区 `jj new` / 继续提交一层（模拟长会话里用户推进 main）。
3. 回到该会话让它「继续实现」→ agent 跑 `jj log` 发现 workspace `@` 落后，随后用**绝对路径**
   `<project>/core/...` 读写（沙箱允许，§2e），workspace 保持空 change。
4. `subagent` / `create_agent` 时传 `cwd: "/abs/<project>"`（绝对）→ 子会话 `header.cwd` = 项目根、
   **无** `working-directory/change`，直接编辑项目文件；与 lead 的改动面重叠 = 「两个 agent 混了」。
5. 对照：同样流程但 `cwd: "."`（或省略）→ 子会话继承 workspace，隔离成立。

---

## 8. 修复建议（按层）

**插件（可自行改）**
1. `src/service.ts` `enterTask` 之后补 `appendPluginRecord(agent.session, CREATED_RECORD, created)`（`from` 用 `request.from ?? null`），
   对齐 stock `dsh-experimental-worktree/lib/index.js:898`；否则 rc.5 的 `forgeWorktree.created` 永远 null，
   hero/panel 状态、restore、continueInProject 对 jj 全部失效，且失败不可见。
2. `enterTask` 前把「workspace 已建但 cwd 未切」变成**可恢复**状态：失败时把 `(seq, path)` 留在池内记录里（已留），
   并在下一次 `createJj`/`preStep` 时优先 `findForgeTask` 重试 `enterTask`（现在只在 `request.origin!=='tool'` 且 seq 匹配时才走这条）。
3. 基线漂移显式化：`enterTask` 比较 `record.baseChange` 与当前 `@`，若不等于 `record.baseChange`
   （即 workspace 落后于源 workspace），在进入时注入一条系统提示/工具结果说明「基线已落后 N 层，若要最新源码请显式 rebase 或新建 workspace」，
   避免 agent 静默改用项目根。
4. 建议提供「workspace 内越界写入」的可观测性：至少把「本会话的隔离目录」写进 system prompt context（`ctx.systemPrompt.context`），
   并提示不要用绝对路径编辑源工作树。

**宿主/组合层（按仓库约定出计划文档，交用户落 flake，不在本仓改）**
5. `sandboxPolicy.workspaceRoot` 跟随 `workingDirectory` 投影（而不是 `header.cwd`），或由 `working-directory` 变更时同步注册
   一个「窄可写根」——这是让隔离真正成立的唯一硬手段。
6. `dsh-subagent` 对绝对 `cwd` 增加约束：必须位于父会话当前逻辑目录/sandbox 可写根内，否则拒绝或改为相对解析（或 crew 侧拦截并给出提示语）。
7. `dsh-experimental-worktree` 的 `CREATED_RECORD` 契约：既然 rc.5 的 forge 投影依赖 provider 主动回写，应在 provider 接口层强制
   （如 `create()` 返回后由宿主统一 append），避免第三方 provider 忘记回写（本插件即此坑）。

---

## 9. 未验证 / 不确定

- 未能确定用户「看到目录被建出来」的具体是哪个池/哪个会话（当前磁盘上 BaseUI 有 2 条记录、buqi 1 条，三者日志均显示切目录成功）。
  若用户所指是**另一次** hero 尝试，按 §5-M1 它不会在 session 日志里留痕；需要用户提供大致时间或项目。
- `working-directory/access` 的 listener 在插件 isolated realm 下的事件可见性依据是 `isolate()` 只隔离 service
  （`cordis/lib/index.js:1795-1800`）；未做运行时实验直接证明该 listener 在插件 realm 内也收到事件（结论方向不影响根因）。
- hero 首次创建失败时的面板 toast 具体文案/状态机未逐行核对（`dsh-experimental-client-ui-forge/lib/client.js` 的 `worktreeFace`/`settled`）。
- 未在真实 dsh 实例上跑 `pnpm -C packages/jj-workspace test`（按任务约束不干扰运行中的实例）；作者的测试假设见
  `packages/jj-workspace/test/`（`forge-startup.smoke.mjs` 覆盖 forge 首步复用、`worker-snapshot.test.ts` 覆盖 worker 快照），
  与本报告的结论不冲突。
