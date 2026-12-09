# dsh-acp-provider

把实现 Agent Client Protocol 的本地可执行文件接入 DSH，作为独占 preset 的模型后端。双半插件：Host 半依赖 `dsh-preset-kit`、模型服务、会话投影和持久化 `storageDomain`；浏览器半只把 ACP 工具调用投影成宿主原版工具行，没有自有 React 组件或 CSS。不安装、不登录或更新任何外部程序。

`config: {}` 注册内置后端：`antigravity`（`agy acp`，preset `acp`）与 `qoder`（`qodercli --acp`，preset `acp-qoder`）默认启用，但只有 PATH 中能找到对应可执行文件时才注册；显式配置 `backends.<id>`（`enabled !== false`）时无条件注册，`enabled: false` 关闭。preset 默认挂载 `@deepseek-ai/dsh-skill-filesystem`（提供 depth 1 一级技能与项目根技能），`skills.enabled: false` 关闭，`skills.customSkillDirs` 透传为插件的 `customSkillDirs` 配置；不挂载 `@deepseek-ai/dsh-tool-skill`。进程不会在插件挂载时启动；首次读取模型目录或调用模型才启动后端进程。使用者自行在隔离环境配置可执行文件和登录态。首次空白会话使用账号目录公布的默认模型；已经选择的模型不会被覆盖。目录探测使用临时 ACP 会话，不写入 DSH 会话映射。

```yaml
backends:
  antigravity:
    maxActiveSessions: 7
    idleShutdownMs: 600000
    handoffDefaultPreset: personal
```

两个内置后端都按 PATH 探测自动启用，不需要额外配置。下面两种写法分别用于强制启用（显式条目不再做 PATH 探测，`antigravity` 同理）与关闭：

```yaml
backends:
  qoder:
    command: /opt/qodercli/bin/qodercli
```

```yaml
backends:
  qoder:
    enabled: false
```

显式 `backends.<id>` 出现即按内置默认值补全该后端（`antigravity` → `command: 'agy'`、`args: ['acp']`、`displayName: 'Antigravity'`、`presetId: 'acp'`；`qoder` → `command: 'qodercli'`、`args: ['--acp']`、`displayName: 'Qoder'`、`presetId: 'acp-qoder'`），用户显式提供的字段覆盖默认值；未配置时按 PATH 探测结果自动注册（只读 PATH 与可执行位，不启动子进程），探测不到会在 `dsh-acp-provider` logger 留一行 info。`backends.antigravity.enabled: false` 关闭内置后端。其他条目必须给出 `command`，`args` 是逐项传递的参数，不按 shell 字符串解释。外部 Host 插件也可 `await ctx.acpProvider.registerBackend({ id, displayName, command, args })`；默认的 provider 和 preset 均为 `acp-<id>`，`presetId` 可单独指定。返回的函数可提前注销；调用方 fiber 卸载也会释放注册和进程。方言的可选接口是 `spawnArgs(baseArgs, append)`（改写子进程参数，Qoder 仅在追加文本非空时加 `['--append-system-prompt', <文本>]`）、`modeFor(preset)`（DSH 权限档位到后端模式的映射）、`sessionNewMeta(append)`（返回 `_meta` 的值）、`parseCatalog(sessionNew, probe)`、`extractApproval(params)`（提取外部命令审批证据）和 `toolName(wire)`（从原始 wire 兜底提取工具名，Qoder 读 `_meta.qoder.toolName`）。

每个后端复用一个进程。会话映射写入独立物理存储域 `acp_provider`（DSH 域名不接受连字符）。驱逐空闲会话不删除持久映射，`idleShutdownMs: 0` 禁用空闲进程退出。恢复失败会中止请求并提示另开会话，不会偷偷新建。DSH fork 使用自己的会话标识，不会接管父会话。模型只接收新增的用户内容；内部工具调用写入独立的插件记录，不进入回复正文（见下文「工具调用卡片」）。

**目录缓存。** 最近一次探测到的 `AcpCatalog` 另存独立物理存储域 `acp_provider_catalog`（`version: 1`，`per-record` 布局，坏记录 `backup-and-skip`），键是 `(backendId, command, args)` 的 SHA-256；不改动 `acp_provider` v1 的版本号与表结构。子进程未启动时 `catalog()` 先读持久缓存，命中就直接返回，不拉起任何子进程、不设 TTL 后台刷新；缓存未命中或真实建连（`openSession`）时用实时 `session/new` 探测并回写。改 `command` 或 `args` 自然落到新键而重新探测；`systemPromptAppend` 不参与键，因此只改提示词追加文本不会失效缓存。缓存读写失败只留一行 warn，不影响目录返回。

**通用后端按能力接入。** 只使用该会话实际公布的模型、强度和模式；没有对应的思考强度就不展示。能列出模型不等于能执行对话：后端若不能表示并确认会话要求的权限模式，会在发送用户文本前报不兼容，不会猜测参数或降级到无权限约束的执行。

**目录探测与思考强度。** `parseCatalog(sessionNew, probe)` 拿到的 `probe.setModel(modelId)` 复用当前会话的配置控件并返回更新后的 wire 配置，因此探测既不会与远端会话状态漂移，也不需要发送 `session/prompt`。Qoder 只在切到具体模型后才下发 `thought_level`（`reasoning_effort`，`none`…`max`）：方言在目录探测时对没有强度的模型逐个切换，读出档位与默认值，并把默认模型的默认强度提升为目录默认；没有 `probe` 时不虚构强度。Qoder 方言会滤掉 `id === 'none'` 这一档：`qodercli 1.1.105` 会宣告它，但发给 `smodel`（`generation.reasoning.enabled = false`）会被上游直接返回 HTTP 400，切到 `low` 即正常。默认强度是 `none` 时回退为过滤后的首档，过滤后为空则整个模型和目录都不带 `efforts` / `defaultEffort`，不展示空列表。

**图片与文件输入。** `initialize` 返回的 `agentCapabilities.promptCapabilities` 决定模型目录的 `inputModalities`（`listModels` 与 `resolveModel`）；`capabilities.image: true|false` 显式覆写协商结果，两者皆未声明时默认仅文本。图片按 `2048px` 长边、单图 `10 MB` 的预算规范化后以 base64 `image` 块内联发送，句柄文本（`requestImageHandleText` / `offloadedImageText`）先行；后端不支持图片时退化为 `textOnlyImageText` 占位，绝不静默丢图——后端支持图片而宿主未挂载附件服务时直接抛 `UNSUPPORTED_CONTENT`。文件以 `resource_link`（`file://` 宿主机只读路径）+ `fileHandleText` 句柄透传，拿不到宿主机路径时降级为无路径句柄；不做正文自动内联。纯图片或纯文件（无文字）消息照常触发 `session/prompt`。

**流式文档链接与 Context 占比。** 回复正文里的 Markdown 链接目标若是 `file:///abs/path#L10-L20`，Host 在 `text-delta` 流中就地改写为 `/abs/path#L10-L20`（尖括号写法 `](<file:///...)` 同样处理），点击即由宿主原版文件链接打开侧边栏并定位行号。改写跟踪围栏代码块（`` ``` `` / `~~~`、info string，以及引用块与列表里的嵌套围栏）、行内反引号与缩进代码块状态，代码里的示例、`http(s)://` 与带主机名的 `file://host/...` 原样透传；目标被切在两个 chunk 边界时进有界尾缓冲，在块结束或流结束时完整刷出，不丢字也不重复。多步工具回合里后端 `usage_update.used` 与 `promptResult.usage` 常常不一致：累计 prompt 侧（`inputTokens + cacheRead + cacheWrite`）大于 `used` 时，上抛给 DSH 的用量收口为 `inputTokens: used`、`totalTokens: used + outputTokens`，省略多步累计的 `cacheReadTokens` / `cacheWriteTokens`（不按比例伪造缓存拆分），并只在 `reasoningTokens <= outputTokens` 时保留思考用量，因此始终满足 `dsh-token-meter` 的恒等校验，Context 占比反映真实窗口占用；未收到 `used` 或累计未超限时保持原映射，`promptResult.usage` 缺省而收到 `used` 时补发 `{ inputTokens: used, outputTokens: 0, totalTokens: used }`。

**权限边界：**DSH 三个权限档位经后端方言映射为 ACP 模式。没有 `modeFor` 的方言（含 Antigravity）走默认映射，Qoder 使用它宣告的五档模式；映射结果仍由 `SessionControls` 对照后端宣告列表 fail-closed 校验，后端不支持就报 `UNSUPPORTED_OPTION`。

| DSH 权限档位 | Antigravity | Qoder |
| --- | --- | --- |
| `read-only` | `plan` | `dontAsk` |
| `workspace-write` | `default` | `acceptEdits` |
| `danger-full-access` | `auto` | `yolo` |

ACP 审批在活跃回合内交给 DSH 原生审批，`cmd-permit` 与 `auto-permit` 可以复用命令证据。审批服务不可用时拒绝或取消。模式是给后端的协议设置，不是操作系统沙箱，无法阻止后端自行执行未上报的操作。只注册可信的程序，并在隔离 Web 实例验收。

**工作区内文件编辑自动放行。** `workspace-write` 下 ACP 的 `session/request_permission` 若为 `edit` / `move`，本插件先用 `ctx.sandboxPolicy.resolve({ session })` 取该会话的文件效应策略——因此 `dsh-session-write-access` 面板与 `write_access_request` 批准的额外目录自动生效——再用 `@deepseek-ai/dsh-sandbox` 的 `workspaceWritableRoots(policy)` 核对目标：`locations[].path` 与 `rawInput` / `args` 的路径字段（`Path` / `path` / `file_path` / `TargetFile` / `sourcePath` / `destinationPath` / `oldPath` / `newPath`）取并集，`move` 必须声明出两个**解析后不同**的端点（同一端点的别名拼写不计，少于两个即退回人工），相对路径按回合 cwd 展开，最近已存在的祖先做 `realpath` 后要求每个目标都落在某个可写根内且路径段不含 `.git`。命中即放行 `allowed-once`、不弹人工卡；越界、`/tmp`、软链逃逸（含悬空软链、`软链/../`、`缺失段/../` 与重复/尾随分隔符等会改变路径解析的拼写）、`.git` 元数据、`delete`（`read` / `search` 见下一段）、缺路径或含 NUL、`read-only`、缺少 `sandboxPolicy`、额外根不可用（`SandboxInvalidRootError`）、`sandboxPolicy.resolve` 抛错，以及任何「已提供但读不出路径」的形状（`locations` 非数组、`rawInput` / `args` 非对象、路径字段为 `null` / 空白 / 非字符串）一律 fail-closed 退回原生审批。相对路径只能在回合 cwd 与活着的 ACP 会话建立时的 cwd 一致时才放行（不一致或查不到会话 cwd 一律退回人工，避免校验目录与实际写入目录漂移）。`.git` 段在**原始拼写**和**解析后路径**上各查一次，因此 `.git` 被软链到普通目录时也不会漏。`execute` 仍走既有的 `cmd-permit` → `auto-permit` → 人工弹窗链路；只读文件与受限搜索由下一段单独判定。ACP 的两个 preset 因此不再设 `features.writeAccessUi: false`，ACP 会话默认显示 `dsh-session-write-access` 的「写入范围」入口。

**安全只读与受限搜索自动放行。** `read-only` 与 `workspace-write` 下，ACP 的 `session/request_permission` 若为 `read` 或 `search`，本插件按目标类型分别判定。**普通文件**只要求字面拼写与 `realpath` 都不命中敏感路径黑名单，因此 `/nix/store`、工作区外隔壁仓库的源码、`node_modules`、`.git/HEAD` 与 `.env.example` / `.env.sample` / `.env.template` 都免弹窗；**目录**型 `read`（如 `list_dir`）与 `search` 还要求解析后按路径段边界落在安全搜索根内——`workspace-write` 下是 `workspaceWritableRoots(policy)`（含 `dsh-session-write-access` 已授目录）加 `/nix/store`、`/usr`，`read-only` 下只有 `realpath(policy.workspaceRoot)` 加同样两个系统根，不含 `additionalWritableRoots`。黑名单大小写不敏感，字面与 `realpath` 各查一次：敏感目录段 `.ssh` / `.gnupg` / `.gpg` / `.aws` / `.kube` / `.docker` / `.dsh` / `.password-store` / `.qoder` / `.gemini`，`$DSH_HOME`（含其真实路径）与任意 `.git/config`、`.config/gh` 连续段，文件名 `.env` 及 `.env.*`（仅放行 `.env.example` / `.env.sample` / `.env.template`）、`.netrc`、`.git-credentials`、`.npmrc`、`.pypirc`、`.gitconfig`、`id_rsa*` / `id_dsa*` / `id_ecdsa*` / `id_ed25519*` 与 `*.pem` / `*.key` / `*.p12` / `*.pfx` / `*.kdbx`，以及 `/proc`、`/sys`、`/dev`、`/etc/shadow`、`/etc/gshadow`、`/etc/sudoers`、`/etc/sudoers.d`、`/run/secrets`。路径取 `locations[].path` 与 `rawInput` / `args` 的 `Path` / `path` / `file_path` / `filePath` / `AbsolutePath` / `TargetFile` / `DirectoryPath` / `SearchPath` / `SearchDirectory` / `dir` / `directory` / `searchPath` / `searchDirectory` 去重并集，任一目标不合格即整体退回人工：不存在、悬空软链、FIFO / 设备 / socket、相对路径遇 `backendCwd !== cwd`、双斜杠或 NUL、空路径、`locations` / `rawInput` / `args` 结构异常、目录型目标越出安全根或同前缀碰撞（`/usr-evil`）、`$HOME` / `/` / `/etc` 或未授权目录的搜索与列目录、`danger-full-access`、缺失 `sandboxPolicy`、工作区根不可解析、额外根不可用（`SandboxInvalidRootError`）与 `sandboxPolicy.resolve` 抛错。命中即写 `source: 'safe-read'` 留痕并放行 `allowed-once`；`node_modules`、其他 `.git/*`（如 `.git/HEAD`）与 `.env.example` 等模板刻意不拦截。

**审批决策留痕。** 外部命令不走 DSH 的 bwrap 沙箱，因此它的审批结论不会体现在工具调用记录里。`CmdPermit` / `AutoPermit` 作出放行或退回后，经 `ctx.get('acpProvider')?.recordApprovalDecision(req, decision)` 这条零包依赖的可选回调上报 `{ source, outcome, via?, category?, reason? }`（`source` 取 `cmd-permit` / `auto-permit` / `workspace-write` / `safe-read`，`outcome` 取 `allowed` / `deferred` / `high-risk` / `container-guard`）；本插件按 `req` 关联的会话与 `toolCallId` 写入有界截断的 `ignorable` 记录 `plugin:acp-provider/approval-decision`。它不改写只读的 `ApprovalRequest`，不进 `deriveMessages()` 与 inbox，因此不会因为留痕触发多余回合；回调缺失或抛错时审批结论不受影响。原生 `bash` 审批不经过这条通道，仍走原有 notice。

**MCP 工具桥：**默认把当前 Agent 作用域的工具通过本地 HTTP 暴露给 ACP。`tools.enabled: false` 关闭桥接，`tools.allow` 限定允许列表，`tools.deny` 追加排除。`bash`、`read`、`write`、`edit`、`glob`、`grep`、`plugin_manager` 和 `spine_*` 始终排除。工具调用仅在活跃回合中执行，会话历史继续用 ACP 自身的进度与回复。后端可用 `tools.serverName` 改 MCP 名称，`tools.warnTokenThreshold` 调整 schema 体量告警（默认 `16000`）。工具结果里的 `image` / `file` 块按输入图片同一预算（长边 `2048px`、单图 `10 MB`）转成 MCP 标准 `ImageContent` 与 `ResourceLink`：图片先给 `requestImageHandleText` 句柄再给字节，`file` 有宿主机路径时产出 `resource_link`（`uri` / `name`）+ `fileHandleText`，没有路径只回句柄文本，不伪造 URI。已 offload 的图片只回占位文本、不读字节；后端未协商图片能力或宿主未挂载附件服务时降级为 text-only 占位；读图失败（损坏、超限）不吞异常，该次工具调用返回 `isError: true`。

在仓库根目录运行 `pnpm --filter dsh-acp-provider test`；构建后运行 `pnpm --filter dsh-acp-provider smoke`。构建同时产出 `lib/index.js`（Host）与 `lib/client.js`（浏览器半，无 CSS）。两者的 ACP 子进程均为本地 fixture，不使用真实账号。编写或修改 adapter 测试时，涉及文件或图片的用例必须先经宿主核心的 `projectFilesToText` / `projectImagesForTextModel` 投影再喂给 adapter，避免跳过真实宿主投影链路。

**零额度真包探针。** 升级 `agy` / `qodercli` 后复核真实 wire 是否仍符合方言假设时，用一次性探针走 `initialize` → `session/new` → `dialect.parseCatalog(sessionNew, probe)` → `session/close`，**不发送 `session/prompt`**，不消耗模型额度；把返回的 `configOptions` 与 `AcpCatalog` 和契约里的样例逐项对一遍。临时用例放 `test/` 用 vitest 跑完即删，不要提交。本仓 agent 沙箱是 workspace-write，`~/.qoder` 只读会让 CLI 报 `EROFS: mkdir ~/.qoder/projects/...`：先把 `~/.qoder` 复制到可写的 HOME 副本（`HOME=/tmp/<dir>`）再跑，用完删除副本。

**工具调用卡片（浏览器半）。** 活跃回合内的 ACP `tool_call` / `tool_call_update` 经 `appendPluginRecord(agent.session, 'plugin:acp-provider/tool-call', record)` 写进会话日志：`ignorable` 插件记录，不进 `deriveMessages()`，不占模型上下文与统计，刷新与 fork 自动保留。Host 按 `toolCallId` 合并快照、丢弃无可见变化的重复心跳，`rawInput`、`output` 与每条 diff 文本按 `16 KiB` 字节上限截断并置 `truncated: true`；工具状态不再拼进 `reasoning-delta`，思考区只留模型自己的思考。

浏览器半用 `@dsh-extensions/ui/host/tool-call-node` 把记录投影成宿主原版 `tool-call` 节点，由 `dsh-client-ui-tool` 的 `ToolCallTree` / `ToolRow` 渲染：`execute` 走 `bash` 行与 `TerminalBlock`，带 diff 的 `edit` 走 `DiffBlock` 与行尾 `+N -M`，`read` 保留可点击的 `file_path`，`search` 映射到 `grep`，其余（MCP、自定义、`think`、`fetch`）落通用行。这些节点不设 `groupTree`，因此自动进入 DSH 原生执行过程折叠区与顶部运行态条。`read` 不合成宿主读结果信封，展开内容仍是 ACP 原始输出。

**审批标记。** 同一个 `ConversationNodeDefinition` 也匹配 `plugin:acp-provider/approval-decision`，把决策排版成一条短标记（`cmd-permit ✓ (pnpm)`、`auto-permit ✓`、`workspace-write ✓`、`safe-read ✓`、`auto-permit ✎ deferred: <理由>`、`auto-permit ⚠ high-risk` / `⚠ container-guard`）追加到对应命令 `ToolRow` 的 `description` 末尾，不新增行。文件与目录类行（`edit` / `move` / `read` / `search`）的副标题由宿主 `ToolRow` 从 `file_path` 派生，没有 `description` 槽位，因此 `workspace-write` 与 `safe-read` 决策只写进会话记录，不在该行显示标记（已知偏差，改共享 `ToolRow` 需单独立项）；只有缺少对应 `tool_call` 记录的兜底行会显示 `workspace-write ✓` / `safe-read ✓`。决策先于 `tool_call` 到达（或记录缺 `toolCallId`）时兜底一条紧凑的宿原版 `ToolResultNode` 行；同 `toolCallId` 的 `tool_call` 后来到达时按节点 id 合并，节点由兜底行原位升级为正常命令行，不会叠成两行。客户端仍然没有自定义组件、没有 CSS。

浏览器半不导入 `@deepseek-ai/dsh-session` 的 `pluginRecordOf`：该包入口带 `node:path`，进不了 Vite 产物。客户端因此按同一条规则自己判 `ignorable === true` 与 `type`，再逐字段收窄 `event.data`；契约只在 `lib/client.js` 里多出这层校验，不请求任何宿主模块。

上游 `@deepseek-ai/dsh-session` 的 README 把 `appendPluginRecord` 说成 DSH 本仓库 `packages/experimental/` 专用，并声明外部插件不应调用（没有任何自动检查能发现外部调用）。本包按 Loop 5 契约采用这条通道：记录不进模型消息、不改统计，事件形状与 `session/event` 推送和刷新重放一致。升级 dsh 时优先复核它是否仍是公开可行的持久化通道，不成立就改用会话投影。

**诊断端点。** 宿主挂载 `webServer` 时本插件注册只读前缀路由 `/dsh-acp-provider`：`GET` / `HEAD /dsh-acp-provider/status` 返回 `{ "backends": [{ "id", "builtin", "command", "presetId", "status" }] }`，`status` 取 `registered` / `skipped` / `disabled`，PATH 探测跳过时附 `reason: "command_not_found_on_path"`；其他方法 `405`，其他子路径 `404`。没有 `webServer` 的空柄运行照常初始化，浏览器半仍无 UI 与 CSS。

**隔离 Web 验收起点：**在同一 `web` profile 同时启用 `dsh-preset-kit` 与 `dsh-acp-provider`，在已登录浏览器打开 `/dsh-preset-kit/snapshot`。默认配置下返回 JSON 且 `presets` 含 `acp`（`exclusive: true`）后，再开始 `agy` 对话与模型菜单验收，可第一时间区分插件依赖未就绪（`404` / `Waiting for dependencies`）与 ACP 后端本身问题；配置 `backends.qoder: { enabled: true }` 后同页应同时出现 `acp-qoder`（`exclusive: true`），Qoder 会话的模型与思考强度菜单只列 `acp-qoder` 的目录。
