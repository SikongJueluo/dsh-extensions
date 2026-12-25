# 研究报告：NVIDIA OpenShell 是否适合接管 ACP 权限边界

调查日期：2026-12-26。目标是评估 OpenShell 能否作为 ACP Agent 工具之外的策略执行与安全审计边界，满足本项目对安全隔离、减少逐条审批、凭据处理、审计可追溯和 DSH/ACP 接入的需求。本文只调查，不安装 OpenShell、不启动沙箱、不改宿主配置或业务代码。

## 执行摘要

**OpenShell 很符合“权限由 Agent 工具之外的控制面执行”的方向，也能显著增强文件和网络隔离；但它单独不能提供完整的文件操作审计，也没有文件越界后的交互式审批闭环。** 它可以在沙箱外由 supervisor 按策略拦截文件、进程和网络行为；文件/进程规则在沙箱启动时生效，网络规则能运行时更新。Policy Advisor 可处理被拒绝的网络请求；它不处理文件、Landlock 或进程策略。

**“只看 OpenShell 审计就能知道 Agent 做过的所有文件操作”不成立。** v0.1.14 的 OCSF 事件类型没有逐次文件读写事件。Landlock 相关事件主要记录规则建立、路径跳过或 enforcement 降级；官方同时声明事件收集是 best-effort，不保证完整审计历史。若完整文件访问取证是硬要求，还得加另一种文件审计机制并单独评估成本和覆盖范围。

从集成角度看，OpenShell 有双向 stdin/stdout 的 interactive exec RPC，理论上可把 ACP 子进程放进 OpenShell workload，并由 DSH 的 ACP transport 通过这个 RPC 传递 JSON-RPC 字节流。不过仓库当前的 ACP transport 是本机 Node `spawn()`，工作区和 MCP bridge 也依赖本机回环与文件路径。要保留 DSH 会话、界面、MCP 和项目文件工作流，必须增加远端进程/文件接缝并处理生命周期；这不是替换 bwrap 参数就能完成。**能否以稳定、低维护方式把现有 ACP 后端完整搬进 OpenShell，尚未通过运行时原型验证。**

| 需求 | OpenShell v0.1.14 文档证据 | 适配判断 |
|---|---|---|
| 工具之外集中执行权限 | supervisor 位于 Agent 沙箱边界外，负责策略决定；workload 不做策略裁决 | **匹配** |
| 沙箱内常规工作减少审批 | 在预先许可的路径/网络范围内不会触发 DSH 逐命令弹窗；OpenShell 不逐条询问文件/进程操作 | **有条件匹配**；越界文件不会进入实时审批队列 |
| 文件与凭据隔离 | Landlock 路径限制；provider placeholder 由 supervisor 在授权端点解析 | **显著增强**；需 `hard_requirement`，后端认证仍待核实 |
| 网络限制与申请 | 默认拒绝外连；网络 Advisor 可提规则，默认人工审查，可选按风险自动批准 | **匹配但仅网络**；`auto` 有明确风险边界 |
| 全量文件行为审计 | OCSF 无文件读写事件；收集 best-effort | **不匹配** |
| ACP/DSh 现有工作流 | 有 bidirectional exec RPC，但无现成 DSH ProcessHost、工作区映射或 MCP loopback 接线 | **有接口可能，集成未验证** |
| 本机 NixOS 维护方式 | NixOS 不在官方支持矩阵；v0.1.14 Linux package 路径和本地 runtime 尚需处理 | **适配风险较高，实机未验证** |

## 1. 范围、版本与证据等级

OpenShell 官方文档 `Latest` 当前指向 **v0.1.14**；官方 release 页面把 v0.1.14 标作 stable。v0.1.15-pre.4 是 prerelease，本文不把其行为当成稳定能力。官方仓库已迁移到 `ai-openshell/openshell`。来源：[Support Matrix](https://docs.nvidia.com/openshell/about/support-matrix.md)、[v0.1.14 release](https://github.com/ai-openshell/openshell/releases/tag/v0.1.14)。

本文把结论分为：

- **已核实**：官方 v0.1.14 文档、v0.1.14 源码/schema，或本仓可读源码直接说明。
- **合理推断**：接口形状看起来能承载某种接法，但没有针对 ACP 的实际运行验证。
- **未验证**：官方资料没有给出保证，或本地没有跑到对应真实后端/部署场景。

本轮没有安装或部署 OpenShell。观察到的研究 shell 未找到 `openshell` 可执行文件；存在 Docker/Podman 命令路径，内核报告 `Linux 6.18.67`。服务端运行时版本和 daemon 可用性未核实：只读版本探针被当前工具环境的 `/run/user/1000/libpod` 只读限制挡住。这个限制描述的是研究工具执行环境，不能据此判断用户登录会话中的真实服务状态。

## 2. OpenShell 的权限模型

### 2.1 控制面独立于 Agent 工具

OpenShell 的组成是 gateway、supervisor、sandbox workload 和 compute driver。Agent 在 workload 中运行；supervisor 在可信边界一侧，拥有 policy decisions、网络代理、credential resolution 和日志。Sandbox 负责观察实际进程和请求、落实隔离边界，不决定策略。官方架构说明：每个 Agent 的文件访问、system call 和网络连接会受到内核/代理控制；只有 supervisor 可访问外部网络路径，workload 的其他直连 egress 被挡住。来源：[Architecture](https://docs.nvidia.com/openshell/about/architecture.md)、[Isolation Backends](https://docs.nvidia.com/openshell/extensibility/isolation-backends.md)。

这和“审批交给工具”不同：进程不能凭自己说“允许”就扩张 OpenShell policy。但也要区分 **策略执行权** 和 **人类审批交互**：文件/进程越界没有通用的每次操作批准提示；网络 Advisor 有提案/审批流程；operator 可通过控制面修改策略。

### 2.2 文件系统

策略的 `filesystem_policy` 用 `read_only` / `read_write` 路径清单限制进程能访问的位置，未列路径不可访问。Linux 上由 Landlock 在内核中强制。列表必须是绝对路径、不含 `..`；可写根不能是 `/`；符号链接、路径数量和目录可写性都有约束。默认 policy 会把 sandbox 工作目录设为可写，并允许 `/tmp` 与 `/dev/null` 写入。来源：[Sandbox Policy Schema](https://docs.nvidia.com/openshell/how-it-works/policies/schema.md)、[Default Policy](https://docs.nvidia.com/openshell/how-it-works/policies/default-policy.md)。

这里有一个必须显式配置的 fail-closed 风险：`landlock.compatibility` 默认 `best_effort`。如果 Landlock 规则构建或执行整体失败，文档说 sandbox 仍会启动，只记录高严重级别 finding；`hard_requirement` 才会拒绝启动。单个丢失或打不开的授权路径即使在 `hard_requirement` 下仍按兼容行为跳过，但整个规则集无法应用会启动失败。Linux 还要求 Landlock ABI v3（上游 Linux 6.2 引入）；OpenShell 会主动探测 seccomp、进程内存读取和 socket device binding 等能力，不应只凭 `uname` 版本假设环境满足要求。来源： [Schema / Landlock](https://docs.nvidia.com/openshell/how-it-works/policies/schema.md#landlock)、[Support Matrix / Kernel Requirements](https://docs.nvidia.com/openshell/about/support-matrix.md)。

`filesystem_policy` 在 sandbox 启动时固定；新增或移除可访问路径要重建 sandbox，移除路径或改 process/Landlock 设置不能在线应用。文件被拒绝时，能确认的是内核 enforcement 会阻止访问；官方没有文件规则的实时 proposal/approve/resume 流程。来源：[Manage Sandbox Policies](https://docs.nvidia.com/openshell/how-it-works/policies/manage-policies.md#how-changes-take-effect)。

### 2.3 进程和命令执行

官方策略的 `process` 字段限制 workload 用户/组；不能以 root 运行。sandbox 采用无 Linux capabilities 的非 root 身份，并用 seccomp 阻止一组危险系统调用；OpenShell 还拥有 workload 进程树，能启动、观察、发送信号和停止进程。Docker/Podman 有 PID limit（gateway config 默认 2048）。来源：[Architecture](https://docs.nvidia.com/openshell/about/architecture.md)、[Policy Schema / Process](https://docs.nvidia.com/openshell/how-it-works/policies/schema.md#process)、[Security Best Practices](https://docs.nvidia.com/openshell/security/best-practices.md)。

**这不是 shell 命令白名单，也不是逐命令审批。** 每个被允许启动的 Agent 可在其沙箱内启动子进程；OpenShell 的 process policy 本身只选用户/组，seccomp 约束系统调用。网络权限可按二进制和端点限定，且命中父进程时子进程也会继承对应网络 rule。来源：[Policy Schema / Process](https://docs.nvidia.com/openshell/how-it-works/policies/schema.md#process)、[Network Rules / Binary Matching](https://docs.nvidia.com/openshell/how-it-works/policies/network-rules.md#binary-matching)。

因此，若用户的目标是“Agent 在已授权项目里可以自由运行构建/测试命令，不再逐条点批准，但不能碰授权范围外的文件和外部服务”，OpenShell 的边界模型有机会承接这个目标。若目标是“高风险 shell 命令也必须按 DSH `cmd-permit` / `auto-permit` 逐条判”，OpenShell 不会自动复制这套语义；命令审计/风险解释也要另看。

### 2.4 网络

默认 OpenShell policy 没有 network rules，外连全部拒绝。网络 rule 能按可执行文件、目的 hostname/IP、port 和协议配置；HTTP REST、GraphQL、WebSocket、JSON-RPC、MCP 可做 L7 规则检查，`tcp`/`tls: skip` 不会检查请求内容。L7 endpoint 的 `enforcement` 默认为 **`audit`**，只记录违反规则但仍放行；要真的阻断必须设 `enforce`。如果 endpoint 没有 `protocol`，request rules 无效果。来源：[Default Policy / Network](https://docs.nvidia.com/openshell/how-it-works/policies/default-policy.md#default-network-access)、[Network Rules](https://docs.nvidia.com/openshell/how-it-works/policies/network-rules.md)、[Schema / Inspection Fields](https://docs.nvidia.com/openshell/how-it-works/policies/schema.md#inspection-fields)。

每个 sandbox 的 network rules 和 middleware 可运行时修改；受影响连接关闭，再由 Agent 另发新请求。OpenShell 不负责自动重试 HTTP/上游操作；网络请求可能已在远端处理但响应丢失，重试由客户端/应用决定。来源：[Manage Sandbox Policies](https://docs.nvidia.com/openshell/how-it-works/policies/manage-policies.md#how-changes-take-effect)、[Network Rules / HTTP Connection Failures](https://docs.nvidia.com/openshell/how-it-works/policies/network-rules.md#http-connection-failures)。

### 2.5 凭据

Provider credentials 作为 opaque placeholder 交给 sandbox 进程；真实值留在 gateway/supervisor，在请求发往 profile 授权的 host/port/path 且符合二进制、network policy 与 placement 检查时才由 proxy 注入。错误 endpoint、失效、未知 placeholder fail-closed。默认不会把 provider secret 明文放进进程环境。来源：[Provider Profiles](https://docs.nvidia.com/openshell/how-it-works/providers/profiles.md#how-credential-injection-works)、[Providers](https://docs.nvidia.com/openshell/how-it-works/providers/overview.md#how-credential-injection-works)。

这能改善服务 API token 的泄露边界，但不等于 ACP CLI 的所有账号登录态都能直接接入。Antigravity/Qoder 当前各自保存 OAuth/session state；本轮未验证其 token 是否能改用 OpenShell provider placeholder、是否兼容网关 refresh，或 CLI 是否强制直接读取可写本地状态文件。若凭据以普通文件拷入 workload，Agent 可以读取自己沙箱中的文件；OpenShell 的隔离不会把同一 workload 内的密钥藏在 Agent 之外。真实后端认证兼容需要专门探针。

Provider detach/credential rotation 的 placeholder 可撤销；已运行进程持有的环境引用不会被改写，文档要求新进程或重启后才能使用新的环境。来源：[Providers / Credential Refresh](https://docs.nvidia.com/openshell/how-it-works/providers/overview.md#how-credential-injection-works)。

## 3. 审批与减少打扰

### 3.1 哪些操作无需逐条审批

- 在当前可写路径内读写文件：由 startup policy 预先允许，之后不逐操作弹窗。
- 在工作目录内运行进程：非 root、seccomp/PID/文件边界生效，但没有逐命令 DSH 批准。
- 连接当前 network policy 明确允许的 endpoint：无需逐连接人工确认；网络决策可产生日志。

这符合“Agent 工具不决定自身权限、执行边界独立强制”的原则，但授权由 operator/config 提前配置；失败不一定触发用户对每个具体文件或命令的审批请求。

### 3.2 Policy Advisor 是网络审批，不是通用权限审批

Policy Advisor 默认关闭，只处理网络 rule。开启后，Agent 可向 `policy.local` 提交网络 proposal；默认每一项要人审。`auto` 是 opt-in：prover 没发现列出的风险，且目的地没有危险标记时自动接受。危险标记包括 private/wildcard host、危险 `allowed_ips`、高端口及数据库/cache 端口；尤其要注意，**没有 provider credential 时，新 public host 不被视为风险，auto 会批准 Agent 或机制化 draft 提出的公网访问**。设置 `auto` 并非“策略引擎证明绝对安全”。来源：[Policy Advisor](https://docs.nvidia.com/openshell/how-it-works/policies/advisor.md)。

Advisor 不能提议/修改 filesystem、Landlock 或 process；file denial 不会自动出现在这个 proposal inbox。审核员要更新 filesystem/process，必须集中修改 policy 并重建 sandbox。来源：[Policy Advisor](https://docs.nvidia.com/openshell/how-it-works/policies/advisor.md)、[Manage Sandbox Policies](https://docs.nvidia.com/openshell/how-it-works/policies/manage-policies.md#change-filesystem-and-process-settings)。

### 3.3 OpenShell 控制面审核权限

Sandbox policy `set`/`update` 是受 gateway identity、workspace role 和 scope 控制的控制面 mutation；通过 gateway/sandbox 校验后应用，并有 API activity/config 事件。它不是对 ACP `session/request_permission` 的兼容实现，也未定义从某一次文件拒绝自动创建一个文件授权审批卡。Global policy 由 Platform Admin 操作，约十秒内传播；它**替换**每个 sandbox policy、压制 provider rules，并在启用时阻止 sandbox policy change/proposal approval。不能把它理解成在每个用户 policy 上方额外叠加、只做收紧的 mandatory ceiling。来源：[Gateway API schema](https://raw.githubusercontent.com/ai-openshell/openshell/main/proto/openshell.proto)、[Sandbox Policies / Global Policy](https://docs.nvidia.com/openshell/how-it-works/policies/overview.md#global-policy)。

## 4. 审计能力与“只看 OpenShell”的限制

### 4.1 可看到哪些事件

OCSF v1.8.0 事件类包括：Network Activity、HTTP Activity、SSH Activity、Process Activity、Detection Finding、Authentication、Config State Change、Application Lifecycle 和 API Activity。Process Activity 记录 launch、exit、timeout、部分 denied signal/scheduling；Network/HTTP Activity 记录 allowed/denied 网络决策。Gateway exec 的 control-plane mutation 有 API Activity，是否带 `argv` 取决于是否启用 command capture。来源：[OCSF Events](https://docs.nvidia.com/openshell/observability/ocsf-events.md)。

### 4.2 不能看到逐次文件访问

v0.1.14 没有 OCSF File System Activity class，也没有逐次 `open/read/write/unlink` 审计记录。`Landlock filesystem restrictions emit CONFIG events at startup and whenever the sandbox has to skip a requested path`，包括可用 ABI、规则构建数与 best-effort 路径跳过；这些 runtime-originated 事件在 workload container logs，不进入 supervisor JSONL，也不由 gateway log stream 转发。它们能表明策略初始化/降级，不会告诉你 Agent 读了哪些源码文件、写了哪些文件或哪次访问被 Landlock 拒绝。来源：[OCSF Events / Event Classes](https://docs.nvidia.com/openshell/observability/ocsf-events.md#ocsf-event-classes)、[Logs / Filesystem Events](https://docs.nvidia.com/openshell/observability/logs.md#filesystem-events)。

官方 GitHub issue [#1234](https://github.com/ai-openshell/openshell/issues/1234) 也提出 runtime Landlock denial 没有逐次事件。issue 标 Closed，但没有关联 PR；本文主要依据 v0.1.14 官方 event list 与 logs 页面，不把 issue closure 当作 gap 已修复的证据。

### 4.3 审计可能丢失，需自行收集

OCSF events 页面直接声明 collection best-effort，不是 complete audit-history guarantee。Gateway JSONL 与 supervisor JSONL/OTLP 需单独启用；supervisor 日志可能在 bounded queue、容器日志、短期文件轮换或 collector 中丢失。OTLP 会重试，可能重复；队列满、过大记录或重试用尽会丢失，gap event 也不能覆盖所有 shutdown loss / collector partial rejection 情形。Docker/Podman 的 supervisor 日志目录位于 supervisor container 的 tmpfs，停止 sandbox 后丢失；`openshell logs` gateway buffer 每 sandbox 约 2,000 行且只在内存。要做留存需配置外部收集，并监视 gap / collector rejection。来源：[OCSF Events / JSONL and OTLP](https://docs.nvidia.com/openshell/observability/ocsf-events.md#jsonl-output)、[Logs / Supervisor Files and Gateway Log Buffer](https://docs.nvidia.com/openshell/observability/logs.md#where-logs-live)。

OCSF 不记录 credentials、tokens、环境变量和 stdin。Gateway exec command args 可选捕获；若命令行含敏感值，operator 应保持 capture off 或避免把 secret 放进 argv。来源：[OCSF Events / Gateway Mutation Records](https://docs.nvidia.com/openshell/observability/ocsf-events.md#gateway-mutation-records)。

**结论：**OpenShell 可成为主要的 security decision log，但不能独自满足“完整文件操作账本”。若用户需要逐次文件 IO 可追溯，需要另外研究 Linux audit/eBPF 或应用侧文件记录，同时避免让 Agent 伪造/遗漏审计；那会成为独立系统设计和运维目标。

## 5. ACP + DSH 接入形态

### 5.1 OpenShell 有可行的远程进程字节流接口

OpenShell 公共 API 定义 `ExecSandboxInteractive` 双向流：第一帧是 command/environment/workdir/tty 配置，随后发送 stdin 字节，返回 stdout/stderr bytes 与 exit status。TypeScript SDK 文档列出 streaming and interactive exec。理论上可让 ACP 子进程在 workload 中运行，把 DSH ACP transport 的 NDJSON 标准输入/输出映射到该 RPC 的 raw stdin/stdout stream，并令 `tty=false`，避免 terminal echo/control sequences。来源：[OpenShell proto](https://raw.githubusercontent.com/ai-openshell/openshell/main/proto/openshell.proto) 中 `ExecSandboxInteractive`、`ExecSandboxInput`、`ExecSandboxEvent`；[TypeScript SDK](https://docs.nvidia.com/openshell/sdk/typescript.md)。

这只是**接口层可行性推断**，尚未证明 OpenShell SDK 的具体 streaming API、非 TTY 字节保真、stdin EOF 语义、退出信号/后代清理、长连接恢复能满足 ACP transport。要验证这些，需本地 dummy ACP server 而非先接真实模型账号。

另一种官方形态是将 ACP server 作为 sandbox canonical main command；sandbox create/connect 能保持 main process 和 stdin，输出走 SSH tunnel。官方文档说创建命令按 stdin/stdout 流式连接，pipe 场景可不分配 TTY。但 DSH 作为 ACP client 如何稳定接管 canonical main process、在 DSH/plugin 重启后恢复 JSON-RPC 连接，仍需协议级原型测试。来源：[Manage Sandboxes / Create and Connect](https://docs.nvidia.com/openshell/how-it-works/sandboxes/overview.md#connect-to-a-sandbox)。

### 5.2 不能绕过的 DSH/ACP 接缝

当前仓库的 ACP provider 已按 DSH session 独立 ACP process、独立 MCP bridge，进程由 `AcpClient` 本机 `spawn(command,args,{stdio:['pipe','pipe','ignore']})` 拉起；Session 状态通过 `session/resume` 恢复。OpenShell 化需要把本机 process lifecycle 抽象成外部 ProcessHost，交代 sandbox create/exec/stop、policy creation/update、session-to-sandbox mapping 和错误分类。本仓事实见 [ACP delegate research](dsh-acp-command-execution-delegation.md) 与 [ACP runtime](../packages/acp-provider/src/runtime.ts)、[transport](../packages/acp-provider/src/transport.ts)。

| DSH/ACP 当前事实 | OpenShell 化后要解决的问题 |
|---|---|
| ACP 插件每个 DSH session 本机启动一个 ACP child process | 建立 DSH session → OpenShell sandbox/process 的持久映射；sandbox restart/ACP resume 要一致 |
| `AcpClient` 依赖本机三路 stdio pipe 和 POSIX process group signals | 用 `ExecSandboxInteractive` 或 canonical main process 接口替换；验证取消/stop/掉线不会漏进程或复放 JSON-RPC 请求 |
| MCP bridge 监听本机 `127.0.0.1:随机端口/mcp`，ACP `session/new/resume` 接收其 URL/token | 沙箱 network namespace 隔离后不能通过 `127.0.0.1` 访问 DSH host listener。需安全 tunnel/公开路由/反向通道，并保护随机 bearer、生命周期和活跃回合限制 |
| DSH 共享工作区和工具 cwd 是宿主路径 | OpenShell sandbox 有自己的 `/sandbox` workspace。要双向同步或把 DSH 工具改成同一远端工作区；host bind mount 可选但官方警告可能绕开隔离且需额外启用，不能默认当安全方案 |
| DSH session sandboxPolicy 当前转为 bwrap argv，并有 `danger-full-access`/read-only/workspace-write | 需要确定怎么将 policy roots/extra grants 映射成 OpenShell `read_write/read_only` policy；文件和 process grant 改动重建 sandbox，权限模式/恢复语义要重新设计 |
| MCP bridge 的工具调用经 DSH ToolExecutionPipeline，但 `bash` 硬排除 | 若保留 Host-side DSH tools，就要将 MCP bridge 网络/文件安全路由从 OpenShell workload接入；否则工具调用未处于同一 OpenShell boundary |
| CLI credentials/state 在 HOME/local state dirs | 确定 provider profile/placeholder 是否适配 AGY/Qoder auth；每个 DSH session 的 state 是否 sandbox-private、restart-resume 后如何保留 |

本仓精确细节：`packages/acp-provider/src/mcp.ts:115-215` 监听 `127.0.0.1`，将该 URL 和随机 bearer 注入 `mcpServers`；`src/transport.ts:53-65` 本地 spawn+pipe；`src/runtime.ts:443-472` 以 storage mapping resume ACP session。**已有公开 OpenShell API 看起来够承载子进程流，但 DSH 文件/MCP/生命周期粘合层不是现成的。**

### 5.3 一个潜在边界冲突

如果把 ACP backend 放在 OpenShell workload，但 DSH 文件工具/bash 仍在 host 执行，就会有两个执行环境：ACP direct actions 走 OpenShell；DSH MCP actions 走 host-side pipeline。要让一个策略权威覆盖所有路径，必须让 DSH tools 也在同一 sandbox 执行、建立一条受 OpenShell 管控的远程工作区/命令接口，或明确 DSH tools 在可信 Host 权限边界内由另外的控制系统管。只把 ACP process 移入 OpenShell 而不改 MCP/工作区接缝，不等于整个 ACP session 单一沙箱。

## 6. 本机平台与部署

官方 support matrix 列出 Linux Debian/Ubuntu amd64/arm64、macOS Apple Silicon + Docker Desktop；WSL2 experimental；native Windows MXC 在独立开发分支、未 production-qualified。**NixOS 没有在支持矩阵中**。v0.1.14 Linux 内核前置包括 Landlock ABI v3、nested seccomp user notification/ADDFD、进程内存访问 probe 和 `SO_BINDTODEVICE`。当前观测到 kernel 6.18.67 高于 Landlock 最低版本 6.2，但其余能力和 Docker/Podman daemon 仍须由 OpenShell 实际 admission probe 确认。来源：[Support Matrix](https://docs.nvidia.com/openshell/about/support-matrix.md#supported-platforms)、[Kernel Requirements](https://docs.nvidia.com/openshell/about/support-matrix.md#kernel-requirements)。

v0.1.14 Linux 最新发行没有 Debian/RPM package，官方 install script 在没有当前 Linux package 的版本上失败。安装文档列出的路径是 snap（需要 Docker Engine 且 Docker snap 不兼容）、container gateway 或手动 binary/runtime artifact。NixOS 上可以研究 declarative packaging 或使用现有 Docker/Podman runtime，但官方未验证 NixOS integration；本轮不改 flake。来源：[Installation](https://docs.nvidia.com/openshell/about/installation.md)、[Support Matrix](https://docs.nvidia.com/openshell/about/support-matrix.md)。

单机最低 CPU/RAM/disk 没有官方统一数值。OpenShell sandbox 可用 `--cpu` / `--memory` 请求限制，Docker/Podman会应用为 runtime limits；官方示例/运维 sizing 值不是最低需求。OpenShell architecture 每 sandbox 有 workload 与 supervisor；大规模情况下 supervisor/process/RAM overhead 需要自己测量。来源：[Manage Sandboxes / CPU and Memory](https://docs.nvidia.com/openshell/how-it-works/sandboxes/overview.md#cpu-and-memory)、[Architecture](https://docs.nvidia.com/openshell/about/architecture.md)。

## 7. 适配路径对比

| 路线 | 主要收益 | 主要代价/风险 | 证据状态 |
|---|---|---|---|
| A. ACP 后端留在 DSH 本机；仅 bwrap | 最少迁移，复用当前 session/cwd/MCP/审批；现已验证每 session bwrap 文件写隔离 | 普通 HOME 文件仍读、host 网络；无中央 network audit/provider credential injection；静默授权轮询延迟 | 当前实现已实现/复核 |
| B. ACP backend 远端运行于 OpenShell；DSH 做 control/ACP client | OpenShell 可统一 FS/process/network enforcement、credential placeholders、network proposals；审批权在 supervisor/operator，而非 ACP 工具 | ProcessHost/stdio、sandbox lifecycle、workspace mapping、MCP bridge、credential mapping 全要接；文件 policy startup-fixed；无逐次文件 audit | 架构上合理，没 runtime PoC |
| C. DSH UI/会话也整体搬进 OpenShell workload | 路径最一致，OpenShell 可包住整个 Agent 工具执行面 | 这接近替换/重构 DSH Host architecture；目前没有官方 DSH deployment/ACP provider integration evidence | 高风险、未评估迁移成本 |
| D. OpenShell 只包 DSH bash 命令，ACP provider 仍本机 | 可能让命令 execution 由 OpenShell policy 管理 | ACP file/system/CLI operations 留在边界外；DSH `cmd-permit`/MCP/approval paths仍要解冲突；不是全 session security | 不满足单一边界目标 |

## 8. 结论：符合到什么程度

### 与用户原则吻合的地方

- **权威不交给 Agent 工具：**OpenShell supervisor 在外部裁决，Agent 不能把某次 ACP permission answer 当作内核 enforcement。它可以作为独立统一 enforcement authority。
- **沙箱内少打扰：**已预先批准的工作区文件和进程行为直接运行，不需要 DSH 命令/文件逐条弹窗。
- **外连收敛：**默认 deny-by-default，rule 可按 process binary/host/method/path 控制；Network Advisor 可让越界请求进入集中 proposal review。provider credentials 仅发往绑定端点。
- **策略可审：**YAML policy、revision/load status、OCSF network/process/config/API records 都比现有 bwrap argv 更容易进入 central control/audit plane。

### 不能声称已经解决的地方

1. **全量文件审计：不满足。**无逐次文件 IO OCSF record，且导出 best-effort。
2. **文件越界交互审批：不满足现成闭环。**文件/process policy startup-only；deny 后必须改 policy/recreate sandbox，没有 native per-access proposal/approve API。
3. **完全无审批：需取舍。**Network Advisor default manual；auto 可减少打扰但会自动允许无凭据 public host proposals，且风险 prover 覆盖模型范围有限。网络严控与少打扰仍需平衡。
4. **ACP 后端统一接入：未证明。**OpenShell 能启动和交互式执行通用进程，但对 current Antigravity/Qoder ACP JSON-RPC、CLI auth、state path、ACP MCP bridge 和 DSH shared workspace 没有官方现成集成。
5. **NixOS / 资源：未证明。**NixOS 未列支持，稳定 Linux 安装路径有 package gap，最低资源值未公开。

**审慎判断：**如果“符合需求”指“将文件/网络/凭据边界从 Agent 工具权限中剥离，由 supervisor 强制执行，让已授权目录内的日常任务少弹窗”，OpenShell 值得做隔离 PoC。如果还要求“只靠 OpenShell audit 完整还原每次文件读写”，它当前明确不够。如果要求“文件越界时出一个统一审批并不重启 Agent”，v0.1.14 也没有这个能力。OpenShell 更像是中央策略执行面，不是一个把 DSH 原有逐操作批准流程自动继承过来的替代品。

本文不替用户选路线；要把任何路线变成合同，先完成 OpenShell 本机运行与 ACP exec-stream 的无账号 fixture PoC，并明确文件 audit gap 能否接受或是否要外加审计层。

## 一手来源

### OpenShell 官方文档 v0.1.14

- [Overview](https://docs.nvidia.com/openshell/about/overview.md)
- [Architecture](https://docs.nvidia.com/openshell/about/architecture.md)
- [Support Matrix](https://docs.nvidia.com/openshell/about/support-matrix.md)
- [Installation](https://docs.nvidia.com/openshell/about/installation.md)
- [Sandbox Policies](https://docs.nvidia.com/openshell/how-it-works/policies/overview.md)
- [Policy Schema](https://docs.nvidia.com/openshell/how-it-works/policies/schema.md)
- [Default Policy](https://docs.nvidia.com/openshell/how-it-works/policies/default-policy.md)
- [Manage Sandbox Policies](https://docs.nvidia.com/openshell/how-it-works/policies/manage-policies.md)
- [Network Rules](https://docs.nvidia.com/openshell/how-it-works/policies/network-rules.md)
- [Policy Advisor](https://docs.nvidia.com/openshell/how-it-works/policies/advisor.md)
- [Providers](https://docs.nvidia.com/openshell/how-it-works/providers/overview.md)
- [Provider Profiles](https://docs.nvidia.com/openshell/how-it-works/providers/profiles.md)
- [Manage Sandboxes](https://docs.nvidia.com/openshell/how-it-works/sandboxes/overview.md)
- [Sandbox Runtimes](https://docs.nvidia.com/openshell/how-it-works/sandboxes/runtimes.md)
- [Isolation Backends](https://docs.nvidia.com/openshell/extensibility/isolation-backends.md)
- [OCSF Events](https://docs.nvidia.com/openshell/observability/ocsf-events.md)
- [Logs](https://docs.nvidia.com/openshell/observability/logs.md)
- [Rust SDK](https://docs.nvidia.com/openshell/sdk/rust.md)
- [TypeScript SDK](https://docs.nvidia.com/openshell/sdk/typescript.md)

### OpenShell 官方源码/schema

- [OpenShell public gRPC API](https://raw.githubusercontent.com/ai-openshell/openshell/main/proto/openshell.proto) — `ExecSandboxInteractive`, raw stdin/stdout/stderr frames, control-plane authorization.
- [OpenShell CLI streaming implementation](https://raw.githubusercontent.com/ai-openshell/openshell/main/crates/openshell-cli/src/run.rs) — interactive exec stdin/output stream wiring.
- [Issue #1234: Landlock per-access denial events](https://github.com/ai-openshell/openshell/issues/1234) — supplementary source only; issue closure is not treated as proof of resolution.

### 本仓与 DSH

- [上一轮 ACP terminal/command delegation research](dsh-acp-command-execution-delegation.md)
- [ACP provider README](../packages/acp-provider/README.md)
- [ACP runtime](../packages/acp-provider/src/runtime.ts)
- [ACP process transport](../packages/acp-provider/src/transport.ts)
- [ACP MCP bridge](../packages/acp-provider/src/mcp.ts)
- [ACP session sandbox loop contract and review](../plans/20261226-acp-session-sandbox/1-session-isolation.md)
