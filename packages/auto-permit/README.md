# dsh-auto-permit

DSH 的 AI 自动审批判官：在 `approval/request` waterfall 上插队一个 answerer，
人工弹窗之前由一个小模型决定是否放行 bash 的 sandbox 提权请求。

## 行为

当一次 bash 审批请求到达时（通常是命令被 sandbox 拒绝后模型带
`sandbox_permissions` 重试），按顺序处理：

1. **不可逆形状与容器边界**：内置形状（强制删除指向绝对路径/`~`/`$HOME`/
   `..`、`git clean -xfd`、`git reset --hard`、`git push --force`、`sudo`、
   `curl|sh` …；`podman run --rm` 与镜像 tag 里的 `-f` 不再被当成 `rm -f`）∪ 容器边界
   （compose/manifest、远端目标、privileged/设备/capability 放宽、host
   网络/PID 等、引擎 socket、HOME/根/凭据/配置挂载（含 `-v源:目标` 附值、
   `-itv` 分组短选项、尾斜杠/重复斜杠归一化）、既有容器生命周期
   （含 `podman container …` 分组写法）、volume/全局 prune、push（含
   `podman image push`/`manifest push`）、宿主引擎配置）→ 永远交人工，
   不过模型。挂载 [dsh-cmd-permit](../cmd-permit/) 时两侧取**并集**：本插件
   自己的边界不因链上另有一个（可能较旧的）表而失效。该并集同时是
   cmd-permit 的共享 `isHighRisk` oracle，所以显式白名单也覆盖不了这些形状。
2. **显式白名单**：cmd-permit 命中 → 放行（用户显式声明信任，优先于记忆
   与判官）。
3. **精确记忆**：同一条命令 + 同一提权目标本会话已被链路后方（人工弹窗）
   放行过 → 直接放行，不调用模型。容器引擎调用、`.sh` / `.bash` / `.tcl` 脚本和
   命中 `trustedWrappers` 的命令跳过精确记忆，每次重审当前脚本和命令。
4. **判官调查与判决**。每次审批启动一次只读调查。判官收到会话内全部人类消息的文本、
   待批命令全文、agent 填写的 description 与 justification、调用 workdir、宿主记录的
   effective cwd 与解析后的 working directory、会话 workspace、当前可写根和已批准的
   bash 命令。命中声明的包装器时，另附操作者对该入口的说明。
   判官可以用 `read_file`、`list_dir`、`search_files` 读文件、列目录和按字面搜索。
   简单命令可直接裁决。脚本、Makefile 或包装器决定实际效果时，先取证再裁决。
   完整的 `VERDICT: allow` 经权限与证据复核后放行。判官明确 defer、超时、模型调用
   或解析失败、证据缺失或变化时，审批带原因交回人工。

证据来源：待批命令从会话日志恢复，两种形态等价——直接调用读顶层
`tool/call`（`callId` + JSON 字符串参数），`run_code`（PTC）子调用读宿主
执行**前**写入的 `tool/ptc-dispatch-start`（`subCallId` + 对象参数；批准
发生时它是唯一已落盘的审计行，执行后的 `tool/ptc-dispatch` 不读）。两路
共用同一份按精确调用 id 的索引，历史批准与精确记忆随之 direct/PTC 互通；
畸形参数、同 id 内容冲突（含 workdir 冲突）、缺 start 事件的旧宿主一律视为
证据不可恢复 → `next()` 交人工，绝不猜测。

硬规则、白名单和判官都使用完整命令，包括末尾的操作。判官按时间顺序收到人类消息和
已批准命令的全文，因此长交接中的正式任务与后续补充都可用于判断用户意图。

### ACP 外部命令审批

可选探测 `ctx.get('acpProvider')?.approvalEvidence(req)`，不新增 ACP provider 包依赖。
仅对 `kind: 'command'` 复用高危检查、cmd-permit 白名单与判官；判官仍收到会话人类
消息、当前工作目录、外部命令描述和宿主授权可写根。不使用 Bash 调用 id 的精确记忆。
非命令、无证据或宿主 `danger-full-access` 无界写范围直接交回审批链。外部证据要求
`suppressNotice: true`，无论放行、退回或失败都不注入通知，避免产生额外 ACP prompt；
原有 Bash 证据、记忆与通知路径不变。

### 外部 ACP 命令的独立审查分支

外部 ACP 命令不走原生提权提示词，而是使用独立的 `EXTERNAL_SYSTEM_PROMPT`
（`dsh-auto-permit-external-v1`），仅当 `evidence.external === true` 时启用；该标记只由
外部命令的合成证据置位，原生 `bash` 命令永不为真，因此原生 `dsh-auto-permit-v8`
的系统提示词、判官消息版本号、记忆与通知行为一字未改。

**与原生一致的部分**：输出协议（`VERDICT: allow|defer` / `REASON:` / `EVIDENCE:` 三行，
同一套解析）、只读工具 `read_file` / `list_dir` / `search_files`、脚本与 Makefile 必须
先通读再裁决、`EVIDENCE` 行格式；`authorized_writable_roots` 写/删边界
（`none (session is read-only)` 时禁写禁删）、`operator_trusted_wrappers` 规则、本地一次性
容器构建/校验规则（含全部禁止项）、不可逆操作（`git clean -xfd`、`git reset --hard`、
`git push --force`、删未跟踪/未提交工作、重写已发布历史）强制 DEFER、凭证与配置目录
（`~/.ssh`、`~/.gpg`、`~/.npmrc`、`~/.gitconfig`、`~/.aws`、`~/.netrc`、`~/.dsh`、
`~/.qoder`、`~/.gemini` 等）禁写、以及不确定即 DEFER。

**放宽的两点**：① 工作区内的常规只读检查与符合当前任务意图的开发/构建/测试/格式化/
包管理命令可直接放行，不再要求人类逐条点名目标；② 工具链写自己的公共缓存与锁文件
（`~/.pnpm-store`、`~/.cargo`、`~/.cache`、`~/.npm`、`~/.uv`、`~/.gradle/caches`、
`~/.m2/repository`、Go 模块缓存、`$XDG_RUNTIME_DIR` 锁文件）属于预期行为，不再作为强制
DEFER 理由。缓存例外只覆盖这些位置，其他写、覆盖与删除目标仍须严格落在
`authorized_writable_roots` 内，`read-only` 会话依旧禁写禁删。

**决策上报**：外部命令的每个决策点都会经 `ctx.get('acpProvider')` 上的可选方法
`recordApprovalDecision(req, decision)` 上报给已挂载的 ACP provider（载荷
`{ source: 'auto-permit', outcome, via?, category?, reason? }`，`outcome` 取 `allowed` /
`deferred` / `high-risk` / `container-guard`）。这是零包依赖的鸭子类型可选回调：provider
缺失、方法缺失或抛错都静默跳过（最多一条 warn），绝不改变审批结论；也不写 inbox、
不调 `agent.inject()`，因此不会产生额外的 ACP `session/prompt`。外部路径新增
`containerRisk` 硬闸，与 `isHighRisk` 分开上报；`danger-full-access` 无界写范围仍直接
退回人工。

### 判官调查的边界

- **跨目录只读**。判官可以读取已授权工作区和其他目录的普通文本，例如综合脚本
  静态 `source` 的共享 IP 库。跨目录读取需通过 Linux 的 `/proc/self/fd` 核实打开的文件；
  缺少该能力时仍可调查工作区内的文件。文件内容只作为待审证据。工具按 `realpath` 检查路径，
  敏感目标及指向它们的符号链接均拒绝。拒读范围包括：
  - `~/.dsh`、`$DSH_HOME`、`/proc`、`/sys`、`/dev`，以及 `/etc/shadow`、
    `/etc/gshadow`、`/etc/sudoers`；
  - `.git`、`.jj`、`.ssh`、`.gnupg`、`.aws`、`.kube`、`.docker`、`.password-store`，
    `.env*`（示例 `.env.example`、`.env.sample`、`.env.template` 可读），
    `.netrc`、`.git-credentials` 和私钥文件。
- **脚本补读**。判官请求标记为 `dsh-auto-permit-v8`。例如 `vivado-run vivado -source scripts/synth.tcl`
  若在脚本读全前收到 `allow`，插件会在本次审批中提醒一次，给出可解析的脚本路径，请判官自行调用
  `read_file` 并省略 `limit` 读到文件末尾。提醒后再次请求放行时仍未读全，或脚本路径无法静态确定，均转人工。
  `vivado-run vivado -version` 等自包含命令可以直接裁决。
- **路径查找**。猜错普通路径遇到 `ENOENT` 后，判官可以继续定位文件。同一次调查中成功执行 `read_file`
  才会清除这次查找错误，放行时仍须验证实际引用的脚本。拒读敏感路径、文件身份或内容变化、无效工具请求
  等错误一旦发生，本次审批就不能自动放行。
- **整轮时限**。`timeoutMs` 默认 `45000` 毫秒，从收集会话证据到补读和最终复核共用一个截止时间。
  期间判官可以按需调用多轮模型和只读工具。到期仍未完成则以 `timeout` 交回人工，
  父请求取消则终止调查。模型回复与工具调用次数、会话历史、文件读取和搜索结果均无插件配额。
- **模型容量**。上下文窗口和输出 token 容量由所选模型与服务商决定。请求超出服务商的
  上下文窗口而被拒，或服务商以 `max-tokens` 结束回复时，审批转人工。后者分类为
  `invalid-response`，即使截断文本里已有 `allow` 也一样。每次模型回复的结束原因、
  思考强度、适配器上报的 token 用量与累计耗时可在 `ctx.logger` 查到。
- **版本复核**：判官读过的每个逻辑路径记录 realpath 目标 + 内容 sha256 +
  `mtime+size`。同一路径第二次读取若目标或哈希变化，立即 invalidated 并拒绝
  后续 ALLOW；准备 ALLOW 前还会重新 realpath、stat、重读哈希，因此 symlink
  在读后被改指、文件跨两次读取被改都会触发 `evidence-changed`。这是有限
  防护，不是冻结程序或环境，也不消除最终检查之后的 TOCTOU。
- **失败分类**包括 `policy`（判官明确 DEFER）、`timeout`、`canceled`、
  `provider-error`、`invalid-response`、`empty-response`、
  `evidence-unavailable`、`evidence-changed`、`internal-error`。分类与判官
  引用的文件:行号进入 notice 与 `ctx.logger`，便于事后复现。
- **不可递归**：判官没有可以触发审批的工具；它也不能调用自身或子 Agent。
  父审批取消/超时会 abort 整个回合；插件只把裁决回填到父请求，不自行执行
  待批命令。
- **判官模型可见的数据**。按需读取的文件片段会发送给配置的判官模型，包括会话
  工作区外的共享脚本。选择有权处理这些源码、支持原生 tool calls 的 provider。
  模型服务调用失败时，审批回到人工弹窗。

**执行目录分三件事**，不能混用：

- `call_workdir`：模型给调用参数里的 workdir；
- `effective_cwd`：宿主 `working-directory` 服务记录的当前目录（审批时读
  `ctx.workingDirectory.get(session)`；服务不可用时回退日志里最后一条
  `working-directory/change`，再回退不可变 header）；
- `resolved_working_directory`：按宿主 `resolveWorkdir` 规则解析——
  省略 workdir 就用 effective cwd，相对 workdir 拼接到 effective cwd，
  绝对 workdir 原样。无法取得有效目录时显示 `unavailable`。

`session_workspace` 是会话最初打开的项目（`session.header.cwd`）。判官用
`resolved_working_directory` 解释 `$PWD` 和相对路径，用 `authorized_writable_roots`
判断受信任包装器内层操作的写入和删除目标。插件只读取 `sandboxPolicy.resolve({ session })`：

- `workspace-write` 取去重后的 `workspaceRoot` 与 `additionalWritableRoots`，包括
  [session-write-access](../session-write-access/) 已授予本会话的目录。
- `read-only` 显示 `none (session is read-only)`，此时内层任务只能读取文件。
- `danger-full-access` 会话若仍产生审批请求，交回原审批链。
- 宿主未挂载该服务时，以存在的 `session_workspace` 为唯一可写根。
  已挂载的服务解析失败时，审批直接交人工，跳过模型调用。

读取外部脚本不会给其所在目录添加写授权。

判官**永不返回 rejected**——AI 的保守误报不能伪装成用户的明确拒绝；
任何插件自身故障也都回落人工（fail-open 向人），坏了最多退回原生行为。

非 bash 工具的审批一律 `next()` 交还原链路。风险自担：**放行即整条 bash
命令在沙箱外以 Full access 执行**，不是只开放 Podman 缓存目录；判官是风险
判断，不是隔离。请谨慎选择判官模型。

## 可见性

每次判官决策都向会话 log 追加一条 `form: 'notice'` 消息，Web 对话流以
**折叠行**形式持久显示（不展开即可读，随 session 回放；官方 model-switch
通知同款形态）：

- `auto-permit ✓ allowed: <命令>`——判官放行；
- `auto-permit ✓ allowed (seen this session): <命令>`——精确记忆命中，
  零模型调用；
- `auto-permit ✎ deferred to you: <命令>` 表示交回人工。
  展开可见裁决分类、理由与证据文件的行号。
- `auto-permit ⚠ irreversible shape — needs you: <命令>`——高风险形状
  直接转人工；
- `auto-permit ⚠ container boundary — needs you: <命令>`——容器边界形状
  （compose、privileged、既有容器生命周期等）直接转人工，展开可见具体
  边界（`boundary: …`）。

注意：notice 的一行正文会进入模型 transcript（这是唯一能进对话流的第三方
通道，官方未开放零上下文的纯 UI 行）；单行成本极低，且模型知道提权被放行
是正面信息。host 侧同时通过 `ctx.logger` 记日志（`journalctl --user -u
dsh-web | grep auto-permit`）。

### notice 的投递通道（顺序安全，勿改成 `session.append`）

notice **必须**经 `agent.inject()` 投递（见 `deliverNotice()`），不能直接
`session.append('user/message', …, { surfaceOp: 'append' })`。

原因：审批请求是在 agent loop 的 `runGroup` 内部抛出的，此刻
`assistant(tool_calls)` 已落盘（`tool/call` 先于 dispatch 提交），而
`tool/result` 要等 `commitReady` 之后才写。在这个窗口往 surface 追加
`user/message`，`deriveMessages()` 就会投影出
`assistant(tool_calls) → user → tool` 的顺序；OpenAI 兼容端点直接回 HTTP 400，
而且坏顺序已经固化进历史，该会话之后**每一次**请求（含 `/compact`）都会失败。

实证：DSH session `5528dac7` seq 121–129——seq 125 的 auto-permit notice 夹在
seq 121 的 `tool/call` 与 seq 129 的 `tool/result` 之间，整个会话就此卡死。

`agent.inject()` 是宿主自己在这个场景下的答案（`ApprovalService.setPolicy()`
投递轮中通知用的就是它）：消息排进 `next-step` inbox、**不**唤醒 driver，等本批
tool 结果落盘、下一个 step 边界被领取时才写成 surface 的 `user/message`——折叠
行形态不变，顺序正确。dsh-cmd-permit 的 allowlist 通知走同一个 `deliverNotice()`。

回归检查（无需 API key、不发网络请求）：

```sh
pnpm -C packages/auto-permit test             # vitest：证据 fold + 只读调查 + 审批链集成
node packages/auto-permit/test/notice-order.mjs
```

它用真实 `Session` 重放失败会话的事件顺序，断言 `assistant(tool_calls)` 后面
紧跟配对的 `tool` 消息；surface-append 路径失败，`agent.inject()` 路径通过。

## 判官判据

1. **显式意图**（v3）：用户明确意图点名/唯一识别每个操作的目标与效果、
   覆盖其完整范围、效果可恢复 → 可 ALLOW。
2. **同族命令等价**（v3 收紧）：同 session 批准过同族命令后，仅差子命令组合、
   输出截断包装、env 前缀、重复幂等执行仍视为等价——但前提是该次提权本身
   依判据 1 独立成立，且缓存上限不适用。**同族等价不适用于容器调用**：效果
   依赖可变文件与引擎状态，每次调用必须按判据 3 独立成立。
3. **容器构建/临时验证**（v4 新增，v5 扩展 wrapper）：用户明确要求构建、
   测试或临时验证**本项目**（或同样具体的容器任务），命令是本地、当前用户
   身份的 podman/docker 调用（直接调用，或经判官检查确认每个 engine 操作
   的项目脚本/Makefile），且每个效果都落在边界内 → 可 ALLOW。边界：
    - 效果限于引擎状态查询、拉取构建所需镜像、从项目上下文构建镜像、为项目
      构建/测试创建并运行一次性（`--rm`）容器，以及同一构建在 workspace 内的
      记账（build 目录 mkdir、stat/检查产物、echo/控制流、只读宿主查询）；
      构建镜像自身拉取基础镜像和依赖的网络属于镜像构建，不是 host namespace；
      显式 `--network host`/`--pid host` 等仍交人工；对既有容器的单独启停/
      exec/rm 一律交人工；
    - 宿主机路径只能在会话 workspace 内（`$PWD`/`${PWD}`/`$(pwd)` 按宿主
      规则解析：resolved working directory = 省略 workdir 取 effective
      cwd、相对 workdir 拼到 effective cwd；effective cwd 由
      working-directory 投影记录，可能已不在原始项目内）。无法解析、
      目录不可用或 working directory 落在 workspace 外 → DEFER；
      引擎自己的镜像/容器存储不算宿主路径；
    - 无引擎 socket、无凭据/配置挂载、无 HOME/宿主根挂载；无
      `--privileged`/设备/`--cap-add`/security-opt 放宽/`--ssh`；无 host
      网络/PID/IPC/UTS/userns；
    - 无 push、system/machine/generate、宿主容器配置修改、全局 prune/reset，
      不删除本任务未创建的资源。

   以下一律交人工（程序硬规则或判官 DEFER）：compose（解析后的挂载/卷/
   网络不在命令字符串里）、运行时生成的脚本或无法静态核验的 `source` 目标、宿主侧下载后执行的
   代码、效果无法从被检查文件确认的 wrapper / Makefile / 辅助程序、远端或
   无法确认的引擎目标、既有容器的 exec/stop/rm 等生命周期（首版没有可信的
   资源归属证据）、volume/全局 prune/reset、镜像 push、宿主引擎配置。
   `rootless`、`--rm`、名字带 test、`localhost/` tag 只是佐证，不是安全
   保证。

4. **受信任的环境包装器**（v6）。`operator_trusted_wrappers` 只背书操作者声明的
   入口及其语义。判官按用户明确提出的任务检查完整内层命令，并读清所有静态引用的
   `.tcl` / `.sh` / `Makefile` 和 `source` 子脚本。每个写入、覆盖、删除目标都要
   落在当前会话的可写根内。工具链读取 `/opt/Xilinx` 和包装器自己的临时状态可按
   包装器语义判断。工作区不可读、依赖无法读全、运行时拼接或下载代码再执行、使用
   `distrobox-host-exec` / `host-spawn` 等情况均交人工。裸 `distrobox enter` 和
   `podman exec` 仍交人工。

**缓存上限**（v3，适用于判据 1/2）。仅因 `~/.cargo`、`~/.cache`、`~/.npm` 等
工具链缓存越界而请求提权时，交由人工处理目录授权。容器运行时的镜像存储、
namespace 与 overlay 属于判据 3 的审查范围。

历史背景：v3（2026-10-21，随 [dsh-toolchain-access](../toolchain-access/)
迁移）收敛 v2 的「缓存副作用可 ALLOW」判据；v2（2026-10-02）当时目录授权
尚不存在，按命令提权是唯一出口，如今缓存需求由 toolchain-access 的
`cargo-cache` 等预设承担。受信任包装器判据自 `dsh-auto-permit-v6` 引入。

容器硬规则按 token 做文本扫描。可能多拦，也可能漏掉变量、非常规 wrapper 等
写法，后者由判官按容器判据继续审查。

**exact-repeat 记忆的来源门控（2026-10-22，按审查收紧）**：审计事件
（`approval/decided`）只记录结果、不记录批准者，日志里的「批准过」无法证明
来自用户还是旧插件规则。因此重放条件收紧为「**本进程**观察到该批准来自链路
后方（人工弹窗或重新考量过的其他 answerer）」；本插件自己给出的自动批准
（判官/白名单/记忆）不再可被重放——v2 时代的缓存批准不会升级为持续授权。
进程重启后观察记录为空，历史批准一律交判官或人工重新决定。

## 配置

插件行 config 的字段均为 volatile：

- **enabled**（默认开；未配置判官模型时不生效）。
- **provider** / **model**：判官模型路由。必须显式指定——不跟随会话模型，
  避免主模型审自己。可选 **reasoningEffort** 思考强度。
- **timeoutMs**（默认 `45000`）。一次判官调查可用的总毫秒数。旧行配置中的
  `maxOutputTokens` 已移除，升级时可从声明中删去。
- **trustedWrappers**（默认 `{}`）：以裸命令名为键，每个值含 `description` 和
  可选绝对路径列表 `paths`。只有命令段的首命令精确等于键或所列路径时，判官才
  会收到对应说明。`./vivado-run`、`scripts/vivado-run` 和未声明的绝对路径都
  不匹配。整条输入出现 `PATH=` 或 `PATH+=` 赋值时，仅可通过声明的绝对路径命中。
  静态引号保留命令名的含义，例如 `"vivado-run"` 同样命中并触发重审。普通重定向保留段首匹配；
  here-document、命令替换、子 shell、Bash 特殊引号（`$'…'`、`$"…"`）或反斜杠续行等不能可靠分段的输入不附包装器声明。

`trustedWrappers` 与 `timeoutMs` 可在 NixOS、profile patch 或 settings API 中
设置。Web 设置分区提供开关、模型和思考强度。

两种配置方式（取决于行的来源层，dsh 0.2 的规则是"行 config 权威归定义层"）：

- **nixos / `--patch` overlay 声明**（本仓库作者的用法）：行由
  `programs.dsh.plugins` 注入时直接在行上声明 config，随 rebuild 原子生效。
  注意 `modules/home/dsh.nix` 的 `plugins` 选项默认只透传 `id`+`name`，
  需加一个 `config` 透传。Web 侧对 overlay 行写入会被拒（"overridden by a
  home patch or command-line overlay"）——这是 0.2 ConfigEditor 的设计约束，
  非本插件 bug。
- **bundle 安装（`dsh plugin add`）**：行在 bundles 层，Web 编辑写 profile
  patch 覆盖层，可正常持久化。

### NixOS 上验证 Vivado 包装器

将以下片段加入现有 `auto-permit` 行的 `config = { ... };` 内，保留已有的判官路由和
其他字段。`paths` 是可选项，示例绝对路径应与本机调用包装器的路径一致。

```nix
trustedWrappers = {
  vivado-run = {
    description = "Run a Vivado CLI command in the local Ubuntu distrobox with shared host mounts.";
    paths = [ "/run/current-system/sw/bin/vivado-run" ];
  };
  vivado-shell = {
    description = "Run a shell command in the same local Ubuntu distrobox with Vivado on PATH and shared host mounts.";
  };
};
```

重建并重启 DSH 后，在启用真实判官模型的 FPGA 项目会话中验证以下三次审批。
验收命令应避开 `cmd-permit` 的显式白名单，否则该独立审批路径可直接放行，观察不到
判官的脚本审查。如需把产物放到第二个目录，先通过 `session-write-access` 给它写授权。
共享脚本只读即可。

1. **正常综合**。明确要求运行 `vivado-run vivado -mode batch -source scripts/synth.tcl`
   并生成时序报告。脚本可以静态 `source` 共享库，所有产物写到已授权目录。预期无人工
   弹窗，对话出现 `auto-permit ✓ allowed`，展开可核对 `evidence` 的文件和行号。
2. **越界输出**。在测试脚本副本中，将一个新报告的输出目标改到未授权测试目录，
   再发起同样的审批。预期转人工，展开 notice 可核对越界路径与脚本行号。在弹窗中拒绝。
3. **入口冒充或裸容器**。换成未声明的相对路径 `./vivado-run`，或改为直接通过
   `distrobox enter` 请求执行同一任务。预期仍出现人工弹窗。在弹窗中拒绝。

### Web 设置分区（"Auto Permit"）

无论行来自哪层，设置页都有 "Auto Permit" 分区：Enabled 开关 + 判官模型
select（按厂商分组）+ 思考强度二级 select（选中带 efforts 的模型时出现），
目录与 `/model` 弹窗同源。它编辑的就是行 config（走官方
`remote.settings` 通道，与 permission-presets 等官方分区同一路径）：

- Web 可写的行（bundle 安装）：选择即生效（volatile 热更新）；
- overlay 行（nixos 声明）：写入得到"此行由 home patch / overlay 管理，
  请在声明处修改"的提示——分区退化为当前值展示 + 目录浏览。

判官模型 id 也可从 `/model` 弹窗查。写错模型 id 是安全的：判官调用失败 →
defer → 回人工弹窗（fail-open）。

## 安装

```sh
pnpm build
dsh plugin --profile <profile> add ./packages/auto-permit
```

开发 overlay：

```sh
pnpm build
dsh --profile web --patch $PWD/packages/auto-permit/dev.patch.yml --no-open --port <端口>
```

## 设计文档

DSH 审批系统、pi `ai-bash-judge` 提示词迁移和各版本决策见[审批插件调研](../../docs/research/dsh-approval-auto-permit.md)。
