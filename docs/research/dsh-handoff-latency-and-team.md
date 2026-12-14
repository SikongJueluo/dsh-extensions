# Handoff 的等待时间和 Agent Team 的委派行为

2026-12-14，基于本仓 [dsh-handoff 0.2.0](../../packages/handoff/package.json#L1-L4)、本机 DSH `0.2.2-rc.5` 和截至北京时间 20:59:32 的本机记录。下文宿主包名相对于该版本安装目录的 `node_modules/@deepseek-ai/`。只保留汇总和时间，不附会话内容、标识或工作区名单。

**交接有两段明显的等待。** 最近 6 次在校验模型之前就要等约 11～12 秒，主要在查各仓库能否创建工作区、有哪些书签。确认后耗时最长的是原会话准备简报。**Team 已有提示词和工具，开关本身不会安排分工。** 任务板、创建成员、联系已有成员是不同操作，应分别统计。

## 一次交接的时间花在哪里

12 月 10 日至 14 日，从已注册工作区匹配到 16 次成功新建会话的交接。取 14 日的 7 次分段统计，单位为秒。每行独立计算中位数。

| 阶段 | 中位数 | 范围 | 包含的工作 |
| --- | ---: | ---: | --- |
| `command/run` → `createdAt` | 11.45 | 4.71～12.30 | 工作区探测、会话列表等，弹卡前必经 |
| `createdAt` → `command/done` | 15.66 | 7.11～32.30 | 选项校验、卡片显示、用户操作及提交，不能全算系统等待 |
| `command/done` → 简报文件最后写入 | 79.68 | 33.64～148.39 | 原会话处理简报指令，含模型请求和工具执行 |
| 简报最后写入 → `spawnedAt` | 0.74 | 0.28～2.81 | 轮询发现完成标记、准备并创建新会话 |
| `command/run` → `spawnedAt` | 100.68 | 61.32～176.69 | 包含用户选择时间，不含新会话首次回复 |

7 次里简报阶段都是最长的一段。简报指令在 `command/done` 后 44～553 毫秒写入原会话的 `user/message`。新会话的 `turn/start` 距 `spawnedAt` 18～38 毫秒。没有浏览器首帧时间，无法从这组事件得到精确弹卡时间。

以 14:45 的交接为例，全程 176.69 秒，其中 148.39 秒在等简报。原模型两次从 `step/start` 到 `assistant/message` 分别用了 53.00 和 94.32 秒，合计 147.32 秒，包含请求、推理和输出。两次都记录了提示词缓存命中，`cacheReadTokens` 分别为 57,600 和 58,112。执行 `bash` 和 `write` 分别约 0.89 秒和 0.01 秒。其他部分样本缺少对应步骤或用量，不能按零耗时或零命中处理。

复核时按交接元数据的 `originSession` 找原会话，取 `createdAt` 之前最近的 `handoff` 命令，用 `commandId` 配对成功的 `command/done`，见宿主 `dsh-commands/src/index.ts:373–425`。检查原会话简报指令、目标会话首条用户消息引用同一份简报，且 `spawnedAt` 前后 4 秒内只能匹配一个新会话文件。以简报修改时间近似写完时间，要求落在命令返回与 `spawnedAt` 之间。样本不覆盖取消、失败或投递到已有会话的情况。

## 为什么最近弹卡慢了

对齐 `command/run` 与 `createdAt`，在用户级系统日志中统计 `dsh-subprocess-*` 启动事件里的 `jj --no-pager --color=never --ignore-working-copy bookmark list -T`。宿主使用临时 scope 管理子进程，见 `dsh-subprocess-local/src/index.ts:210–239` 和 `src/linux-scope.ts:672–717`。

| 交接时间 | 次数 | 校验模型前的等待 | 每次窗口内的书签查询启动数 |
| --- | ---: | ---: | ---: |
| 12 月 10 日 | 2 | 1～4 毫秒 | 0 |
| 12 月 11 日 00:26、00:30 | 2 | 0.67～0.73 秒 | 1 |
| 12 月 11 日 16:36 至 14 日 11:10 | 6 | 3.09～4.71 秒 | 14～16 |
| 12 月 14 日 14:45 至 20:56 | 6 | 10.98～12.30 秒 | 17 |

最近 6 次，第一条书签查询在命令发出后 0.38～0.41 秒启动，第二条要等到 5.98～6.38 秒，最后一条在 8.62～10.54 秒才启动。再过 0.91～3.35 秒才记下 `createdAt`。相邻前后各取一段同等长度的时间作对照，12 段里都没有书签查询。`workspace list` 在对照时段也会出现，不能全归给 Handoff。

仓库历史与这个变化方向一致。12 月 10 日先后增加了投递到已有会话（`lqnnnvlzvqzz`）和新建工作区（`vpkrsoqvoruq`）。12 月 11 日的 `xvtzsmwwxwvo` 把探测范围从原目录扩到其他可用目录。这里的日期是变更记录时间，无法由此确定宿主何时加载了相应版本。

[交接命令](../../packages/handoff/src/command.ts#L1098-L1134)要等所有目录探测结束才取会话列表。结合启动时间，工作区探测很可能占了最近这段等待的大头。系统日志没有 `commandId`，记录的是进程启动时间。无法据此分配每条命令的运行、调度、沙箱准备和退出耗时，也无法单凭多一次书签查询解释 14 日下午的突增。

两个隔离对照进一步限定了结论。

- 在已有沙箱内复用仓库探测函数，按原目录优先、其余并发的顺序检查 21 个目录。两轮各执行 20 次 `workspace list`，其中 3 次返回 255，其余继续执行 17 次 `bookmark list`。总计分别约 138 和 109 毫秒。没有模拟宿主逐条[准备沙箱、启动进程、等待退出](../../packages/jj-workspace/src/process.ts#L65-L145)，也没定位 3 次失败的原因。
- 在独立进程调用本机 `dsh-session-persistence-jsonl` 的 `list`，并发度设为 3，每次列出 2,008 条，三次分别约 561、314、289 毫秒。它只覆盖持久层枚举和读取会话头，未测主进程里的投影、权限过滤与并发负载。见宿主 `dsh-session-persistence-jsonl/src/index.ts:522–563` 和 `dsh-api-session-controller/src/list.ts:145–193,304–324`。

## 打开交接卡前，宿主要等哪些数据

普通 `/handoff <任务>` 先收集数据，再发布选项给浏览器。即使只想在当前目录新建会话，命令也会先为“新建工作区”和“投递已有会话”准备数据。

| 顺序 | 宿主等待的操作 | 影响范围和证据 |
| --- | --- | --- |
| 1 | 查工作区目录是否存在 | 先定位并检查原工作区，再并发检查其他已注册工作区。见 [workspace.ts](../../packages/handoff/src/workspace.ts#L42-L67)。 |
| 2 | 查各目录能否创建工作区及有哪些基线 | 先等原目录，再并发检查其他可用目录，全部返回后才继续。即使带 `--to` 也经过这里。结果只存于本次调用的 `Map`。见 [command.ts](../../packages/handoff/src/command.ts#L1098-L1144) 和 [workspace-create.ts](../../packages/handoff/src/workspace-create.ts#L34-L70)。 |
| 3 | 取已有会话列表 | 有 `sessionController` 就调 `list({})`，取回后才过滤当前会话和子会话，再按时间排序。8 秒时请求取消，实际返回取决于宿主响应取消的时机。宿主读取可见会话摘要及投影，内容全文搜索是另一条路径。见 [delivery.ts](../../packages/handoff/src/delivery.ts#L37-L83) 和宿主 `dsh-api-session-controller/lib/index.js:2816–2895`。 |
| 4 | 读取偏好、预设和必要的模型目录 | 记住的是模型选择。没有 `--model` 且默认选择为显式模型时，即使浏览器在线也要查目录验证。预设策略需要另选路由、无浏览器且开启模型菜单时也可能查询。此处最多等待目录 8 秒，超时仅放弃等待。见 [command.ts](../../packages/handoff/src/command.ts#L1193-L1248)、[preferences.ts](../../packages/handoff/src/preferences.ts#L72-L106) 和 [selection.ts](../../packages/handoff/src/selection.ts#L58-L115)。 |
| 5 | 发布卡片，等浏览器下次轮询 | [命令](../../packages/handoff/src/command.ts#L665-L721)发布后，浏览器按 [1.5 秒间隔](../../packages/handoff/src/client/index.tsx#L20)取待选请求。卡片挂载后[再查一次模型目录](../../packages/handoff/src/client/index.tsx#L384-L410)，与弹卡前的条件查询可能重复。轮询按请求 ID 复用卡片，同一张卡每轮不会重挂。见 [Overlay](../../packages/handoff/src/client/index.tsx#L1430-L1485)。 |

本仓提供 `worktrees.status` 时，阶段 2 会[逐级查找仓库根目录](../../packages/jj-workspace/src/jj.ts#L217-L234)。每个识别成功的 jj 工作区通常顺序执行 `jj --ignore-working-copy workspace list` 和 `jj --ignore-working-copy bookmark list`。有 N 个这样的目录就可能启动 2N 次命令，耗时受当前目录和其他目录中最慢的一项影响。见 [service.ts](../../packages/jj-workspace/src/service.ts#L282-L316)、[projectRootOf](../../packages/jj-workspace/src/jj.ts#L158-L182) 和 [listBookmarks](../../packages/jj-workspace/src/jj.ts#L256-L279)。

## 缓存覆盖到哪里

- Handoff 每次重新做上述工作区和会话查询。宿主会话列表可以增量复用投影。正常带任务的交接不扫描旧简报，只有重试才[按时间倒序读历史记录](../../packages/handoff/src/meta.ts#L211-L249)，入口见 [command.ts](../../packages/handoff/src/command.ts#L1152-L1165)。
- 宿主 `dsh-api-session-controller/lib/index.js:524–572,4048–4050` 每次重新拼装目录。各供应商并发列出模型，每组再并发解析各模型元数据。最慢的一组影响整个目录。`dsh-llm/lib/index.js:2192–2227` 将实际查询交给适配器，所以两次目录调用不能直接折算成两次外网请求。
- 例如，宿主 DeepSeek 账号适配器使用有缓存的 `/models` 查询。首次访问可能等待网络，之后复用结果，过期后在后台刷新，并发请求可合并。见 `dsh-llm-deepseek-account/lib/index.js:101–105,148–161` 和 `dsh-llm-deepseek/lib/index.js:2608–2628,2654–2686`。本仓 ChatGPT 适配器也有[默认 2 小时的目录缓存](../../packages/more-providers/src/providers/chatgpt/catalog.ts#L129-L145)和[并发合并](../../packages/more-providers/src/providers/chatgpt/catalog.ts#L182-L197)。未固定客户端版本且缓存失效时还可能[先查版本再取目录](../../packages/more-providers/src/providers/chatgpt/catalog.ts#L227-L269)。这些是实现示例，特定交接走了哪个供应商、是否命中缓存需要独立验证。

## 确认交接后，要等原会话写简报

普通路径会[给原 agent 排一条新消息](../../packages/handoff/src/command.ts#L1591-L1638)，要求它[按模板写简报并加完成标记](../../packages/handoff/src/brief.ts#L25-L80)。原会话正忙时还会排队。插件[轮询文件并检查标记](../../packages/handoff/src/brief.ts#L124-L166)，[默认每秒一次，等待上限 10 分钟](../../packages/handoff/src/index.ts#L35-L44)。发现标记后才[创建会话、复制简报、挂接工作区、处理审核和 Team，再排入首条消息](../../packages/handoff/src/spawn.ts#L440-L530)。若重试时简报已完成，则[直接启动新会话](../../packages/handoff/src/command.ts#L1537-L1567)。

**不能用 `spawnedAt - createdAt` 代表弹卡耗时。** [createdAt](../../packages/handoff/src/command.ts#L1193-L1203) 在工作区和会话列表返回后才生成，仍早于模型验证与用户确认。[spawnedAt](../../packages/handoff/src/spawn.ts#L508-L530) 又早于挂接工作区、开启 Team 和排入首条消息。重试还会沿用原时间。要分开测命令开始到卡片出现、确认到简报写好、文件写好到新会话开始响应。

## Agent Team 开关、提示词和实际委派

1. **开关只保存根会话选择。** 宿主 `dsh-agent-team/src/index.ts:89–118` 的 `setEnabled()` 在选择变更时追加 `team/mode` 并刷盘，没有调用创建子代理的接口。后代读取当前根会话的选择。官方 `dsh-agent-team/README.zh.md:28–38,61–81` 说明共享任务板建立在现有子代理树上，任务就绪或变更不会启动成员。
2. **宿主有专门的提示词。** `dsh-tool-agent-team/src/index.ts:27–33,102–141,182–234` 按根会话状态提供 `team:policy` 和 `team_task_create/list/get/update` 四个工具。开头是 “Agent Teams is available in this session.”，后文说明写入范围、任务认领、依赖、通信与等待。它没有规定什么任务必须委派。工具在准备模型步骤时判断可用性，已准备好的步骤保留原选择。见 `dsh-tool-agent-team/README.zh.md:90–96,118–134`。
3. **Crew 另管子代理入口。** 本仓 [Crew 的路由提示](../../packages/crew/src/index.ts#L317-L346)说明 `subagent` 和 `create_agent` 如何选路由，并要求并发启动相互独立的委派。[注册这两个工具及提示词](../../packages/crew/src/index.ts#L549-L577)取决于委派服务提供方，不依赖 Team 是否开启。两者都经 [startActivation](../../packages/crew/src/index.ts#L228-L255) 启动子代理。[自动成员摘要](../../packages/crew/src/roster-context.ts#L116-L136)在尚无成员时直接返回，无法提示第一次分工。
4. **Handoff 另开根会话。** 普通交接的 Team 选项[默认仅从重试记录恢复](../../packages/handoff/src/command.ts#L1322-L1328)，没有自动复制原会话开关。勾选后插件在首条消息前[尝试开启](../../packages/handoff/src/spawn.ts#L284-L311)，失败会通知原会话并继续交接。[首条消息模板](../../packages/handoff/src/prompt.ts#L34-L52)没有单独要求委派。若[投递到已有会话](../../packages/handoff/src/command.ts#L858-L885)，沿用对方的执行方式，插件不切换 Team。

## 实际有没有分工

以 DSH 的 `team/mode`、`system/message`、`request/header` 和 `tool/call` 交叉核对。`request/header` 记录宿主构造的工具集，未抓供应商的网络请求。下文只统计根会话的调用，调用次数也不能代表交付成功次数。

**交接新会话。** 16 次里有 14 次在目标会话首次请求前开启 Team。这 14 次首轮均有 Team 提示段、Crew 路由说明、4 个 `team_task_*` 工具及 `subagent`、`create_agent`。另两次在首轮开始后才开启，后续才出现提示段和任务板工具。

- 14 个根会话在观察期内都没调用任务板。首轮有 11 个直接请求创建成员，另有 1 个只走 `spine_spawn`。12 个在首轮结束前有成员目录记录。
- 7 个正常结束的首轮都调用过 `subagent`，第一次调用在第 7～431 步之间。14:45 那次到第 203 步才首次调用，距开工约 49 分钟。另 5 个首轮中断、1 个报错、1 个在截止时间仍在运行。

**普通用户轮次。** 同一观察期内，筛选用户通过 RPC 发起的根会话，统计截至该轮没有交接命令或无 RPC 标识用户消息的部分。只取轮内含用户 RPC、工具调用至少 10 次、正常完成、开始前已开启 Team 且中途未切换的轮次。按每次助手消息之前最近的请求头核对任务板、创建和联系成员工具均可用。

- 7 个根会话共 32 轮。5 轮用过任务板，7 轮调用创建成员工具，12 轮用过 `send_message`，创建或联系成员合计 13 轮。没有 `spine_spawn`。19 轮三类都没用，其中部分已有成员。
- 其中 11 轮此前没有成员目录记录，7 轮从头到尾没启动、联系或等待成员，也没用任务板。这 7 轮来自 2 个会话，每轮调用工具 20～54 次。逐条核对最近生效的系统消息，均有 Team 和 Crew 提示段。这两个会话后来都出现了成员记录。
- 样本说明存在完整一轮没有委派的现象。工具数量不能判定任务是否适合拆分，也不能据此估计所有任务的漏派率。提示词是否能改善这个现象仍需对照实验。

## 建议先验证的改动

1. **先显示交接卡。** 当前目录新会话不查其他仓库或已有会话。选“新建工作区”时只查选中的目录，选“已有会话”才取列表，提交时再核验目标。分别计时目录探测、会话列表、模型目录、卡片首次显示。在普通路径验证弹卡前没有启动书签查询，再评估缓存收益和失效条件。
2. **缩短简报。** 用相同会话快照对照现有模板和精简版，只在必要时补查资料。保留目标、已做决策、文件、未完成项和下一步，比较等待时间、遗漏和接手后重复查证的次数。接手模型的选择不改变原会话写简报的成本。
3. **给已开启 Team 的根会话加明确的分工条件。** 在能读取 Team 状态的根会话提示段试验，覆盖普通会话和交接会话。建议文案如下。

   > 如果任务有至少两项可独立验收的工作，开工时先用 `team_task_create` 登记分工，再用 `subagent` 委派至少一项，或用 `send_message` 交给已有成员。已经通过 `spine_spawn` 分派的工作不重复派发。单步或强依赖任务可直接处理。

   在同模型、同任务下比较有无这句话时的建单率、实际启动或联系成员的比例、首次委派时间，以及简单任务上不必要的分工。建单本身不会启动成员。若需要保证一定执行，单靠一句提示词无法保证。
