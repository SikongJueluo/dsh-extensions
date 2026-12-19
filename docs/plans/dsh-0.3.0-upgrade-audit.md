# dsh 0.3.0 升级调研：本仓 28 个包、NixOS 打包插件、remote_exec 去留

日期 2026-12-18。状态是**调研**：没有改本仓任何源码，也没有动 `~/.dsh` 与 flake。

审计基准是 `@deepseek-ai/dsh@0.3.0-rc.4`（npm 上 0.3.0 线能拿到的最新包），
对照版本是机器上正在跑的 `0.2.2-rc.5`。逐包结论来自在隔离副本里把钉版换成 0.3.0
后跑类型检查，不是读代码猜的；复现方法见最后一节。

## 0. 结论速览

1. **版本先对齐**：这台机器上装的仍是 0.2.2-rc.5（`dsh --version` 实测），
   `flake.lock` 里 `llm-agents` 也没动过。所以“已更新到 v3.0”目前只是计划；
   上游 0.3.0 线的编号是 **0.3.0-rc.x**，没有 3.0.0。
2. **本仓 28 个包里有 16 个编译不过**，12 个干净（含 `remote-exec`）。
   破坏集中在 5 个契约：连接准入、Session 类搬家、工具注册表改成 root/registry、
   模型目录迁到 Remote 命名空间，以及客户端包改成动态插件后 `rankByName` 被删。
   客户端侧另有 React 19 的声明迁移，但类型上几乎免费。
3. **NixOS 侧卡在上游**：`spinejit` 与 `web-netopt` 已发布的所有版本都把 peer 范围
   封在 `0.2.x`；`spinejit` 还会在模块加载时直接抛错（静态导入了已搬走的符号），
   `web-netopt` 明写 `<0.3.0-0`。`mobile` 已经自己适配了新连接协议，但版本停在 0.8.16。
4. **`remote_exec` 建议保留**，但必须补一个 `host: 'independent'` 声明，
   否则一旦启用内置执行主机，它会在别的会话里报 `HOST_UNSUPPORTED`。
   内置 `exec-host-ssh` 和它不是同一个东西：前者把整个会话的工具执行搬到远端主机，
   后者是在固定 Docker 容器里按 target 跑 fish 命令。
5. **还有三条硬门槛**在插件之外：Node 版本（24.22.2 不够，要 ≥24.22.3）、
   `llm-agents` 的 `substituteInPlace` 补丁目标、`compose.mjs` 对 0.3.0 profile/preset 的假设。

## 1. 版本事实

| 项 | 实测/上游值 | 说明 |
| --- | --- | --- |
| 机器上运行的 dsh | `0.2.2-rc.5` | `/etc/profiles/per-user/sikongjueluo/bin/dsh --version` |
| npm `latest` | `0.3.0-rc.3` | `@deepseek-ai/dsh` dist-tags |
| npm `next` | `0.3.0-rc.4` | 本次审计用的就是它 |
| `llm-agents.nix` main 的 dsh | `0.3.0-rc.2` | 上游 `packages/dsh/hashes.json` |
| 本仓 catalogue 钉版 | `0.2.2-rc.5`（cordis 4.1.0 / schemastery 3.19.0） | `pnpm-workspace.yaml` |
| 0.3.0 对应版本 | cordis `~4.2.1` / schemastery `~3.20.1` / zod 仍 `4.6.6` | `dsh-tools`、`dsh-storage-domain` 的 peer 与依赖 |

所以升级路径是：`nix flake update llm-agents` → 拿到 `dsh 0.3.0-rc.2`；
想直接上 rc.4 就得自己覆盖 `packages/dsh/hashes.json` 的三处哈希。
本报告按 rc.4 审计。rc.2 相对 rc.5 的变更集合是 rc.4 的子集（升级指南目录只到
`v0.3.0-rc.2`，rc.3 与 rc.4 的增量没有指南覆盖），所以拿 rc.2 不会比这里更糟，
但下面列出的每一条它都同样适用。

## 2. 三个硬门槛（在插件之前）

### 2.1 Node 版本不够

dsh 0.3.0 的 `engines` 是 `^24.22.3 || >=26.13.1`：24.x 要 ≥24.22.3，26 要 ≥26.13.1，
**Node 25 不在区间内**。`pkgs/nodejs-official/package.nix` 声明的是 **24.22.2**，
`modules/home/dsh.nix` 的 launcher 用的正是这个 package
（`"${cfg.nodePackage}/bin/node" --expose-internals`），所以不升就有风险。

- 必须：把 `nodejs-official` 升到 24.22.3 或更高（换版本号 + 换 hash + 复核
  patchelf 0.15.2 的 A/B 结论是否还成立）。
- 顺带核对：`--expose-internals` 绕过 `node-addon-require-builtin` 的补丁，在 24.22.3 上是否仍需要。

### 2.2 llm-agents 的字符串替换补丁

上游 `packages/dsh/package.nix` 用 `substituteInPlace --replace-fail` 改了三处：

- `dsh-terminal-bash/lib/index.js` 的 `"/bin/bash"`
- `dsh-app-boot/lib/index.js` 与 `worker/profile-resolution-bootstrap.js` 的
  `createRequire(...)("node-addon-require-builtin")`
- `dsh-experimental-inspector/lib/index.js` 的 `execArgv: []`

`--replace-fail` 在匹配不到时会中止构建。升级后先手工确认这三个文件与目标字符串
仍在（`dsh-app-boot` 与 `dsh-terminal-bash` 在 0.3.0 的依赖表里都还在，
`dsh-experimental-inspector` 需要单独确认）。

### 2.3 `compose.mjs` 的假设

`modules/home/dsh/compose.mjs` 有 870 行，在启动时拼 profile：写
`dsh.profile.bundles`、把 bundle 链进 profile 的 `node_modules`、把 id 定向覆盖
套到“每个 shipped 或声明的 preset”上。0.3.0 动过的地方与它有三处交叠：

- **客户端包改为动态插件**（`ui-slots` / `ui-primitives` / `ui-dockkit` 等）。
  web-app 的 patch 新增了 `ui-slots`、`ui-primitives`、`ui-react`、`ui-responsive`、
  `ui-dockkit` 等行；`compose.mjs` 只把 bundle 链进 node_modules，不插这些行，
  所以必须确认它是否依赖包名发现客户端半。
- **`bundle-row-package-selection`**：装进 profile 的包不再替换 bundle 行加载的包，
  前提是该 bundle 把这个包声明在 `dependencies` / `optionalDependencies`；
  声明在 `peerDependencies` 时旧规则不变。本仓 28 个包里的 `@deepseek-ai/*`
  **全部声明在 peerDependencies**（逐个核对过，没有一个放在 `dependencies`），
  所以这一条对我们现有的 `compose.mjs` 链接策略没有影响。
  它影响的是“想用装一份副本的办法替换官方 bundle 行所用包”的做法：以后必须
  禁用原行、按文件路径插入副本。
- **preset 清单**：0.3.0 的 `dsh-agent-preset` 下多了 `minimal` / `ptc` 等组合，
  `PRESET_PLUGIN` 常量与“从 shipped preset 继承”的逻辑需对着新清单验。

这三条都属于“跑一遍才知道”，不是编译错误。

官方行 id 的增删可以拿来当校验清单（`dsh-base` 从 99 行到 104 行，`dsh-web-app` 从 123 到 147）：

- `dsh-base` 删：`tool-executor-native`、`tool-executor-ptc`、`tool-working-directory`。
- `dsh-base` 增：`tool-registry-native`、`tool-registry-ptc`、`working-directory-context`、
  `session-data-persisted`、`agent-preset-registry`、`deepseek-auth`、`cli-account`、`upstream-skills`。
- `dsh-web-app` 删：`cordis-inspect-providers`、`ui-settings-plugins`、`ui-settings-plugin-inventory`。
- `dsh-web-app` 增：`ui-slots`、`ui-primitives`、`ui-react`、`ui-responsive`、`ui-dockkit`、
  `ui-session-panel`、`ui-session-status`、`typert-loader`、`remote-connection`、`device-hub` 等 24 行。

本仓的 patch 文件与 `plugins.nix` 都没有引用被删的那六个 id（已 grep 确认），
所以不需要跟着改名；要核对的是 `compose.mjs` 会不会因为新行没被插入而缺客户端半。

## 3. 宿主契约变更（只列命中本仓或会带来静默故障的）

| 变更 | 旧 | 新 | 命中 |
| --- | --- | --- | --- |
| 连接准入 | `connection.requestRejection(req): ConnectionRequestRejection` | `connection.admit(req): { peer } \| { rejection: 401\|403\|503 }` | 9 个包、13 处调用 |
| Session 类 | `@deepseek-ai/dsh-session` 导出 `Session` / `SessionStore` 值 | 两者只剩类型；类与 `appendPluginRecord` / `pluginRecordOf` 搬到 `@deepseek-ai/dsh-session-store` | 7 个包 |
| 工具注册表 | `ctx.tools.schemas()` / `ctx.tools.executable()` / `ResolvedToolSet` / `AssembleContext.toolSet`；行 `tool-executor-native` / `tool-executor-ptc`；`register(tool, { when })` | root registry：`ctx.tools.get()` / `getAll(scope)`、`setRoot()`、`setHosts()`、`restrict()`、`guard()`；行 `tool-registry-native` / `tool-registry-ptc`；按 Agent 限制改 `AgentToolRegistry.set(agent, names)`；步骤级工具条件改由 `AssembleContext.toolStep` | 3 个包 |
| Session 构造 | `Session.create` / `Session.fromRestore` / `SessionStore.create(id, opts)` / `SessionStore.fork` | `ctx.sessionData.create/open`、`data.fork(childId, { at })`、`Session.fromData` / `ctx.sessions.prepare(data, opts)` | 测试与 crew 的 fixture |
| Agent 声明式配置 | `agent-loop` 的 `config.agents` 数组、`agent-loop/config-start-failed` 事件 | 删除该配置键（留着就启动失败）；创建/恢复走 `ctx.agents.*` | 未命中（我们没配） |
| 工作目录上下文 | `@deepseek-ai/dsh-working-directory` 自己注册 `Current working directory` 行 | 拆出 `@deepseek-ai/dsh-working-directory-context`；行 `tool-working-directory` → `working-directory-context` | 未命中（base 已带） |
| 工具执行主机 | `ToolDefinition.environment` / `exec.environment` / `ctx.tools.setEnvironments` | `host` / `exec.host` / `setHosts`；错误码 `HOST_UNSUPPORTED` / `HOST_UNAVAILABLE` | 全仓工具（见 §7） |
| 工具调用父链 | `ToolExecutionInput.parent` 是 `ToolExecutionToken` | 是 `ToolCallParent { token, host }`（改名前的 `environment`），token 在 `.token` | 未命中 |
| 模型目录 | 服务端 `SessionController.modelCatalog()`；客户端 `ctx.modelSections` | `models` Remote 命名空间；类型不再从 `dsh-api-session-controller/types` 导出 | 3 个包 |
| `dsh-llm` 子路径 | `@deepseek-ai/dsh-llm/brand` | 子路径从 `exports` 移除，改从包根导入 | 2 个包 |
| 图片目标 | `ImageRequestTarget.maxBytes` | `maxImageBytes` + `imageTargetBytes` 两个字段 | 2 个包 |
| 子代理连续性 | `SubagentProvider.prepareContinuable()` | provider 声明 `continuable`，由 subagent 管理器选父级历史 | 1 个包 |
| 会话查询 | `SessionQueryEngine.inspectSession(id, read)` | `readSession(...)` 等新方法族 | 1 个包 |
| Session 来源 | `SessionOrigin` 只有子代理等取值 | 新增 `'rewind'`，收窄成 `"subagent"` 的代码编译失败 | 1 个包 |
| 空操作监听 | `ctx.emit()` 抛第一个监听器错误 | 全部执行后抛 `AggregateError`；dispatch 中已注销的监听器不再执行 | 全仓（行为） |
| 会话状态 | 注册在投影注册表；`evaluateState`、投影 checkpoint、投影缓存读取门面 | 迁入 `ctx.sessionData`；上述方法删除 | 未命中（`jj-workspace` 的 `sessionProjections.register` 仍可用） |
| 会话持久化 | `@deepseek-ai/dsh-session` 作为插件行挂载 | 改挂 `@deepseek-ai/dsh-session-store`，另有 `dsh-session-data-persisted` | 未命中（我们没直接挂） |

## 4. 本仓逐包结论

审计方式：把仓库整份复制到 `/tmp/dsh030/audit`，把 63 个 `@deepseek-ai/*` 钉版换成
`0.3.0-rc.4`（cordis 4.2.1、schemastery 3.20.1、react 19.3.1、`@types/react` ~19.3.4），
`pnpm install`，再对每个包跑 `tsc -p tsconfig.json` 与 `tsconfig.client.json`。
“干净”指零错误，不等于运行时一定对。

| 包 | 形态 | 错误数 | 必须改的点 |
| --- | --- | ---: | --- |
| `acp-provider` | 双半 | 15 | `ResolvedToolSet` 消失；`appendPluginRecord` 搬家；`ctx.tools.schemas/executable` 改新接口；`ImageRequestTarget.maxBytes` 改名；`agent-preset/selected` 事件不再存在；`AssembleContext.toolSet` 改 `toolStep` |
| `crew` | 双半 | 18 | 上面几条的大部分，另有 `prepareContinuable` 改 `continuable`、`inspectSession` 改 `readSession`、`Session` 变纯类型 |
| `handoff` | 双半 | 15 | `requestRejection` 改 `admit`；`dsh-llm/brand` 子路径；`SessionController.modelCatalog` 迁到 `models` Remote |
| `preset-kit` | 双半 | 35 | 模型目录三个类型不再导出、`modelCatalog` 改 Remote；`PopupSelectSpec.searchMode` 删除；`dsh-llm/brand`；`state.current` 可空；`ui` 的 `rankByName` |
| `session-write-access` | 双半 | 9 | `requestRejection`；`SessionOrigin` 新增 `'rewind'` 导致收窄失败；`Session` 纯类型化 |
| `more-providers` | 双半 | 13 | `requestRejection`；`maxBytes`；客户端 `ctx.modelSections` 消失；**`@earendil-works/pi-ai` 钉的 1.5.0 与宿主 `^1.9.0` 冲突，出现两份副本** |
| `session-tmp` | 宿主 | 4 | 只有测试里把 `Session` 当值用，改类型导入即可 |
| `jj-workspace` | 双半 | 3 | `requestRejection`；`pluginRecordOf` 搬家 |
| `cmd-permit` | 宿主 | 3 | `SessionStore` 纯类型化，改从 `dsh-session-store` 导入值 |
| `auto-permit` | 双半 | 3 | 同上 |
| `context-audit` | 双半 | 1 | `requestRejection` |
| `triggers` | 双半 | 1 | `requestRejection` |
| `reme` | 双半 | 2 | `requestRejection` |
| `plan-usage` | 双半 | 1 | `requestRejection` |
| `execution-guard` | 宿主 | 1 | `ctx.tools.schemas` |
| `ui` | 内部库 | 1 | `rankByName` 在 0.3.0 被删除且无替代，需本地实现；`@deepseek-ai/dsh-client-ui-primitives` 建议改走 `/client` 子路径 |
| 其余 12 个 | — | 0 | `auto-continue`、`auto-env`、`blackboard`、`bwrap-compositor`、`config`、`i18n`、`recursive-skills`、`remote-exec`、`rtk-rewrite`、`search-integrator`、`task-anchor`、`toolchain-access` |

打包层面另有三笔**全仓机械改动**：

- 25 个包的 131 条 `peerDependencies` 还写着 `0.2.2-rc.5`。0.x 的 caret 不跨 minor，
  `^0.2.2-rc.5` 不匹配 `0.3.0`，必须统一改。
- `more-providers` 的 `@earendil-works/pi-ai` 从 `1.5.0` 升到 `^1.9.0`，并复核
  `pi-ai` 1.8 / 1.9 的目录删减（共去掉 300 多个模型 ID）与请求默认值变化。
- `pnpm-workspace.yaml` 的 63 条钉版与 cordis / schemastery 两个基础包一起换。
  注意 `@deepseek-ai/dsh-session` 仍然存在，只是不再是插件、不再导出值。

## 5. 客户端专项

12 个包有浏览器半，全部受影响，但影响分两类。

**类型层几乎免费**：把 `@types/react` 换成 ~19.3.4 之后，本仓客户端只多出 1 到 2 个错误
（`rankByName` 与 `state.current` 可空），说明现有组件没用到 `ReactDOM.render`、
`findDOMNode`、字符串 ref、`defaultProps` 这些 React 19 已删的 API。
必做的仍是声明层面的调整：`react` / `react-dom` 改 `^19.3.1`，`@types/*` 改 `~19.3`，
全局 `JSX` 命名空间改 `React.JSX`，`useRef` 必须传参。

**运行时与组合层要动**：

- `@deepseek-ai/dsh-client-ui-primitives` 这类包在 0.3.0 改成了 `immediately: true` 的动态插件包：
  Node 里的包根只剩一个空 `apply`，值只在 `/client` 里。指南保留了兼容承诺
  （包根与 `/client` 的 types 是同一份声明，浏览器里 `require(包根)` 等价于 `/client`），
  所以现有 import 不会在浏览器里挂掉；要改的是**推荐写法**与**在 Node 里读这些值的测试**。
  本仓的出口是 `packages/ui/src/host/primitives.ts`（有意耦合），改一处即可。
  真正的硬删除是 `rankByName`：0.3.0 里这个导出没了，也没有替代品。
- 每个 slot 组件新增必填的 `useTheme` 标准 prop，另有 `useMediaQuery` / `useMobile` /
  `useDocumentPortal` / `useDocumentViewport`；只有手工构造完整 slot props 的测试要补。
- `contextMenu.button` 与 `conversation.hero.brand.mark` 不再收 `className`，
  菜单按钮改收 `size`；list slot 的输出被包进行根，`hoc` 层转发的 children 也进了 DOM 元素，
  直接子元素选择器会失配。
- 聊天节点 renderer 改用节点槽位的 `usePresentation`，`PresentationInjected` 类型删除。
- `conversation.session.panel.indicator` 插槽已移除，`ctx.sessionActivities` 也改名成
  `ctx.sessionPanelActivities`，靠它做角标的要改成活动来源。

本仓客户端代码**没有**用到上面前四条之外的那几个 API（`settings.general.item`、
`sessionActivities`、`PresentationInjected`、`ConversationFocus`、`contextMenu.button`、
`brand.mark` 全部 grep 无命中），所以客户端要改的只有 React 19 声明、`rankByName`、
`state.current` 可空这三处。

## 6. NixOS 侧：声明式打包的插件

`home/ai/dsh/plugins.nix` 挂了 8 个外部 bundle，全部从 npm tarball 打包。

| 插件 | 当前版本 | 上游最新 | 结论 |
| --- | --- | --- | --- |
| `@kabxx/dsh-spinejit` | 0.1.4-kabxx.3 | 0.1.4-kabxx.4 | **不可用**。`dist/*.js` 里是 ESM 静态导入 `pluginRecordOf` / `appendPluginRecord` from `@deepseek-ai/dsh-session`，这两个值在 0.3.0 已搬走，模块加载即抛错；另有 `ctx.tools.schemas(` 与 `prepareContinuable`。peer 范围也封在 `^0.2.x`（最新版同样如此） |
| `@kabxx/dsh-web-netopt` | 0.1.0 | 0.2.0 | **基本不可用（未实测）**。两版 peer 都写死 `>=0.2.2-rc.5 <0.3.0-0`，上游明确还没宣称支持 0.3。它做的是 web 前端静态资源层面的压缩/ETag，和前端产物结构强相关 |
| `dsh-mobile` | 0.8.16 | 0.9.17 | **可能可用**。0.8.16 已经按 0.2.3-alpha.2 的改法适配：连接准入同时探测 `admit` 与旧的 `requestRejection`，页面走 `webserver/entry-url` 事件。但它引用的 `settings.general.item` 选择器与 `modelCatalog` 仍需按 0.3.0 实测 |
| `@kabxx/dsh-btw` | 0.1.1 | 0.1.3 | 未发现被删的符号；风险在 React 19 运行时与 slot props，需加载验证 |
| `@kabxx/dsh-chat-render-opt` | 0.1.0 | 0.2.0 | 同上 |
| `@kabxx/dsh-session-delete` | 0.1.4 | 0.1.4 | 同上。它的客户端代码裸导入 `@deepseek-ai/dsh-client-ui-primitives`，要确认浏览器模块表仍按包名解析（否则需上游改 `/client`） |
| `@kabxx/dsh-session-move` | 0.1.2 | 0.1.2 | 未发现被删符号，需加载验证 |
| `@kabxx/dsh-message-revision` | 0.1.1 | 0.1.1 | 未发现被删符号，需加载验证 |

另外三项基建检查：

- `home/ai/dsh/plugins.nix` 引用的官方行 `@deepseek-ai/dsh-experimental-forge-bundle`、
  `dsh-experimental-inspector-profile`、`dsh-experimental-session-titles-bundle`
  在 0.3.0 都还在。
- `home/ai/dsh/mcp.patch.yml` 用的 `@deepseek-ai/dsh-mcp-client` 仍在。
- 本仓 24 个被挂载的本地包里，15 个需要改代码，9 个干净
  （`blackboard`、`auto-continue`、`task-anchor`、`recursive-skills`、`bwrap-compositor`、
  `remote-exec`、`rtk-rewrite`、`search-integrator`、`toolchain-access`）。

## 7. remote_exec 还有没有必要

先纠正一个前提：内置的 SSH 能力**不是**多一个远端命令工具，而是把会话的工具执行整体搬到远端。

`@deepseek-ai/dsh-client-ui-exec-host` 这个 bundle 会插四行：`exec-host`（注册表）、
`exec-host-ssh-config`（按 `~/.ssh/config` 里每个具体 `Host` 别名注册一台主机）、
`tool-exec-host`（会话选择与工具路由）、`client-ui-exec-host`（新建会话的选项与会话面板行）。
选中远端的会话里，`read` / `write` / `edit` / `bash` / PTC 的 `run_code` 都在那台机器上跑，
文件树、终端、diff 仍留在本机。目标机不需要预装 Node：提供方会装受管理的运行时与执行守护进程。

两者不是替代关系：

| 能力 | `remote_exec` | `exec-host-ssh` | 差异影响 |
| --- | --- | --- | --- |
| 执行位置 | 固定 SSH 主机上的固定 Docker 容器 | SSH 主机本身 | 我们的 target 是 `docker-ial-pangyg` 容器，内置没有容器这一层 |
| 选择粒度 | 每次调用选 target + 容器内 cwd | 会话级选主机（默认 switch；也支持 parameter / prefix 风格） | 一次性动作 vs 整个会话换机器 |
| shell 与环境 | login fish + `direnv allow` / `direnv export fish`，失败即 `env-error` 且不启动命令 | 目标机登录 shell，无 direnv 初始化语义 | 我们在容器里靠 direnv 拿 nix 环境，内置给不了 |
| 文件读写 | 不给模型远端文件工具 | 给，且是本机沙箱语义的延伸 | 内置更强 |
| 输出预算 | 有，附 spill 取回 | 有 `maxOutputBytes`（helper 输出与 stderr） | 相近 |
| 审批 | 按 target 的会话级审批 | 走宿主既有审批与主机密钥确认 | 语义不同 |
| 失败语义 | 绝不回落宿主 shell；超时/取消报 `*-unknown` 并提示别盲重跑 | 工具调用失败按宿主错误码 | 我们的约定更严 |
| 远端依赖 | docker、fish、direnv | Node 运行时（受管理下载或复用已有）、ripgrep、curl/tar/sha256sum | 目标机在跳板机后，首次要下几十 MB 级的 Node 发行包（未实测具体体积） |

**建议**：保留 `remote_exec`，不要用内置执行主机替换它。理由有三条：

1. 它解决的是“在受控容器里跑一条 fish 命令”，内置解决的是“这台会话在另一台机器上工作”。
   容器 + direnv + 每次调用选 cwd 这三样，内置都表达不了。
2. 内置会在目标机装 Node 守护进程。跳板机有“单 IP 5 小时 500 MB”的限制，
   一次性几十 MB 可以接受，但它把“只想跑一条命令”变成“往远端落一个运行时”，
   与现在的控制面思路相反。
3. 反过来，如果哪天想要“整个会话在 lab 机器上干活”（读远端文件、远端 `bash`、远端子代理），
   内置是唯一选择，`remote_exec` 给不了。两者应该并存。

**前提会反转的情况**：如果我们的远端工作实际上从不需要 Docker 容器这一层，
也不需要 direnv 初始化，那内置可以直接取代 `remote_exec`，且体验更好（有远端文件工具）。

**保留 `remote_exec` 要补的一处**：0.3.0 的 `ToolDefinition` 新增可选 `host` 字段，
含义是“这个工具的 `execute` 和哪台机器有关”。省略它等于声明“只在本机跑”，
而一个选定了远端执行主机的会话调用它会在策略之前就失败为 `HOST_UNSUPPORTED`。
`remote_exec` 自己做 ssh，与调用方所在的主机无关，必须声明 `host: 'independent'`。
这条类型检查抓不到（字段可选），只能在启用执行主机之后暴露。

同一条也适用于本仓其他工具：`handoff`、`blackboard`、`task-anchor`、`plan-usage` 等
都只在本机生效，一旦启用内置执行主机，都要逐个声明 `host: 'independent'`
（或按需要 `'bound'`）。这也是一笔隐性成本，计入“要不要启用 exec-host”的决策。

## 8. 建议的推进顺序

分五步，前两步不依赖上游。

1. **基建先行**：升 `nodejs-official` 到 ≥24.22.3；`nix flake update llm-agents` 拿 0.3.0-rc.2；
   核对 `substituteInPlace` 三个目标；重启后跑一次空会话与一次带 MCP 的会话。
   这一步不改本仓代码，可以先验证“0.3.0 能不能跑起来”。
2. **本仓契约迁移**：按 §3 的五组契约改代码。建议顺序是先 `Session` 类搬家与
   `requestRejection`（9 个包，机械），再工具注册表（3 个包，逻辑改动最大），
   最后模型目录（3 个包，牵着 Remote 命名空间）。每步跑 `pnpm typecheck` + `pnpm check:client`。
3. **客户端收尾**：React 19 声明、`ui` 的 `/client` 子路径、slot 标准 prop、
   逐个浏览器半的加载验收。用 `pnpm shot` 对比改造前后的页面。
4. **外部插件**：`spinejit` 与 `web-netopt` 只能等上游（或自己打补丁 fork）；
   升级 `mobile` 到 0.9.x、`btw` 到 0.1.3、`chat-render-opt` 到 0.2.0 后逐个加载验证。
5. **`exec-host` 另开一轮决策**：先只做 `remote_exec` 的 `host: 'independent'`，
   不启用任何执行主机；等 0.3.0 稳定跑一段时间，再评估要不要在某个 preset 里试一台机器。

## 9. 复现方法

审计副本与产物留在 `/tmp/dsh030/`（本机 `/tmp` 是会话临时区，重启即失效）：

```sh
rsync -a --exclude node_modules --exclude .jj --exclude lib \
  --exclude storybook-static --exclude .tmp ~/Projects/dsh-extensions/ /tmp/dsh030/audit/
cd /tmp/dsh030/audit
sed -i 's/0\.2\.2-rc\.5/0.3.0-rc.4/g' pnpm-workspace.yaml
# cordis 4.2.1 / schemastery 3.20.1 / react 19.3.1 / @types/react ~19.3.4
pnpm install --ignore-scripts --no-frozen-lockfile --store-dir /tmp/pnpm-store
# 先构建各包宿主半，让 workspace 依赖的类型声明可解析
for p in packages/*/; do (cd "$p" && tsdown >/dev/null 2>&1); done
for p in packages/*/; do (cd "$p" && tsc -p tsconfig.json --noEmit); done
```

两份原始输出：`/tmp/dsh030/typecheck-0.3.0.txt`（React 18 类型）与
`/tmp/dsh030/tc2.txt` / `tc-react19.txt`（React 19 类型）。官方 0.3.0 的升级指南在
`/tmp/dsh030/dsh/docs/upgrade-guide/`，本次只用到 `v0.2.3-alpha.*` 与 `v0.3.0-*`
（`v0.2.2-rc.5` 及更早的已经在跑，不需要再迁移）。
