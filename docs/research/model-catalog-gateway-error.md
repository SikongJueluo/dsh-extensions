# 诊断：`typert gateway: session/modelCatalog: active Service "sessionController" is unavailable`

> **复核（2026-12-07，Lead）**：本文由子代理产出，关键结论已独立复核：
> 1. `cordis` 的 `get(name, strict=true)` 确实在提供者 fiber 非 active 时返回 `undefined`（`cordis/lib/index.js` 的 `_getImpl`）；
> 2. 运行中的 profile 里 `include:ui-model-selection` 状态为 `inactive`、`include:session-controller` 为 `schema`（Cordis Inspect Config）；
> 3. `preset-kit` 确有 `ui-model-selection` 禁用行与 `inlineModelSections: true`（`packages/preset-kit/cordis.patch.yml`、`src/client/model-menu.tsx:497`），
>    `model-select.tsx` 在座挂载时即 `useEffect(load)`，失败 toast 标题是「目录加载失败」（`locales.ts:18`），正文即本条宿主原错；
> 4. 用户现场事实：**点开模型选择器时才出现**，不是首页初始化。
> **仍未证实的部分**：「失败那一刻 session-controller 的 fiber state」属于推断；需要一个 30 秒的现场判别（§6.3：连续点开两次，
> 第二次正常 ⇒ 窗口期；每次都失败 ⇒ 该行持续不 active）。
> **后续（2026-12-07 追加）**：窗口的真实来源已查明，见 [session-controller-rebuild-cascade.md](session-controller-rebuild-cascade.md)：
> `sessionController` 注入 13 个服务，任一被重新提供就整条 fiber 卸载重载；且模型目录每 10 分钟被自动刷新，所以这不是「点开才失败」。
> 本文 §4 里「哪个触发源」的悬念以那份报告为准。

诊断日期：2026-12-07 · 目标：dsh 0.2.2-rc.5 + `packages/more-providers` 0.3.0 + `packages/preset-kit`
范围：只做调研，未改仓库源码，未重启运行中的 dsh（127.0.0.1:3080）。

---

## 1. 症状与复现时机（已由用户补充确认）

- 现象：Web GUI 里点开**模型选择器**（或其中的「最近使用」区）时出现红色 toast，正文是
  `gateway/service-unavailable: typert gateway: session/modelCatalog: active Service "sessionController" is unavailable`。
- 不是首页初始化时报，而是**模型目录加载路径**被触发时报（用户确认）。
- 宿主侧没有任何日志/会话记录留下该字符串：仅有的命中都在会话 jsonl 里，且全是用户本人转述这条报错
  （`~/.dsh/sessions/--home-...dsh-extensions--/session-222058f0-.../session.v4.jsonl.zstd` 里 24 处命中均为
  用户消息 + agent 复述；`session-df0e82bd-...` 里另一条 10 月的命中是
  `session/modelCatalog: unary Remote methods cannot be opened through the stream carrier`，不同故障）。
  → 宿主只记录 host 侧事件，客户端 RPC 失败不会进会话日志，这一条**无法从会话日志取证**。

## 2. 这条报错是怎么产生的（宿主侧，唯一可能路径）

| 证据 | 位置 |
| --- | --- |
| 端点 descriptor：`service: 'sessionController'`、`invocation: { kind: 'direct' }`、无参数 | `dsh-api-session-controller/lib/typert.host.js:2201-2217` |
| `prepareInvocation`：`const receiver = receiverContext.get(descriptor.service)`，不是对象即抛该错 | `dsh-api-gateway/lib/index.js:1223-1224` |
| `resolveReceiverContext`：`invocation.kind === 'direct'` → **直接返回 gateway 自己的 `this.ctx`** | `dsh-api-gateway/lib/index.js:1333-1334` |
| `claimsEndpoint`：只用 `ctx.typert.local.get(endpoint)` / `srcClaims` 判断“这端点归我”，**不看 service 是否活着** | `dsh-api-gateway/lib/index.js:907-913` |
| gateway 由 base 层一行构造，`this.ctx` = 该 loader entry 的 ctx，与 session-controller 同在根域 | `dsh-base/cordis.patch.yml:52-53`、`dsh-api-gateway/lib/index.js:760-800` |
| `ctx.get(name, strict=true)` 只返回 `impl.ctx.fiber.state === 2` 的实现；否则返回 `undefined` | `cordis/lib/index.js:1347-1356` |

因此 `ctx.get('sessionController')` 为 undefined 只有两种可能：**该名字在当前 isolate 域里没有 impl**，或
**impl 存在但提供它的 fiber 不是 active（state ≠ 2：加载中 / 卸载中 / 报错）**。

排除过程（逐条都不成立）：

1. **isolate 隔离**：`ctx.get` 用 `ctx[symbols.isolate][name]`，只有显式 `isolate:` 才会分域。生成后的运行时 patch 里
   全部 isolate 只有 4 个名字（`planMode` / `compaction` / `toolResultPruner` / `workflowEngine`），
   没有 `sessionController`（`/run/user/1000/dsh/profile-M6uq5P/dsh-generated.patch.yml` 中出现 15 处 `isolate:`，逐处核对）。
   loader 侧分域实现见 `cordis-plugin-loader/lib/index.js:636-700`。
2. **peer / remote-access 分支**：`assertPeerLive` 失败是 `gateway/peer-disposed`，非 owner 被拒是
   `remote-access/denied`，都走不到 1223 行（`dsh-api-gateway/lib/index.js:1202-1216`、`1523-1525`）。
3. **绑定校验**：`validateBinding` 失败是 `gateway/binding-invalid`，在 1223 行**之后**（`:1225`、`:1729-1741`）。
4. **第二个 gateway / 另一个进程**：全仓只有 dsh-base 挂 `@deepseek-ai/dsh-api-gateway`；mobile 侧
   `dsh-mobile/lib/index.mjs` 只用 `connection.authenticatedUrl` / `connection.requestRejection` 代理到主 webserver，
   不构造自己的 gateway。9 个 `/run/user/1000/dsh/profile-*` 的 bundle 列表里也只有一个 gateway 行。
5. **客户端 namespace 陈旧**：客户端 `RemoteNamespaceService` 每次 `invoke()` 都现取
   `ownerCtx.get('connection')` 再 `connection.rpc.call('/api', endpoint, …)`（`dsh-api-gateway/lib/client.browser.js`
   的 `ClientRemoteService.invoke`），不存在“旧连接对象”。而且宿主侧错误说明请求已到达宿主并被 gateway 处理。
6. **strict 定义被撤回 / SRC 回退**：撤回后 `claimsEndpoint` 为 false，请求根本不会被 gateway 认领；
   SRC 回退描述符同样是 `{kind:'direct'}`（`:1260-1300`），service 名不变。

**结论（机制）**：这是宿主 dispatch 的前置条件缺口 —— typert 的 strict 定义在 **entry 挂载时**就按包名注册
（`dsh-typert-loader/lib/index.js:20-27`、`347-356`：`internal/plugin` → 微任务 flush → 注册），**完全不依赖该行插件
是否激活完成**；而 `ctx.get` 要求提供者 fiber 已 active。于是“定义在册、服务未 active”的窗口内，任何
`session/modelCatalog` 调用都会被 gateway 判成 `gateway/service-unavailable`，而不是可重试的“尚未就绪”。

**最小复现（已跑通，证明上面的解释是唯一路径）**：`.scratch/repro-gateway-service-unavailable.mjs`
（用仓库 node_modules 里的真 cordis + 真 gateway + 真 typert registry + session-controller 的 TYPERT）：

```
claimsEndpoint(owner-visible definition): true
ctx.get("sessionController"): undefined
[1] 未提供 sessionController ->
    {"ok":false,"error":{"code":"gateway/service-unavailable",
     "message":"typert gateway: session/modelCatalog: active Service \"sessionController\" is unavailable"}}
[2] 根 ctx 提供 sessionController ->
    {"ok":false,"error":{"code":"gateway/binding-invalid", …}}   # 越过了 1223 行，证明唯一变量就是这个 get
[3] 提供者是一个「仍在激活中」的插件 fiber（即真实的 session-controller 加载/重载形状）：
    ctx.get("sessionController"): undefined
    -> 同样的 gateway/service-unavailable
    fiber settle 之后 -> 变成 gateway/binding-invalid（守卫通过）
```

运行：`node .scratch/repro-gateway-service-unavailable.mjs`。

## 3. 客户端：谁发的请求、谁把它变成界面报错

当前 profile 里 **原生模型选择器是被禁用的**：

- `packages/preset-kit/cordis.patch.yml:1-3`：`- id: ui-model-selection … disabled: true`；运行时投影也确认
  `include:ui-model-selection` 状态是 `inactive`（`cordis_inspect_query` host/Config/listConfigs）。
- 所以首页/输入框的模型座是 **preset-kit** 的 `ModelSelect`（`packages/preset-kit/src/client/model-select.tsx`）。

调用链（这就是“点开模型选择器”时唯一的 `session/modelCatalog` 发出点）：

1. `ModelSelectSeat` 挂载即 `useEffect(() => { load() }, [load])` —— `model-select.tsx:172-174`。
2. 该 `load` 由 slot inject 提供：`directoryFor(sessionId).load().catch(warn)` —— `preset-kit/src/client/index.tsx:158-165`
   （注意 `catch` 只 warn，**真正显示错误靠 store**）。
3. `ModelDirectory.load()` → `loadCatalog()` → `this.ctx.remote.session.modelCatalog()`
   —— `preset-kit/src/client/model-directory.ts:217-246`、`466-480`（`:472` 是调用行）。
4. 失败时 `updateCatalog({ status:'error', error })`（`model-directory.ts:254-259`）→
   `ModelSelectSeat` 的 `actionError` effect 弹 toast `toast.actionError`（中文「模型操作失败」）
   —— `model-select.tsx:153-161`、`preset-kit/src/client/locales.ts:17`；同时 trigger 上出警告图标（`model-select.tsx:310-312`）。
5. 缓存/去重：`loadCatalog()` 成功后才写 `this.catalog`，同一 `catalogRequest` 期间复用（`model-directory.ts:467-478`）；
   `connection/reset`、`llm/adapters-updated`、`models-updated`、`settings/document-updated`、
   `credentials/*-updated` 会 `invalidateCatalog()` 并重载（`model-directory.ts:429-445`、`~508-520`）。
   所以：**每个页面生命周期内首次开菜单（或每次连接/适配器事件之后）都会真发一次请求**，失败不会被缓存。

more-providers 侧的同类调用（当前 profile 基本调用不到，见下）：

- `packages/more-providers/src/client/recent-services.ts:77` `const response = await remote.modelCatalog()` —— **每次调用都发，无缓存、无 inflight 去重**；`select()` 里还会再发一次（同文件 `:96`）。
- 触发点 1：`RecentMenuSession` 的 `useEffect`（`recent.tsx:124-142`），失败走 `reportFailureRef.current(t('loadFailed', {detail}))`（`:134`）→ 父槽的 `reportFailure`。
- 触发点 2：`RecentModelSection.load()`（`recent-section.ts:22-27`）→ 但只走 `refs()`（`recent-services.ts:93-94`，`fetch('/dsh-more-providers/recent-models')`），**不碰 modelCatalog**。
- 访问控制：`recent-access.ts:54` 用 `remoteAccess.whenAccess('session/modelCatalog', …)`，`:62` 用 `uiSession.whenAccess(sessionId,'session/selectModel', …)`，两者都 true 且 `connection.generation` 有值才产生 lease（`:37-51`）。这只是**客户端**的显示闸门，与宿主侧不可用无关。
- **关键**：preset-kit 的菜单把 owner props 里的 `inlineModelSections: true` 传给 options 槽（`model-menu.tsx:494-499`、`:598`），
  而 more-providers 的入口在这个 prop 为 true 时直接 `return null`（`recent.tsx:88-91`）。
  → **在当前这版构建里，模型菜单内根本不会挂载 more-providers 的「最近使用」入口**，因此那次点击发出的
  `session/modelCatalog` 来自 **preset-kit**，报错 toast 也是 preset-kit 的「模型操作失败」。
  用到的构建产物就是运行中的那一份：`/run/user/1000/dsh/profile-M6uq5P/node_modules/dsh-preset-kit → packages/preset-kit`、
  `…/dsh-more-providers → packages/more-providers`（两个 `lib/client.js` 构建于 2026-12-07 14:19，均含该 guard）。

对照结论（用户以为“原生选择器不出错”，实际不成立）：

| | preset-kit（真正生效的模型座） | more-providers |
| --- | --- | --- |
| 调用 | `ModelDirectory.load()` → `loadCatalog()` | `recent-services.ts:77` 直接 `remote.modelCatalog()` |
| 缓存 | 成功后 `this.catalog` 缓存 + inflight 复用 | 无缓存、无去重，每次调用都发 |
| 何时发 | 座挂载、开菜单、以及 5 类事件后 invalidate | 目录入口挂载 / `select()` |
| 出错表现 | store.error → toast「模型操作失败」+ 警告图标 | `reportFailure` → toast「无法读取最近模型：…」 |
| 当前是否会命中 | 会（禁用原生行后它是唯一入口） | 不会（`inlineModelSections: true` 时入口被抑制） |

`ctx.remote.session` 是否是同一个 namespace/连接：是同一个。客户端 namespace 由 `$mount` 时创建一次的
`RemoteNamespaceService` 提供（`dsh-api-gateway/lib/client.browser.js` 的 `createNamespace`），而每次调用现取
`ownerCtx.get('connection')`；`handoff`（`packages/handoff/src/client/index.tsx:342`）、
`auto-permit`（`packages/auto-permit/src/client/index.tsx:117`、`:325-330`）用的是同一个 `ctx.remote.session`，
所以它们**在同一时间窗口内会报一模一样的错**，只是调用时机不同（命令 / 审批卡），不是它们各自的 bug。

## 4. 根因判定

**不是 more-providers 独有的客户端 bug，也不是本仓可控的部署 bug，而是“宿主瞬时不可用 + 客户端把它变成常驻报错”的合成故障；报错来源在当前 profile 里是 preset-kit。**

- 宿主侧（根因所在）：`gateway.claimsEndpoint` 只看 typert 定义是否在册，不看服务是否 active；
  `prepareInvocation` 在 session-controller 未 active 的窗口（启动激活、行重载、`patchReload: live` 触发的 reload、
  插件启停）里返回 `gateway/service-unavailable`，对客户端而言与“永久缺失”无法区分，也没有 `retry-after` 之类的可重试信号。
  `session-controller` 的激活依赖 13 个服务（`dsh-api-session-controller/lib/index.js:3846-3860`），窗口不短。
- 客户端侧（用户可见的那部分是这里的责任）：preset-kit 的 `load()` 在 `useEffect` 里无重试、无退避、
  未把 `gateway/service-unavailable`／`gateway/context-unavailable` 归为“瞬时、稍后重试”，直接落到
  `status:'error'` 并弹错误 toast；more-providers 的同一路径更彻底——每次调用都重新发目录请求、没有任何缓存/去重，
  一旦它那条入口重新启用（或换到别的菜单宿主），它会是**最容易触发**、报错最频繁的那个。
- 不能排除的一种替代解释：若某些窗口下 `session-controller` 行**始终**未激活（例如某次 reload 抛错卡在 state 3），
  则该错误会持续出现；但本机此刻 3080 上的 GUI 正常（本会话就是它服务的），所以当前更符合“窗口期命中”。
  区分方法见 §6。

## 5. 修复方向（按最小改动排序）

1. **（最小，客户端，more-providers）把目录读取视为可失败降级，不再上报为错误**：
   `recent-services.ts:73-90` 里对 `remote.modelCatalog()` 的失败只记 debug、返回空列表；
   或在 `recent.tsx:124-142` 的 catch 里按 `error.code` 过滤
   `gateway/service-unavailable` / `gateway/context-unavailable` / `gateway/peer-disposed` 不 `reportFailure`。
   收益：立刻消除“最近使用”来源的报错；不动宿主。
2. **（最小，客户端，preset-kit）瞬时错误重试**：`ModelDirectory.load()`（`model-directory.ts:217`）对上述 code 走
   `setTimeout` 指数退避重试（例如 3 次 / 200→800ms），期间 `status:'loading'` 而不是 `error`；两者都把
   `status:'error'` 的门槛限定为“非瞬时错误”。
3. **（客户端一致性）复用宿主已解析的目录**：more-providers 已有 `ctx.get('modelDirectories')`
   （`recent.tsx:369-372`），把 `recent-services.ts:77` 的裸 `remote.modelCatalog()` 换成
   `directory.load()` 的 groups，可白拿 preset-kit 的缓存与去重（注意它的 `directoryFor` 可能 undefined，保持现有分支）。
4. **（宿主侧，需用户落 flake 或上游）给 dispatch 加可用性判定**：`claimsEndpoint`/`prepareInvocation` 在 service
   未 active 时返回一个明确可重试的 code（或 `retryAfterMs`），而不是复用到“服务缺失”。
   这是上游行为，只能出计划文档，不改 `~/.dsh`，不为此申请提权。
5. **（可选）减少窗口**：`dsh-api-session-controller` 的 `Service.init` 越短越好；但这是上游事。

## 6. 不重启用户 dsh 的验证办法

1. **机制复现（已做）**：`node .scratch/repro-gateway-service-unavailable.mjs`，三个场景分别打印
   `service-unavailable` / `binding-invalid` / 激活窗口内的 `service-unavailable`。**不需要启动 dsh**。
2. **确认报错来源是 preset-kit 还是 more-providers（浏览器侧，2 分钟）**：
   在 3080 页面打开 devtools → Network 过滤 `session/modelCatalog`（或看 console 里 `POST /api` 的 payload），
   点开模型选择器，观察：
   - 若同一次点击里出现 **两处** toast（「模型操作失败」+「无法读取最近模型：…」），说明两个调用方都在；
   - 若只有「模型操作失败」，则发送方是 preset-kit（与本文结论一致）。
   顺带看页面加载时间：若页面在 14:19 之前就已打开（`packages/*/lib/client.js` 的构建时间），浏览器里跑的可能是
   **未含 `inlineModelSections` guard 的旧构建**，此时 more-providers 入口仍会挂载并成为发送方；刷一次页面即可对齐。
3. **区分“窗口期”与“持续缺失”（不改代码）**：同一页面里连续点开、关闭模型选择器 2–3 次：
   - 第一次报错、后续正常显示模型列表 → 宿主在窗口期（preset-kit 失败不缓存，第二次会重发并成功）；
   - 每次都报错且列表始终为空 → 宿主的 session-controller 对 gateway 的 ctx 持续不可见，
     此时需要往上追“那一行纤维为何不 active”（下一个取证点：`cordis_inspect_query` host/Service 的
     `sessionController` 契约 + 宿主 `loader/*` 事件流；本期未做）。
4. **反向验证客户端修复（构建后不重启宿主）**：`pnpm -C packages/preset-kit run build`（或 more-providers）后
   靠 client HMR 重载前端 bundle，再复点；若需要跑 `pnpm run dev:web` 才对客户端的 HMR 生效，按仓库 AGENTS.md 的要求
   先确认该 watcher 在跑，别重启用户的 dsh。

## 7. 未验证项

- **未抓到一次真实的失败往返**：无法在宿主侧加日志，也没有可用的 `/api` 会话凭证（3080 未认证访问返回 401），
  因此“失败发生的那一刻 session-controller 的 fiber state 到底是什么”是**推断**，不是实测。
- **窗口的触发频率未量化**：不知道用户体感“每次”对应的是每次页面重载、每次宿主重启，还是某个持续状态。
  这决定了 §4 的两个分支哪个成立，需要 §6.3 的两点试验。
- 未验证 more-providers 在**其它宿主**（例如原生 `ui-model-selection` 未禁用、或别的插件渲染 options 槽且不传
  `inlineModelSections`）下的行为；那一路径上它是唯一发送方，报错频率会显著高于 preset-kit。
- 未验证 `gateway/context-unavailable` 等相邻 code 是否同样会被这两个客户端当成永久错误（读代码是“会”，但没有实测）。
