# AGENTS.md

dsh-extensions —— out-of-tree DeepSeek Harness 插件 bundle 集。每个 `packages/*` 是一个可独立安装的 bundle（内含 Cordis plugin）；各包细节读其 README。

## 命令

前置：Node ≥ 24（开发与 CI）、pnpm ≥ 10、`dsh` CLI。产物目标仍是 Node 20。

```sh
pnpm install        # 各包 prepare 自动完成首次构建
pnpm build          # 宿主 tsdown → lib/index.js；客户端 Vite → lib/client.js
pnpm typecheck      # 各包 tsc --noEmit（含 src/client 的 DOM/JSX 检查）
pnpm check          # 旧聚合：typecheck + build + client 产物检查
pnpm check:quality  # 全部门禁（迭代期用 --only=format,comments,lint,types,smoke,tests 快速收敛；改提示词或用户可见文案必须带上 smoke，交付前跑全量）
pnpm check:smoke    # 可无人值守的 smoke（数量与被排除项由脚本打印）
pnpm shot <story>   # 截 storybook 静态页到 .tmp/shots/（客户端观感验收，如 `pnpm shot handoff-picker--summary --theme light`）
pnpm clean
```

只重建一个包用 `pnpm -C packages/<name> run build`（快，不动别人）；`pnpm --filter <pkg> run build` 会触发整仓 `prepare`。

其余脚本（lint / format / fallow / comments / client / pack / storybook 等）及其参数以 `package.json` 的 `scripts` 为准，本文件不再重复维护。

质量门禁的职责划分、类型感知覆盖方式与已批准的例外清单一律以
[docs/decisions/quality-gates.md](docs/decisions/quality-gates.md) 为准；**降级任何规则、扩大 ignore、加内联豁免
都要先改那份文档并获用户批准**，不要直接改配置。扫描数据见
[docs/decisions/quality-scan-baseline.md](docs/decisions/quality-scan-baseline.md)。

修改源码、测试、脚本或配置中的注释前，先读 [源码注释规则](docs/decisions/comment-policy.md)；完成后运行 `pnpm check:comments`。规则只适用于本仓库，存量注释同样受约束。

`pnpm-workspace.yaml` 的 `nodeLinker: hoisted` 是刻意的：本机 pnpm 12 的 isolated store 曾对带 peer 的 `@deepseek-ai/*` 生成悬空链接。勿改回。

## 两种加载方式

开发 overlay（不安装，立即生效）：

```sh
pnpm build
dsh --profile web --patch $PWD/packages/<name>/dev.patch.yml --no-open --port <端口>
```

- patch 内路径必须是绝对路径；重新构建后重启 dsh 进程才生效。
- `--patch` 是全局旗标，配 `--profile` 用；`web` 子命令不接受它。

安装循环（作为 bundle 装进 profile）：

```sh
pnpm build    # add 不会触发构建，先本地构建
dsh plugin --profile <profile> add ./packages/<name>
dsh --profile <profile> --dump-config   # 应出现 "# == dsh-<name>" 层
```

插件按 profile 安装，多个 profile 需分别 `add`。`dsh plugin` 本质是在 profile 目录里转发 pnpm 并对账 `dsh.profile.bundles`。

判断“运行时到底加载了什么”，不要读 `~/.dsh/profiles/<name>`：那里只是源，本仓的包通常不在其中。
运行时 profile 是 `/run/user/<uid>/dsh/profile-<hash>/`，以 `cordis_inspect_query`
（`platform=host`、`provider=Config`、`method=listConfigs`）读到的实时投影为准——它同时给出每行的
`patchId`、包名、schema 状态与投影出的 Config。不要用 `listService` 静态服务目录判断第三方插件是否加载（也避免无参列目录，防止 ~60KB 输出触发 spill）。加载层由 NixOS 声明式管理；运行中的 host 也可以经
Plugin Manager 启停或升级插件，但**改仓库里的 `*.patch.yml` 不会热生效**，要重启 dsh。

## 宿主边界（dsh 归 nix 管）

dsh 本体与 `$DSH_HOME`（`~/.dsh` 下 profiles、patch 层、bin 等运行时配置）由用户的 nix configuration 声明式管理。宿主侧的行为问题（沙箱、profile 组合、全局 patch……）一律产出计划文档交用户落进 flake（例：[docs/plans/dsh-sandbox-ssh-fix.md](docs/plans/dsh-sandbox-ssh-fix.md)），不改 `~/.dsh`、不为此申请提权；上面安装循环里的 `dsh plugin add` 等命令也由用户执行，agent 负责构建 bundle 并给出命令。

需要真实宿主加载新构建的验收（M1 类）之前，先按 [docs/decisions/host-restart-acceptance.md](docs/decisions/host-restart-acceptance.md) 确认重启由谁做、怎么确认加载的是新构建；端口有响应不能当作已重启的证据。

## 关键概念

- **plugin**：导出 `apply(ctx, config)` 的 ESM，可附 `name` / `inject` / `Config`（Schemastery schema，加载期校验并填默认值）。
- **bundle**：带 `dsh.bundle` 声明的 npm 包 = 一层配置；`cordis.patch.yml` 的行以 `id` + `name`（npm 包名）表示。
- **profile**：`$DSH_HOME/profiles/<name>` 下的可启动组合。层序：bundles → profile 自身 patch → 用户层 patch → `--patch` overlays。后层按 id 覆盖前层，且 config 整体替换而非深合并——覆盖一行必须重述它需要的所有键。
- **双半插件**：`package.json` 的 `dsh.client`（`platform` + `inject` 依赖图）声明浏览器半插件，代码经 `exports["./client"]` 装载；宿主半插件走 `lib/index.js`。两侧经 Typed Client Remote wire（`ctx.remote.*`）或插件自有 webServer 前缀路由通信。
  浏览器半的源码在 `src/client/index.tsx`，由 Vite 构建成 `lib/client.js`：Vite 负责 TSX、组件打包与 Tailwind，`tooling/client` 把它包成 DSH 的 `window.__ModuleLoader__.load({ id, factory })`，并把抽取出的 CSS 内联进 factory（loader 会在插件卸载/HMR 时清理这个 `<style data-plugin>`）。只把 `react` / `react/jsx-runtime` / `react-dom` / `react-dom/client` 留给宿主平台表，Base UI 等第三方依赖全部打进 bundle；唯一例外是钉版的 `@deepseek-ai/dsh-client-ui-primitives`（经 `@dsh-extensions/ui/host` 使用），必须在 `dsh.client.external` 精确声明。`exports["./client"]` 指向 `./lib/client.js`；`pnpm check` 的 `scripts/check-client.mjs` 校验产物包装、注册 id、外部请求、样式内联，并实际 materialize factory、执行 `apply`、渲染每个注册的 slot 组件。
- **投影值**：`projections.values.<key>` 是投影声明的**扁平值**（如 `title` 就是 `string | null`），不是日志事件对象；怀疑形状时先读 `dsh-session-projection` 与提供方包的 `SessionProjectionMap` 声明。
- **凭据**：秘密只存 `ctx.credentials`（`<scope>/<id>`），`modifyRecord` 的独占写窗口即跨进程刷新锁；settings 只有引用。
- **settings（0.2 模型）**：无自定义配置节——`ctx.settings` 自动把每个在挂插件行的 `Config` schema 投影成表单，namespace ≡ profile 行 id；编辑写入即改行 config。volatile 字段（`.volatile()`）热生效不重挂（通过 `Volatile.get()` 读活值、监听 `loader/volatile-update`），非 volatile 字段编辑则重挂插件行。LLM 目录的 `settingsNs` 填行 id、`settingsPath` 填行 config 内的路径。
- service（`ctx.llm` / `ctx.settings` / `ctx.authorization` / `ctx.credentials` / `ctx.logger` 等）由宿主提供；`inject` 列表让 `apply` 等到 service 就绪才执行，`ctx.inject([...], fn)` 等运行期才出现的 service。

## 客户端纪律（移动端）

移动端方案是 [dsh-mobile](https://github.com/saya-ch/dsh-mobile)（社区插件，Android App/手机浏览器，网关已验证 0.2.0-rc.2）：其移动页仍由 DSH 加载同一批 web 客户端插件，移动层只做布局与连接适配；不装它时手机浏览器开的也是同一 web app。浏览器半插件（见上「双半插件」）按此写：

- **挂载只走 slot**：UI 经 `ctx.slots.register` / `ctx.slots.inject`（contribution slot）进宿主界面；不 patch Desktop DOM（`querySelector` / `MutationObserver` / 改 `document.*`）——手机端没有对应结构，slot 是唯一稳定挂载点。
- **通信只走双通道**：`ctx.remote.*`，或本包 `webServer.register` 前缀路由 + client 侧相对路径 fetch（`/dsh-<name>/…`）。不硬编码回环连接（`new WebSocket("ws://localhost:…")`、`fetch("http://127.0.0.1:…/api")`）——手机上 localhost 指向手机自身，且绕过 connection/授权层。
- **触摸优先**：交互绑 `onClick`；hover（`onMouseEnter`）、`onMouseDown` 背景关闭、键盘快捷键、`autoFocus` 只作桌面增强（`pointer: coarse` 退避），须有点按兜底。宽度用 `min(<px>, <vw>)` 自适应，可点目标 ≥ 44px。
- **可访问名称**：控件的可访问名称必须包含它显示的可见文字（`aria-label` 不得覆盖可见文案），状态用 `aria-pressed` / `aria-checked` 表达；`packages/handoff/test/a11y.test.mjs` 是本仓在这条上的现成检查样式。
- **dsh-mobile 网关边界**：网关以同源代理普通插件路由（GET/HEAD/POST/PUT/PATCH/DELETE，配对 Session + CSRF），相对路径 fetch 原样穿透；回环端口（如 OAuth `localhost:1455` 回跳）**不在代理范围**——登录类流程取舍为「电脑端登录、手机端消费状态」；第三方 WebSocket 路径默认拦截、只能在诊断页按精确路径放行（不支持前缀/查询串），client 侧不建自有 WS。

## 共享 UI 与构建

- [`packages/config`](packages/config/) 是 Host 侧共享外部配置库（私有 workspace 包，构建时打进各插件）：负责 `$DSH_HOME` 路径解析、YAML 读取、插件 validator、fail-closed 状态、可选 watch 与只读 `…/config-status` 路由。当前使用方是 crew 与 more-providers，两者都热加载（more-providers 重载后经 `llm/adapters-updated` 让模型选择器就地刷新）。业务 schema 仍留在各插件。
- [`packages/i18n`](packages/i18n/) 是私有 workspace 包（直接导出源码，不单独构建）：在宿主 `ctx.locale` 之上提供 `defineMessages`（zh/en 同键，少一种语言编译期报错）与 `registerMessages`（一次注册并返回带键类型的 `t`）。客户端明文收进各插件的 `messages.ts`，语言状态与设置页的语言行仍归宿主 `ctx.locale`。
- [`packages/ui`](packages/ui/) 是私有 workspace 包（不单独安装/启用）：shadcn 组合 API + Base UI 原语 + Tailwind CSS v4，颜色只映射公开的 `--dsw-alias-*` token。各插件构建时把用到的组件打进自己的 `lib/client.js`。
- `tooling/host` 是共享 tsdown 预设；`tooling/client` 是共享 Vite→DSH factory 构建（含样式内联）。包内配置只写入口与真实差异。
- `packages/ui/src/host/` 是有意接受的宿主耦合：把钉版 `@deepseek-ai/dsh-client-ui-primitives` 作为 `@dsh-extensions/ui/host` 子路径导出（不进 barrel），供需要原生控件观感的插件复用；`MenuPanel`（`@dsh-extensions/ui/host/menu-panel`）封装宿主 `MenuSurface` 的锚定卡片骨架——卡片不滚、只滚内部 `.dshx-menu-panel-viewport`，避免 material 背景随内容滚走；它随宿主 release 精确钉版，升级 dsh 时核对组件类型/样式/行为，见 [docs/decisions/migrations/client-ui-migration.md](docs/decisions/migrations/client-ui-migration.md)。宿主 `Menu` 会自带一个 `aria-hidden` 的 `data-menu-backing` 装饰节点到 body（已批准的窄例外，关闭即移除）；业务代码仍不得向 body 挂载。
- 版本集中在 `pnpm-workspace.yaml` 的 `catalog:`；包仍声明自己的真实 dev/peer/runtime 依赖。React 对齐宿主 18.3.1。新增客户端按 [packages/ui/README.md](packages/ui/README.md) 的三行 `styles.css` 与 `Root`/`dshx:` 规则写；本次迁移的范围、验证与未验证项见 [docs/decisions/migrations/client-ui-migration.md](docs/decisions/migrations/client-ui-migration.md)。

## 新增插件

1. 参考 `packages/plan-usage` 的双半包骨架新建 `packages/<name>`，复制 manifest、patch 与构建配置；源码按本插件职责编写。
2. 改 `package.json`：`name`（`dsh-<name>`）、`description`；consumed services 进 `peerDependencies` + `devDependencies`，仅宿主侧用不到的 runtime 依赖进 `dependencies`。
3. 改 `cordis.patch.yml`（行的 `id` 与 `name` 换成新包名）和 `dev.patch.yml`（绝对路径）。
4. 改 `src/`；不需要浏览器 UI 就删掉 `src/client/`、`vite.client.config.ts`、`tsconfig.client.json`、`dsh.client` 声明与 `exports["./client"]`。
5. `pnpm install && pnpm check` 通过，并按上面任一方式验证：Web 里出现对应命令 / 设置分区 / provider。

## 版本钉版

`@deepseek-ai/*` 的 devDependencies 经 catalog 钉本机 dsh 内置的精确版本（dsh 0.2.2-rc.5：cordis 4.1.0 / schemastery 3.19.0 / dsh-* 0.2.2-rc.5；`dsh-storage-domain` 用到 zod 4.6.6，handoff / session-write-access / triggers 同步钉同一版本），使类型检查与宿主运行时一致。schemastery 3.18.4 起类型把 volatile 模式编进 schema 泛型，**不要给 `Config` 写 `Schema<Config>` 注解**——声明 `interface Config`（volatile 字段用 `Volatile<T>`，见 dsh-llm-pi-ai 或本仓 auto-permit/settings.ts 的写法），让 `const Config = Schema.object({...})` 自行推断，loader 才能对上 `static Config`/`Config` 导出的形状。需要 `webServer` 的包（`ctx.inject(['webServer'], …)` 前缀路由）把 `@deepseek-ai/dsh-host-webserver` 同时放进 peer 与 dev——宿主没有 `@deepseek-ai/dsh-web-server` 这个包，按错名装会解析失败。`peerDependencies` 保持宽松，交给安装方解析。升级 dsh 后同步核对这些钉版；API 演进（如 `CallId` → `ToolCallId`、0.2 删掉 `ctx.settings.installSection`、0.2.2 的 `subagents.startActivation` / `sessionQuery.readSession` / `agent.model.current()` / `workspaceWritableRoots`）正是靠钉版类型检查暴露的——契约变更与验证记录见 [docs/decisions/migrations/dsh-0.2.2-rc.5-migration.md](docs/decisions/migrations/dsh-0.2.2-rc.5-migration.md)。

## 委派（多 agent）

- 跨文件改动（一次动 3 个以上文件，或需要通读整份契约/大段源码）默认由 lead 自己做；worker 只接单文件、单测试类或资料查找任务。
- 给 worker 的任务描述只给关键接口与验收点，不要求它通读契约——2026-12-08 Loop 6 的三个 execute worker 里两个上下文耗尽、零产出。
- 共享文件按写域拆开，同一文件同一时间只让一个 agent 写；跨文件接缝（接口类型）先由 lead 落定再并行。
- 评审 subagent 的 prompt 要钉死被审范围（`jj diff -r a..b` 的 change id）与相关文件清单，并明说不要全仓探索——评审者的上下文也会耗尽。
- route 报不可用（如 coding-plan 窗口耗尽）时换 `execute` 顶，不要对同一个 route 反复重试。
- 给别的 agent 传 jj change id 时从 `jj log` 输出复制，不要手打；打错一次就白丢一轮评审。

## 参考

- [官方插件开发文档](https://deepseek-harness.github.io/deepseek-harness/en/develop/basic/)（最小形态 / tool / config / 打包安装 / Cordis tutorial）
- [auto-env 调研文档](docs/archive/research/dsh-session-direnv.md)
- 端到端验收模板（真实 boot）：[packages/auto-continue/scripts/smoke-failover-e2e.mjs](packages/auto-continue/scripts/smoke-failover-e2e.mjs)——隔离 `DSH_HOME` + 假 provider 插件 + `dsh headless`；同目录 `smoke-*.mjs` 由 `check:smoke` 自动执行。
