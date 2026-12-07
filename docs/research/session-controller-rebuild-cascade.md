# sessionController 不可用 / 多会话中断 —— 取证报告

诊断范围：只读取证，未修改仓库源码，未触碰运行中的 dsh（:3080）。
数据源：`~/.dsh/sessions/**/session.v4.jsonl.zstd`（1584 个会话，1.7G）、宿主编译产物（/nix/store 只读）、仓库源码、`journalctl --user`（**宿主 stdout 确实进 journal**，pid 2347209）、`/run/user/1000/dsh/profile-M6uq5P/`。
临时脚本与中间产物：本目录（`scan.mjs` / `cluster.mjs` / `interrupts.mjs` / `window.mjs` / `cordis-cascade.mjs` / `window-probe.mjs` / `sessions-summary.jsonl` / `turn-ends.json` / `src/`）。

**标注约定**：〔实测〕= 我从日志/源码/实验直接得到；〔推断〕= 由实测推出但未直接观测；〔未证实〕= 我没有证据，只能给出验证方法。

---

## 0. 结论速览

1. 那句 toast 只是**观测者**，不是凶手。它是宿主 cordis 插件图里 `sessionController` 这一提供者 fiber 短暂不在 ACTIVE 状态时的标准报错（`packages`/宿主 `dsh-api-gateway/lib/index.js:1224`）。〔实测：源码〕
2. **「报错 → 执行出错 → 其它会话停止」这条单向因果链在日志里不成立**。1584 个会话里没有任何一次「单个 `POST /api` 失败」把别的会话在同秒 abort 的证据。〔实测：全量扫描，见 §3.4〕
3. 真正会让"别的会话停"的是**同一场宿主插件图重建（fiber unload/reload）**：它同时造成 (i) `sessionController` 短暂不可用（= 你看到的 toast），(ii) 该 controller 持有的 effect（会话 agent 控制器）被 dispose → 在跑的 turn 被 abort。〔实测：cordis 源码 + 我做的可执行实验 `window-probe.mjs`〕
4. 候选机制判定：(a) **成立（机制层面）**；(b) **排除**；(c) **排除**；(d) **排除**。详见 §2。
5. 该先修的地方见 §5：**宿主侧**（gateway 短重试 + 会话 agent 不挂在 controller fiber 上）是治本；**本仓唯一能立刻改善用户观感**的是 preset-kit 把周期性目录刷新失败降级为静默重试。

---

## 1. 报错是怎么产生的（已闭环，非本轮重点但需对齐）

〔实测：源码〕`dsh-api-gateway/lib/index.js` 的 `prepareInvocation`（第 1200–1246 行）：

```js
const receiverContext = await this.resolveReceiverContext(descriptor, validated, endpoint);
const receiver = receiverContext.get(descriptor.service);           // ← strict get
if (!isObject(receiver)) throw new TypertGatewayError("gateway/service-unavailable",
  endpoint, `active Service ${JSON.stringify(descriptor.service)} is unavailable`);
```

- `session/modelCatalog` 是 `@Remote('modelCatalog')`、**无参数 → direct 调用**（`cordis_inspect_query(host/Service,sessionController)` 打印的签名是 `modelCatalog(): Promise<ModelCatalog>`），所以 `receiverContext === gateway 自己的 ctx`。
- cordis `reflect.get(name, strict = true)`（`node_modules/@deepseek-ai/cordis/src/reflect.ts:247`）：

```js
_getImpl(name, strict = true) {
  const impl = key && this.store[key]
  if (!impl) return
  if (strict && impl.ctx.fiber.state !== FiberState.ACTIVE) return   // ← 只有 ACTIVE(=2) 才算可用
  return impl
}
```

所以报错的**唯一含义**是：`sessionController` 这个服务此刻的提供者 fiber 不是 ACTIVE。它在 `PENDING(0)/LOADING(1)/FAILED(3)/DISPOSED(4)/UNLOADING(5)` 都会被判成 "unavailable"。换句话说：这是一个**瞬时状态被当成硬错误抛出**的设计问题。

---

## 2. 候选机制逐个核实

### (c) 客户端连接重置环 —— **排除**〔实测：源码〕

`connection/reset` 在整个宿主+客户端源码里只有一个 emit 点（从 `dsh-client-connection` 的 sourcemap 抽出的原码
`.scratch-cascade/src/conn-client__index.ts`，以及 `dsh-api-gateway/lib/client.browser.js` 里的 `ClientRemoteService`）：

```js
loop = connection.start({
  onConnected: () => { this.ownerCtx.emit('connection/reset') },
  onReconnectRequested: () => {...},
})
```

即：**只在连接建立/重连成功时** emit。RPC 失败路径（`invoke()` 的 catch）走的是 `cancelledFailure` / `carrierFailure`，返回一个 `RemoteError('gateway/internal', ...)`，既不重置连接也不 emit reset。你观测到的 code 是 `gateway/service-unavailable`（服务端 gateway 抛的），不是载体错误的 `gateway/internal`。

→ 所以 `reset → 重载 → 失败 → reset` 的环**不存在**。preset-kit 在 `connection/reset` 上的重载（`packages/preset-kit/src/client/model-directory.ts:425-436`）只在真重连时跑一次。

### (d) 多会话共享一个 client、一次 POST 失败影响别人 —— **排除**〔实测：源码〕

每次 `ctx.remote.session.*` 都是独立的 `connection.rpc.call('/api', endpoint, ...)`；`ClientRemoteService.invoke` 的失败只影响本次 promise。没有共享的"校验/鉴权一次性状态"会被一次业务错误置坏。

### (b) more-providers 热重载风暴（symlink / 反复触发 / 中止在途 LLM 流）—— **排除**〔实测：源码 + 文件系统〕

- `packages/config/src/index.ts:185-221`：watch 的目标是 `canonicalizeWatchPath(dirname(file))`，回调里 `if (changed !== null && changed !== basename(file)) return`。即监视 `~/.dsh` 目录、只认 `more-providers.yaml` 这一个名字。`~/.dsh/more-providers.yaml` 确实是指向 `/nix/store/8jz1s4zm...-home-manager-files/.dsh/more-providers.yaml` 的 symlink（87B），但**目标在 /nix/store，inotify 不会因为目标内容变化而报 `~/.dsh` 下的名字变化**；只有 nixos-rebuild 重建这个 symlink 才会触发一次。→ 不构成"反复触发"。
- `RELOAD_DEBOUNCE_MS` + `generation` 双重去抖（同上 `scheduleReload` / `reload`），也不会自激。
- more-providers 重载路径（`packages/more-providers/src/providers/registry.ts:548-557`）只 `dispose` 旧适配器 + `ctx.emit('llm/adapters-updated')`，**不重新 provide `llm` 服务**，因此不会让 `sessionController` 进 PENDING。它**可能**让在途 LLM 流失败（旧 adapter 被释放），但这在日志里表现为 `assistant/attempt finish reason=error` + `llm/retry`，与 `sessionController` 无关。

### (a) `sessionController` 的 fiber 真的短暂不可用 —— **成立（机制层面）**，触发源见 §3、§4

两条实测支柱：

**A. cordis 的依赖失效级联（可执行实验，`window-probe.mjs`，用仓库内 vendored cordis 4.1.0）**

构造：Provider 提供 `agentDefaultModel`（模拟 `dsh-agent-default-model`），Dependent `static inject = ['agentDefaultModel']` 并提供 `sessionController`（模拟 `dsh-api-session-controller`，`static inject` 里确实含 `agentDefaultModel`，见宿主 `dsh-api-session-controller/lib/index.js:3846`）。然后 `providerFiber.restart()`（等价于插件行重挂）：

```
session agent controller DISPOSED                    ← 依赖方持有的 effect 立刻被 dispose
sample provider=LOADING dependent=PENDING get('sessionController')=undefined
sample provider=LOADING dependent=PENDING get('sessionController')=undefined
...（整个 provider LOADING 窗口内持续 undefined）
```

（`cordis-cascade.mjs` 的对照实验：provider 正常时 `get` 返回对象；provider dispose 后 dependent 落到 `PENDING(0)`、`get` 返回 `undefined`。）

机制对应 cordis `fiber.ts`：`_checkImpl` 用 `_getImpl(name, true)` 取依赖，取不到就删 `_store`；`_refresh()` 把 epoch 置 `INACTIVE`；`_setEpoch` 在 epoch 变 INACTIVE 时走 `_unload()`。**所以只要 13 个被注入服务里任一个被重新提供/暂时消失，整个 `sessionController` 被卸载再重载。**

**B. 这个卸载会真的打断在跑的 turn**〔实测：日志〕
`turn/end` 的 `reason.kind` 分布（全量 10306 条）：
`completed 9120 / error 535 / aborted 261 / forked 258 / interrupted 116 / max-tokens 17`。
其中 `aborted` 的 cause 分布：`user 155 / parent 36 / disposed 70`。

`reason.reason.kind === 'disposed'` 是**宿主把 agent 从外部 dispose 掉**的直接指纹（`dsh-agent-loop/lib/index.js:812-820`，`abortedCancelCause(signal)` 拿到 cause 即记 `aborted`）。`disposed` 型共 70 条，成组出现（一个会话树整体被回收）。

---

## 3. 时间线证据

### 3.1 宿主进程重启（唯一"全体一起停"的可证事件）

〔实测：journal〕`journalctl --user` 里 dsh 宿主是 systemd user service，**stdout 进 journal**（node pid 2347209）：

| 本地时间 | 事件 |
|---|---|
| 2026-12-07 10:43:52 | Stopping / Stopped / Started DSH web UI（第一次） |
| 2026-12-07 10:44:00 | 再次 Stopping / Stopped / Started（8 秒内二次重启） |
| 2026-12-07 10:44:06 | `dsh web: http://127.0.0.1:3080/?token=...` |

重启后会话恢复的实测序列（`session-7e1c5a9a-fe2a-4d0e-a2c7-9b7c30ceadd5`）：`session/end-seed #1796 @02:44:52.482Z` → 用户消息「新增插件并重启了dsh，测试一下？」→ `turn/start #1798 (turn 15)`。同期还有 `ya-vla/session-1222186c` 的 `session/end-seed #4810 @02:44:09.506Z`、`buqi/session-85640649` 的 `#19924 @02:44:11.583Z`。→ 重启会把在跑的 turn 停掉，并在下次打开会话时补 `interrupted` 收尾。

### 3.2 "补 interrupted" 的成组聚集（= 上一轮进程丢了在跑的 turn）

〔实测〕`interrupted` 共 116 条，其中成组（30 秒内 ≥2 个会话、跨项目）的：

- `2026-12-06T11:10:28.869Z` `dsh-extensions/84a778fe…` / `11:10:32.077Z` `ya-vla/session-49e86fff…` / `11:10:34.449Z` `dsh-extensions/1b4587fa…`（3 会话、2 项目）
- `2026-12-07T03:29:40.287Z` `buqi/d29fec46…` / `03:29:53.371Z` `BaseUI/session-f1563e6e…` / `03:30:09.190Z` `ya-vla/session-1222186c…` / `03:30:09.571Z` `dsh-extensions/session-7e1c5a9a…`（4 会话、3 项目）
- `2026-12-07T07:01:20.356Z` `buqi/d29fec46… turn 10`（紧接着 07:02:16.732Z `session/end-seed`、07:02:17.010Z auto-continue 注入）：

```
{"type":"agent/inbox/spliced","data":{"inserted":[{"content":[{"type":"text","text":"[auto-continue] The harness restarted while this session was working and the running turn was interrupted. Continue from its recorded progress..."}]}]}}
```

〔实测：源码〕`interrupted` 收尾不是"当场发生"，而是**恢复时补写的**：`dsh-agent-loop.resumeWith()` 里 `const closers = interruptedTurnClosers(persisted); if (closers.length) await handle.append(closers)`（宿主 `dsh-agent-loop/lib/index.js:1756`），`dsh-session-query` 的冷读路径同样补（`lib/index.js:52`）。→ 这些时间戳是"被恢复"的时刻，真实中断发生在之前。

### 3.3 真正"停住且没人救回来"的会话（最有说服力的现场）

〔实测〕

1. `dsh-extensions/b91572ff-9d3a-4e4b-b8df-da5c299fe051`（`origin: subagent`，父 `session-7e1c5a9a`）
   首事件 `03:26:27.029Z` → 末事件 `03:29:51.702Z`（`developer/message #409`，turn 1 **step 37** 刚开），**全书没有 `turn/end`**，也没有任何收尾事件。属于"写到一半被掐断电"。
2. `buqi/session-85640649-a4c8-4382-b8b1-b6c246ac932c`（15MB，19930 事件）
   末事件 `user/message #19929 @2026-12-07T07:02:14Z`——用户把话打进去了，**但之后没有 `turn/start`**，会话就停在那里。（该日志里 19925 号是 `[execution-guard] recovery anchor ...`，19926+ 是 auto-continue/团队注入；此后没有任何 turn/start，那条用户消息从未被消费。）
3. 另有 `BaseUI/4c332eb0…`、`ab9af8aa…`（2026-10-03，末事件 `llm/retry`）等，属早期 LLM 重试卡死，与本问题无因果。

### 3.4 关键否证：**没有**"跨会话同秒被 abort"的证据

〔实测〕我把全部 turn/end 抽出来（`turn-ends.json`）做了 30 秒窗聚集。结论：

- 同秒/同 30 秒出现的**跨项目**中断，全部是 §3.2 的 `interrupted`（恢复补写）；
- `aborted(disposed)` 的成组出现（2026-11-18 15:21:46、11-24 16:19:32、11-26 11:32:02、11-29 13:46:36）**每一组都是同一棵 subagent 树**（同一 `parentSession` 派生的一堆 `~003Aspawn~` 会话），是父 agent 被回收时的正常级联，不是"互不相关的会话一起停"。

→ 所以：**没有任何一次现场能支持「一次 modelCatalog RPC 失败导致别的会话被 abort」这个单向因果。** 能同时解释"这个报错"和"别的会话停"的，只有共同原因：宿主插件图重建。

---

## 4. 触发源：什么会让 `sessionController` 进 PENDING

〔实测：源码〕它 `static inject` 了 13 个服务（`dsh-api-session-controller/lib/index.js:3846`）：
`agentDefaultModel, agents, attachments, fileUploads, fs, llm, remoteAccess, sessions, sessionProjections, sessionQuery, typert, typertGateway, workspaceRegistry`。
**其中任何一个被重新提供，`sessionController` 就 unload→reload**（§2.A 实验）。

我核实过的候选触发源：

| 候选 | 结论 |
|---|---|
| 宿主进程重启 / 崩溃 | **成立**〔实测〕§3.1：10:43:52、10:44:00，8 秒内两次。启动期 `sessionController` 处于 LOADING，此时浏览器若已重连并立刻请求 `modelCatalog`，就会拿到这条报错。 |
| 插件行重挂（Plugin Manager 启停/升级、非 volatile 字段的设置写入） | **成立（机制），未抓到本次现场**〔推断/未证实〕`dsh-config-editor` 的 `edit()` 在写盘前后各调一次 `reconcileProfilePatches(...)`；后者 = `dsh-app-boot.recompose()`，会按整层 patch 对 loader 行做 update，被 update 的行在 `internal/update` waterfall 里默认走 `fiber.restart()`。本次没有 host 侧 "reload plugin" 日志（`enableLogs` 未开），无法确认哪一行被重挂。 |
| `~/.dsh/more-providers.yaml` 热重载 | **排除**〔实测〕§2.(b) |
| 模型选择本身（`agent-default-model` 行） | **排除**〔实测：源码〕`AgentDefaultModelConfig.Config` 的 provider/model/reasoningEffort **全是 `.volatile()`**（`dsh-agent-default-model/lib/index.js:22-26`），volatile 写入热生效不重挂。live profile `cordis.patch.yml` 在 2026-12-07 15:03:22 被改写成 `agent-default-model: {provider: mdkj-deepseek, model: deepseek-v4.1-flash-1017, reasoningEffort: max}`，正是选模型写盘；**没有伴随进程重启，也没有触发该行重挂**。 |

### 4.1 为什么"点开模型选择器"这个时机特别容易中

〔实测〕宿主每 **10 分钟**刷新一次模型列表（journal，pid 2347209）：

```
12月 07 10:44:09 / 10:54:09 / 11:04:09 / ... [llm-deepseek-api-key] model listing from https://api.deepseek.com/models loaded 2 model(s)
```

该插件在列表变化时 `ctx.emit('llm/models-updated', provider)`（`dsh-llm-deepseek/lib/index.js:2752`）。
preset-kit 的 `ModelDirectoryResolver` 订阅了它，**无条件 `invalidateCatalog()` + 对每个已绑定的会话重新 `load()`**（`packages/preset-kit/src/client/model-directory.ts:437-441, 509-518`）；`loadCatalog()` 就是发 `session/modelCatalog`（同文件 472 行起）。

→ **模型目录不是"用户点开才请求"，而是每 10 分钟（以及每次 adapters/settings/credentials 更新）自动请求一次**。只要某次刷新正好落在 `sessionController` 的重建窗口里，就会冒 toast；用户往往恰好在点开选择器前后看到它，于是把它归因成"点开导致报错"。

---

## 5. 该先修哪里

### 5.1 本仓（`dsh-extensions`，我们现在就能改）—— 先降低噪音，不改行为语义

`packages/preset-kit/src/client/model-directory.ts`
1. `loadCatalog()` 对 `gateway/service-unavailable` / `gateway/cancelled` 做**一次短退避重试**（如 150–400ms），这两类 code 语义上就是"重试即可"；
2. 重试仍失败时**不弹**「目录加载失败」toast（这是周期性后台刷新，不是用户操作失败），只 `logger.warn` 并保留旧 catalog（`resetConnected()` 已经会保留 idle 状态）；
3. 顺手把 `settings/document-updated` 上的刷新也走同一条退避路径。

理由：这是 1584 个会话里唯一能被"用户点开菜单"复现的可见症状；而且它是纯客户端噪音，重试一次基本必然成功（重建窗口是毫秒到百毫秒级，§2.A 实测 provider LOADING 120ms 时 dependent PENDING 120ms）。

### 5.2 宿主侧（归 nix 管，产出计划交用户落 flake）—— 治本，按优先级

1. **`dsh-api-gateway.prepareInvocation` 不该把瞬时状态当硬错误。** 现在是严格的 `get`：provider 只要不是 ACTIVE 就 `gateway/service-unavailable`。应改为「有界等待 provider 回到 ACTIVE（如 ≤500ms 轮询一次）+ 超时仍失败才抛」，或至少把该 code 标注为 `retryable: true`，让所有客户端统一重试。这是**一处改动消灭全部同类报错**。
2. **`sessionController` 卸载时不该 dispose 会话 agent 控制器。** 这是"别的会话真的停"的根因：`SessionController[Service.init]()` 里 `this.agents = new ApiSessionAgentController(ctx); this.agents.initialize()`（`dsh-api-session-controller/lib/index.js:3885` 起）把 agent 生命周期挂在 controller 自己的 fiber 上；controller 因任一依赖被重提供而 unload 时，这些 effect 被 dispose，正在跑的 turn 就被 `aborted/disposed`。让 agent 控制器挂在 session binding（`sessions` 服务）的生命周期上，controller 重建就只是"换个门面"。
3. 次优先：`dsh-config-editor.edit()` 在写盘前的 `reconcileProfilePatches(root, beforePatches, "dsh")`（**没有 `only` 过滤**，整层重算）应改成只对目标行 reconcile，与写盘后那次（`[entry.options.id]`）保持一致。否则任何一次设置写入都可能顺手把别的不一致行重挂，进而触发 §5.2.2 的级联。

### 5.3 最小复现判据（不需要重启 dsh，可安全做）

**判据 A（确认报错语义）**：打开浏览器 devtools → Network，筛 `POST /api`。点开模型选择器或等一次 10 分钟刷新；若失败，响应体是
`{"ok":false,"error":{"code":"gateway/service-unavailable","message":"typert gateway: session/modelCatalog: active Service \"sessionController\" is unavailable"}}`。
（宿主**不记录**这个错误——`journalctl --user | grep node[2347209]` 只有 model listing 行——所以只能从浏览器侧看。）

**判据 B（确认"别的会话停"是宿主侧而非 UI 错觉）**：在同一秒窗里，去 `~/.dsh/sessions/**/session.v4.jsonl.zstd` 里找 `turn/end` 且 `reason.kind === "aborted"` 且 `reason.reason.kind === "disposed"`。
- 有 → 宿主侧真停（agent 被 dispose）；
- 只有 `aborted/user` → 是用户/取消，不是本问题；
- 只有 `interrupted`，且紧跟 `session/end-seed` + auto-continue 文案 → 是进程重启后的补齐。

**判据 C（主动复现插件图重建，最干净的实验）**：在浏览器 Plugin Manager 里把任意一个 `sessionController` 依赖行的配置改一次（或直接 `dsh plugin` 层面对该行做一次 update），**同时**在另一个会话里让它跑一个长 turn。预期：长 turn 的日志出现 `turn/end reason=aborted, reason.reason.kind=disposed`，同一秒内浏览器侧出现判据 A 的响应体。这一条把"共同原因"和"单向因果"彻底区分开。

---

## 6. 明确区分：实测 vs 推断

**实测（可直接复现）**
- 报错文本的抛出点与 cordis strict `get` 语义（源码 + 行号）。
- cordis 依赖失效级联：provider 重挂/消失 → dependent 卸载 → `get` 返回 `undefined`（`window-probe.mjs` 可执行）。
- `turn/end` 全量分布与 `aborted/disposed`=70、`interrupted`=116 及其成组时间戳。
- 宿主 10:43:52 / 10:44:00 两次重启；宿主 stdout 进 journal；每 10 分钟 model listing。
- 两个"停住没被救回"的会话（b91572ff 无 turn/end；85640649 末事件是未被消费的 user/message）。
- `connection/reset` 只在 onConnected 发；more-providers watch 只认 `~/.dsh/more-providers.yaml` 名字。
- 模型默认选择三字段全 volatile；live profile 在 15:03:22 有一次设置写盘。

**推断（合理但未直接观测到现场）**
- 本次那条 toast 的确切触发时刻与触发行：没有 host 侧 reload 日志、没有浏览器侧响应体，无法定到具体是哪一行的重挂或哪一次重启。
- "别的会话停"与 toast 是同一场重建的两个后果（§3.4 的否证支持这个方向，但缺一次同秒的成对现场）。

**未证实 / 需要用户配合的验证**
- 具体的重挂触发源（Plugin Manager 操作？`dsh-config-editor` 整层 reconcile？还是 10:44 那次重启的启动窗口？）——需要开 `enableLogs`（`loader` 会打 `reload plugin <name>`），或按 §5.3 判据 C 主动复现一次。
