# nono 是否适合替换 DSH bwrap 并承载 ACP 动态文件审批

调查日期：2026-12-26。核对对象为 nono 官方仓库 `v0.84.0`（2026-12-16）文档与源码，以及本仓 ACP 会话沙箱契约。调查只读；没有安装、运行 nono，也没有改宿主配置或业务代码。

## 结论

**nono 值得了解其沙箱机制，但 v0.84.0 不能完整满足当前 ACP 目标，也不适合直接替换 `bwrap-compositor`。** 它的动态文件审批仅覆盖部分已存在文件的 `openat` / `openat2`，而 DSH 当前整机只读可见性与 nono 动态写升级机制互相冲突；DSH 审批桥还需新增 host 插件，并处理活跃 turn 限制。不能据此把 ACP 权限全设为自动允许。

nono 在 Linux supervisor 模式下能用 seccomp user notification 拦截特定文件打开请求。满足条件时，审批后由 supervisor 注入 fd，ACP 进程不用重试；但初始权限不足、路径不存在或 syscall 不在拦截范围时不会形成通用审批流程。因此它只能支持一个受限的 one-shot `openat` 审批原型，**不能作为“执行时发现任意文件越界，然后交给 DSH 审批”的完整实现**。[nono Supervisor 文档](https://github.com/nolabs-ai/nono/blob/v0.84.0/docs/cli/features/supervisor.mdx)；[Approval Webhook Protocol v1](https://github.com/nolabs-ai/nono/blob/v0.84.0/docs/protocols/approval-webhook-v1.md)

## 对两项目标的判断

| 目标 | 判断 | 依据与缺口 |
|---|---|---|
| 用 nono 替换 DSH 原有 bwrap | **不能直接替换；即使新增 provider，也不是语义等价替换** | `bwrap-compositor` 当前验证固定 bwrap argv；nono 的显式读 allow-list、required deny 组、mount/elevation 互斥和 namespace 差异要求重新定义 ACP 沙箱契约。 |
| ACP 请求权限默认允许，由沙箱发现越界后交 DSH 审批 | **不能覆盖完整需求；仅有限 open 请求可能走审批** | webhook 只在特定 `openat/openat2` 分支触发；初始 Read 覆盖下的 Write 会直接拒绝，新建、rename 等不动态审批。DSH 还需新增同步桥接，并要求对应 Agent turn 活跃。 |
| 沙箱动态拦截路径 | **仅部分已存在路径的 open 可行** | Linux capability elevation 默认关闭，需显式打开；内核至少 5.14。只有初始 capability 匹配为可提升且未触发 deny/限流的已存在目标打开才提交审批。 |
| 把 ACP 原生权限请求全部自动放行 | **不建议启用** | ACP 协议许可和 OS 拦截并非一一对应；nono 当前不能兜住所有创建/删除/改名操作，也与 bwrap read-all 写升级目标冲突。 |

## nono 这条动态审批链具体做什么

nono Linux capability elevation 用 seccomp BPF 拦截 `openat` / `openat2`，读取目标路径并分类访问模式；对初始能力集已允许的操作快速继续，对可提升请求调用 `ApprovalBackend`。获批后 supervisor 自己打开目标，再用 `SECCOMP_IOCTL_NOTIF_ADDFD` 把文件描述符交给子进程，所以执行进程不需要理解 nono 协议或重试。[源码：`handle_received_filesystem_notification`](https://github.com/nolabs-ai/nono/blob/v0.84.0/crates/nono-cli/src/exec_strategy/supervisor_linux.rs#L422-L1004)；[文档流程](https://github.com/nolabs-ai/nono/blob/v0.84.0/docs/cli/features/supervisor.mdx#L29-L58)。

Webhook 是同步请求：nono POST 一次，服务回复 grant、deny 或 timeout；任何错误与超时都按拒绝处理。默认 webhook timeout 为 60 秒。request 带路径、访问模式、发起 PID、nono session id 和 request id，适配器能据此构造 DSH 审批项。[协议字段和默认值](https://github.com/nolabs-ai/nono/blob/v0.84.0/docs/protocols/approval-webhook-v1.md#L18-L36)；[源码请求类型](https://github.com/nolabs-ai/nono/blob/v0.84.0/crates/nono/src/supervisor/types.rs)。

对纯 webhook，nono Linux 可并发处理最多 64 个文件审批；超出上限的新请求会被拒绝。它只让提出请求的进程等待，不必冻结沙箱中所有其他进程。[Supervisor 文档](https://github.com/nolabs-ai/nono/blob/v0.84.0/docs/cli/features/supervisor.mdx#L118-L124)。不过 webhook 后端仍须满足 DSH UI 能异步等待用户的时限，并安全地区分重复请求、失联会话和迟到批准。

## 重要边界：不能把动态审批理解成所有写入都能升级

源码首先按初始能力集匹配路径与访问模式。如果路径在初始能力中但只有较窄权限（例如父目录已授予 read-only，却请求 write），它记录 `InsufficientAccess` 后直接拒绝；不会继续到 webhook。匹配时不会把覆盖路径不同的 read/write capability 合并；**任何覆盖目标的初始 Read 能力遇到 Write 请求，都会先落入 Insufficient 并直接拒绝**。因此用 `read ["/"]` 保持 bwrap 式整机可读时，越界写不可能升级到 webhook。[`supervisor_linux.rs` 初始 capability 分支](https://github.com/nolabs-ai/nono/blob/v0.84.0/crates/nono-cli/src/exec_strategy/supervisor_linux.rs#L628-L649)；[`match_initial_capability`](https://github.com/nolabs-ai/nono/blob/v0.84.0/crates/nono-cli/src/exec_strategy/supervisor_linux.rs#L2042-L2097)。

动态通知仅覆盖 `openat` / `openat2`；`open` / `creat`（若架构提供）、`mkdir`、`unlink`、`rename`、`truncate`、`execve` 等不在 v0.84.0 capability elevation 的同一审批路径中，仍由 Landlock 静态规则约束。[Linux seccomp filter](https://github.com/nolabs-ai/nono/blob/v0.84.0/crates/nono/src/sandbox/linux.rs#L2206-L2262)；[安全模型](https://github.com/nolabs-ai/nono/blob/v0.84.0/docs/cli/internals/security-model.mdx#L124-L134)。

越界目标如果不存在，源码会继续原 syscall，保留 ENOENT/ENOTDIR 语义；之后仍可能被 Landlock 拒绝。审批只针对已存在目标的单次打开。批准后 supervisor 按 Read/Write/ReadWrite 重新打开目标并注入 fd，但不会保留原始 open flags：例如 `O_TRUNC` 和 `O_APPEND` 不会生效，且创建被禁用。因此越界路径的直接截断写可能留下旧文件尾部，原子保存所需的新建临时文件和 rename 也不能靠这次审批完成。对于 ACP 编辑器，工作区静态写根内的原子保存可由 Landlock 允许；工作区外不能假定能审批完成保存。[missing-path handling](https://github.com/nolabs-ai/nono/blob/v0.84.0/crates/nono-cli/src/exec_strategy/supervisor_linux.rs#L709-L733)；[批准后重新打开目标](https://github.com/nolabs-ai/nono/blob/v0.84.0/crates/nono-cli/src/exec_strategy.rs#L4876-L4886)；[open flags](https://github.com/nolabs-ai/nono/blob/v0.84.0/crates/nono-cli/src/exec_strategy.rs#L5067-L5078)。

收到 `grant_session` 对文件请求没有持久授权效果：文件路径处理只为当前请求注入 fd，没有更新初始 capability 或会话缓存；后续 open 仍可能再次请求。动态批准的 fd 一旦交给子进程，后续读写不经过 open 拦截；撤权需要终止 nono supervisor 与 ACP 进程树，不能只关闭审批通道。[文件请求完成路径](https://github.com/nolabs-ai/nono/blob/v0.84.0/crates/nono-cli/src/exec_strategy/supervisor_linux.rs#L899-L1004)；[approval decision 语义](https://github.com/nolabs-ai/nono/blob/v0.84.0/crates/nono/src/supervisor/types.rs#L242-L259)。

## 能否接入 DSH 审批

**协议层可以接，但不能直接复用 DSH 的 HTTP webhook，也不能假定现有 ACP 文件授权服务能处理 nono 请求。** nono 需要同步收到 grant/deny；DSH 没有外部 HTTP 审批端点，`ctx.webhookRuntime` 是入站交付建会话机制，不会等待审批结果。可行方向是 DSH host 插件加每会话 Unix socket，再在对应活跃 Agent turn 内调用 `ctx.approval.request()`；但该 API 是 one-shot 且要求 turn 已打开。没有活跃 turn、answerer 不可用或策略为 never 时必须拒绝。因此桥接在协议上可做，运行时条件与 UI 关联仍是原型的关键风险。[DSH approval subsystem](https://docs.deepseek-ai/dsh/blob/v0.2.2-rc.5/docs/subsystems/approval.md)；[本仓 ACP prompt 权限桥](../packages/acp-provider/src/runtime.ts#L559-L576)。

**DSH 没有内建供外部守护进程调用的 HTTP 审批 webhook。** 安装版 DSH 0.2.2-rc.5 的 `ctx.approval.request()` 是进程内 service，且要求 turn 已打开；它会经过 `approval/request` waterfall，由现有插件 answerer 或 UI 通道处理。nono 的 webhook adapter 因此不能只把 HTTP JSON 转发给一个现成 endpoint：它需要在 DSH host 插件内找到对应 ACP 活跃 turn，再发起 DSH 审批请求；若请求发生在 turn 外，当前 API 会不可用。ACP 自身现有 `session/request_permission` 桥接也只在对应活动 prompt 内可用。实际能否让每个 nono syscall 审批稳定复用 DSH UI，要做小型集成原型验证。

当前 ACP 权限实现会自动批准部分工作区写入与安全只读操作，其余请求再调用 DSH approval service。将 ACP 原生请求默认许可后，OS 沙箱仍可以兜住部分越界 `openat`，但不代表所有 ACP 工具动作都会落到这个 syscall 路径；权限策略要明确将“原生协议许可”限制在已具备 OS 强制边界的 per-session 进程里。

现有 DSH 接口定位：安装版 `@deepseek-ai/dsh-sandbox` 定义 `SandboxProvider.confine(argv, policy, signal)`，返回 argv、enforcement 和 runner failure 规则；失败码包含 `SANDBOX_UNAVAILABLE`。ACP 目前通过该接口和 compositor 生成整进程启动 argv。审批则通过 `ctx.approval.request(...)` 与 `approval/request` waterfall，不是 HTTP 服务。当前 ACP 在活跃 prompt 内才把协议权限申请映射到 DSH；非活跃阶段返回 unavailable。上述接缝可作为 adapter 设计起点，不能直接假定外部 nono supervisor 能调用它。

## 换掉 bwrap 的实际工作

DSH 确实有抽象 sandbox provider seam，但**本仓 ACP 当前还把 `bwrap` 写死在 contract 验证中**：compositor 校验 runner 必须是裸 `bwrap`、固定 stock profile、完整 enforcement 与原命令尾；`session-tmp`、`toolchain-access` contributors 也检查 `runner === 'bwrap'`。因此目前没有“只改配置就让 nono 接管 ACP”的路径。[本仓会话沙箱 contract](../plans/20261226-acp-session-sandbox/1-session-isolation.md#L14-L27)

此外，nono 与当前 bwrap 基线不是等价 profile：bwrap 只读暴露 `/`，而 nono 是显式 Landlock capability allow-list，且默认凭据 deny 组会与整机 read root 冲突；nono 的初始 Read 覆盖还会阻断同路径的动态 Write 升级。nono 的 mount isolation 又不能与 capability elevation 同时启用，无法直接复现当前 `/tmp` 隔离和挂载贡献者；nono 也没有 bwrap 使用的 PID namespace 等价项。因此即使写 runner/provider，仍要先选定新的读可见性、临时目录和进程隔离契约，不能宣称无损替代。[nono namespace isolation 限制](https://github.com/nolabs-ai/nono/blob/v0.84.0/docs/cli/features/namespace-isolation.mdx#L105-L120)；[nono 默认 policy](https://github.com/nolabs-ai/nono/blob/v0.84.0/crates/nono-cli/data/policy.json#L7-L33)。

可选迁移方式有三种：

1. **bwrap 兼容 shim**：可做参数翻译原型，但不能凭 shim 保留 bwrap 的安全语义；read-all、mount、PID namespace 与 elevation 的差异仍然存在。不能将它当成可直接部署的替换方案。
2. **正式替换 provider**：在 DSH sandbox provider 层引入 nono runner，并修改 ACP/compositor/contributors 的 bwrap 断言，让它们依赖通用 runner contract。架构更清楚，但必须完整重做读写策略、进程隔离、临时目录、状态目录与安全失败识别。
3. **只替换 ACP runner**：让 ACP 独立调用 nono，其余 DSH 工具继续 bwrap。可以隔离实验范围，但仍要处理当前 compositor 的 runner 假设，并接受新的 ACP 沙箱契约。

以上是按安装版 DSH 源码和本仓实现整理出的适配路径；尚未验证 nono profile 能否无损表达 DSH 当前所有 mount、状态目录、workspace 临时挂载和工具链贡献者语义。

## 建议的最小原型验收

1. fixture ACP 在受限目录读写无需 DSH 弹窗；访问外部现存文件触发 nono webhook，并显示准确 DSH session、路径和读写意图。
2. DSH 批准后同一个阻塞 syscall 成功完成，ACP 不需要人工/模型重试；拒绝、取消、timeout、DSH 重启时操作失败，沙箱不得无隔离继续。
3. 测试 read-only root 上的 write、未存在文件、`O_CREAT`、临时文件加 atomic rename、mkdir/unlink/rename、symlink、hardlink 和 `/proc`；记录哪些会触发 webhook、哪些只能 deny。
4. webhook 并发、重复 request id、已取消 session 的迟到回答、审批超时和 supervisor 退出都不串会话、不泄漏 fd。
5. 撤销 DSH 权限时终止 ACP+nono 进程树并以新策略恢复 ACP session；确认已授权的打开 fd 不能越过撤权终止。
6. 在实际 NixOS 主机与 DSH 的运行容器/用户服务环境验证 nono 需要的 Linux 特性；官方 capability elevation 最低 kernel 版本为 5.14。[官方文档](https://github.com/nolabs-ai/nono/blob/v0.84.0/docs/cli/features/supervisor.mdx#L73-L82)。

## 总结建议

**nono v0.84.0 不满足“保留 bwrap 当前读可见性，同时让 ACP 越界文件操作交 DSH 动态审批”的完整需求。** 它值得保留为受限能力的研究候选，但不能据此推荐为下一轮默认首选。它只可能对特定、已存在目标的 `openat/openat2` 做 one-shot 批准；整机只读能力会让写升级直接拒绝，创建与原子替换也不在动态批准闭环中。DSH 审批桥接在协议上可实现，但需要新增 host 插件和会话绑定 socket，并受 live turn / one-shot 约束。

若仍要验证，只做隔离的 ACP fixture：先将静态读根缩到不覆盖待动态写目标的最小范围，静态工作区写根负责正常新建和原子保存；动态范围只测试已存在文件的打开，并验证 `O_TRUNC`/`O_APPEND` flags 差异、live-turn 审批、失败关闭和撤权杀进程。若产品要求动态允许工作区外的新建、rename/unlink 或保留 bwrap 的整机只读可见性，则应先找其他机制或调整需求，不应继续把 nono 当作该闭环的实现方案。ACP 原生权限不能因此一概自动批准；是否默认许可必须等独立沙箱边界和后端工具覆盖被验证后再定。

## 主要一手来源

- [nono v0.84.0 Supervisor 文档](https://github.com/nolabs-ai/nono/blob/v0.84.0/docs/cli/features/supervisor.mdx)
- [nono Approval Webhook Protocol v1](https://github.com/nolabs-ai/nono/blob/v0.84.0/docs/protocols/approval-webhook-v1.md)
- [Linux supervisor `openat`/`openat2` 通知实现](https://github.com/nolabs-ai/nono/blob/v0.84.0/crates/nono-cli/src/exec_strategy/supervisor_linux.rs)
- [批准后打开与 FD 注入实现](https://github.com/nolabs-ai/nono/blob/v0.84.0/crates/nono-cli/src/exec_strategy/supervisor_linux.rs)
- [nono capability request / approval 类型](https://github.com/nolabs-ai/nono/blob/v0.84.0/crates/nono/src/supervisor/types.rs)
- [本仓 ACP 会话沙箱 contract](../plans/20261226-acp-session-sandbox/1-session-isolation.md)
