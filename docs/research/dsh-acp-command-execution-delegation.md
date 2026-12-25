# 调研：ACP 命令执行委托能否复用 DSH 权限闭环

调研日期：2026-12-26。对象：DSH `0.2.2-rc.5`、本机 Antigravity CLI `1.5.29`、Qoder CLI `1.1.110`、ACP v1 terminal capability。只读源码、官方文档和本机初始化探针；没有真实账号 prompt，没有发送会执行命令的请求，也没有改业务代码或宿主配置。

## 结论

**ACP v1 有通用的客户端命令执行接口，但它不能要求 Agent 停用自带的 shell 工具。** 对当前两个后端，本机证据都没有显示它们把命令执行委托给 ACP `terminal/*`：Qoder 读取 `clientCapabilities.terminal` 后用于工具调用输出的终端呈现；Antigravity 1.5.29 的 ACP 文档与静态二进制检查都没有发现终端执行委托。ACP v2 的预览提案还建议移除 v1 的客户端执行接口，理由是 Agent 与 Client 两侧采用不广。

DSH 的“在当前沙箱先执行，拒绝后才申请扩大权限”可以沿 DSH `bash` 工具复用。要避免双入口，必须同时把后端自己的 shell 路径可靠地限制或禁用；这需要后端专属配置/Hook，不能只靠 `terminal: true`。现有证据下，Qoder 提供了工具集限制选项，Antigravity 1.5.29 没有通用的命令工具移除选项，而且该版本 ACP 忽略保存的 permission rules 是 1.5.30 才修复的问题。故目前不能承诺“一套标准 ACP terminal 接入即可跨后端实现唯一入口、安全和少打扰”。

建议把后续实现方向分成两个可验证条件：

1. 只有在某后端已证明原生命令工具不可执行时，才考虑将 DSH `bash` 暴露给该 ACP session，并通过现有 DSH 工具管线执行。
2. 对不能稳定关掉原生命令工具的后端，继续使用其 ACP permission 流并保留 DSH bwrap 进程边界；不要同时开放第二条可执行命令的 DSH 工具。

这条路径复用了 DSH 审批，但**不等同于 ACP `terminal/*` 通用委托**。它仍需按后端验证禁用效果、命令拒绝后的模型行为，以及文件操作能否同样交给 DSH。

## 1. ACP v1 提供什么

ACP v1 的 `initialize.params.clientCapabilities.terminal` 是一个客户端能力声明。只有值为 `true` 时，Agent 才能调用客户端提供的 `terminal/*` 方法；缺失或 `false` 时，规范要求 Agent 不得调用。见官方 [Initialization](https://agentclientprotocol.com/protocol/v1/initialization.md) 与 [Terminals](https://agentclientprotocol.com/protocol/v1/terminals.md)。

`terminal/create` 把 `sessionId`、`command`、`args`、`cwd`、`env` 交给客户端启动；随后 Agent 通过 `terminal/output`、`terminal/wait_for_exit`、`terminal/kill`、`terminal/release` 管理这个执行。v1 没有 `sandbox_permissions` 或 DSH permission mode 字段。规范要求客户端自行检查完整命令、参数、环境和 cwd；Agent 的 `session/request_permission` 不能替代客户端的检查。

`session/request_permission` 是 Agent 在执行工具前可选择调用的授权请求，回执是客户端选择的 permission option。它不是工具路由声明，也没有规定收到拒绝后应由客户端扩权或重试。见 ACP 官方 [Tool Calls](https://agentclientprotocol.com/protocol/v1/tool-calls.md)。因此，单独响应 `terminal: true` 不代表：

- Agent 会改用 `terminal/create`；
- Agent 的原生 execute/Bash 工具会从工具集中消失；
- 一次 bwrap 拒绝会自动转成 DSH 扩权审批；
- 客户端会安全地重放被拒命令。

### ACP v2 的方向风险

ACP 仓库的 v2 RFD 建议删除顶层 `clientCapabilities.terminal` 与 v1 `terminal/*` 方法，并说明该接口在 Client 与 Agent 两端都没有广泛采用。该文档标为 Preview，属于提案，**不是已经生效的 v2 规范**；v1 仍保留这套接口。它说明把通用执行架构押在 terminal v1 上存在协议演进风险。来源：[ACP v2 terminal RFD（Preview 修订）](https://github.com/agentclientprotocol/agent-client-protocol/blob/c0945895a63233bfdbdf95990104c11f5d8d8991/docs/rfds/v2/client-filesystem-terminal-capabilities.mdx)。

## 2. DSH 官方 Bash 闭环及其边界

DSH `bash` 工具按当前会话 `sandboxPolicy` 先执行命令。沙箱拒绝会作为策略拒绝返回，并明确提示模型不要换路重试；工具 schema 同时接收 `sandbox_permissions` 与 `justification`。模型之后发起一个新的、带扩权字段的 DSH `bash` 调用时，DSH 在该新调用执行前经审批服务裁决，再把批准的模式传给 shell executor。源码：

- [dsh-tool-bash/src/index.ts:93–102](</nix/store/za6gf39bfiiirmflav2sd8qiz7q1x5jm-dsh-0.2.2-rc.5/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-tool-bash/src/index.ts:93>)：拒绝 marker 与不应绕路重试的描述。
- [dsh-tool-bash/src/index.ts:414–425](</nix/store/za6gf39bfiiirmflav2sd8qiz7q1x5jm-dsh-0.2.2-rc.5/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-tool-bash/src/index.ts:414>)：扩权参数只属于 Bash tool schema。
- [dsh-tool-bash/src/index.ts:233–267](</nix/store/za6gf39bfiiirmflav2sd8qiz7q1x5jm-dsh-0.2.2-rc.5/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-tool-bash/src/index.ts:233>) 与 [index.ts:502–520](</nix/store/za6gf39bfiiirmflav2sd8qiz7q1x5jm-dsh-0.2.2-rc.5/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-tool-bash/src/index.ts:502>)：新调用的扩权审批及按批准策略构造 shell request。
- [dsh-shell/src/types.ts:31–43](</nix/store/za6gf39bfiiirmflav2sd8qiz7q1x5jm-dsh-0.2.2-rc.5/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-shell/src/types.ts:31>)：低层 executor 结果可区分 sandbox denied 与 runner failure。

DSH 不会由宿主自动重放先前的拒绝命令。模型可以另发一个新的调用；如果旧命令已经部分产生副作用，这仍要求模型正确理解拒绝并避免重复操作。

现有 `dsh-api-terminal-controller` 是 DSH 浏览器里的持久交互 shell：`AgentTerminalRequest` 输入 shell preference、cwd 和 policy，产出可持续读写的 TTY handle；不是 ACP `terminal/create` 那种任意 `{ command, args, env }` 的一次性执行接口。见安装版 [agent.d.ts:17–34](</nix/store/za6gf39bfiiirmflav2sd8qiz7q1x5jm-dsh-0.2.2-rc.5/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-api-terminal-controller/lib/types/agent.d.ts:17>)。DSH 的低层 `ShellExecutor` 确实能按 sandbox policy 跑单条命令，但直接调用它不等于走 Bash tool 的 `sandbox_permissions` 审批链。

## 3. 当前 ACP 插件接缝

本仓 ACP transport 当前：

- `initialize` 发送 `clientCapabilities: {}`，没有声明 terminal；[runtime.ts:606–609](../../packages/acp-provider/src/runtime.ts#L606)。
- 只接收 `session/request_permission` 和 `session/update`；其他 Agent 发来的 request 方法返回 JSON-RPC `-32601 Method not supported`；[transport.ts:178–200](../../packages/acp-provider/src/transport.ts#L178)。
- MCP bridge 把 `bash`、`read`、`write`、`edit` 等工具列入硬排除项，`allow` 配置也不能覆盖；[mcp.ts:39–40](../../packages/acp-provider/src/mcp.ts#L39)、[mcp.ts:235–250](../../packages/acp-provider/src/mcp.ts#L235)。
- ACP `execute` permission evidence 可被 `cmd-permit` 和 `auto-permit` 消费；当前审批在后端执行前触发，文件 read/edit/search 部分则由 ACP provider 自己依据 DSH policy 判定；[README.md:51–63](../../packages/acp-provider/README.md#L51)。

因此，当前接入既没有 ACP terminal client handler，也没有通过 MCP 暴露 DSH Bash。

## 4. 当前两个后端

| 后端/版本 | ACP terminal 执行证据 | 原生命令工具与限制 | 结论强度 |
|---|---|---|---|
| Antigravity CLI 1.5.29 | 本机 `initialize` 在声明 `terminal: true` 后正常返回 ACP capabilities；这只证明它接受 initialize，不能证明会调用 `terminal/*`。官方 ACP 文档讲 ACP 的模式、权限交互与 terminal authentication，没有记录客户端 terminal 执行委托；本机 1.5.29 二进制静态检查未找到 `terminal/create/output/wait_for_exit/kill/release` 方法字符串。 | 原生命令工具为 `run_command`。`agy acp --help` 没有通用 `--tools` / `--disallowed-tools` 选项。Google 官方 1.5.30 changelog 写明“修复 agy acp 忽略 settings.json 保存的 allow/deny/ask permission rules”；本机仍是 1.5.29，因此不能把 `permissions.deny` 当作当前 ACP 的可靠关停方式。官方 Hooks 文档提供 `PreToolUse` 的 deny/ask 等规则，但本调查没有在 1.5.29 ACP 里实测 Hook 能否可靠阻止每次原生 `run_command`。 | **没有证据支持 terminal 委托；无通用禁用开关。** Hook 是需进一步验证的拦截候选，不能说已移除工具或证明单入口。 |
| Qoder CLI 1.1.110 | 本机在 `initialize` 中声明 terminal 后，ACP 连接成功并返回 agent capabilities。静态二进制分析显示 `clientCapabilities.terminal` 只进入 shell 工具输出呈现（ACP `tool_call` terminal content / metadata）；没有找到 Agent 端调用 `terminal/create` 等请求的调用点。官方 ACP 页泛称文件与终端可使用 IDE capability，与安装二进制观察存在差异；这里优先记实际安装版本的静态证据，并保留未覆盖路径的可能性。 | 内置工具为 `Bash`。官方 Qoder 权限文档说明 `--tools` 仅保留所列内置工具、未列者拒绝，并有 `--disallowed-tools`；安装二进制静态检查显示 `--tools` / allow/deny / permission mode 继续进入 ACP 配置构造。真实 ACP prompt 未跑，因此还没端到端确认这些 flag 在每个 session 的最终效果。 | **terminal 执行委托未证实，静态证据显示 capability 只改输出呈现；有原生工具限制的候选。** 需补无真实账号的隔离集成测试。 |

### 本机探针边界

本机已重新核验：`agy --version` → `1.5.29`，`qodercli --version` → `1.1.110`。

对两者都只发了 ACP `initialize`，并声明 `clientCapabilities.terminal: true`；没有创建 session、没有发 prompt、没有调用模型、没有读入真实 HOME/login state。探针分别把 `HOME`（以及 Qoder 的 `QODER_CONFIG_DIR`、Antigravity 的 `XDG_CONFIG_HOME`）指向 `$DSH_SCRATCH/acp-auth-research/` 临时目录。Qoder 启动参数带 `--tools 'Read,Grep,Edit'`，收到了 1.1.110 的 initialize response；ACP server 因等待后续 stdio request，被 12 秒 timeout 清理，退出码 124。Antigravity 也返回 1.5.29 initialize response。**没有 prompt 就无法观察 Agent 是否选用 terminal 或原生工具；本机探针不构成终端路由或 flag 效果的 runtime 证明。**

安装版二进制静态结论基于以下文件（不是源码构建）：

- [agy 1.5.29 二进制](/nix/store/va6348h12jd70d61g1jbladpkjpkz511-antigravity-cli-1.5.29/bin/agy)：`agy acp --help`、字符串与方法名静态检查。
- [qodercli 1.1.110 二进制](/nix/store/pgbyl7p4qgivjzwif035bdllbvjgx5kv-qoder-cli-1.1.110/bin/qodercli)：strings 与 bundle call-site 静态分析；任务板记录的偏移约 168,397,547（ACP modes）、168,421,515（terminal capability read/use）、168,422,063 起（permission request flow）。二进制静态分析可证明观察到的解析/调用点，但“未发现”不是对所有动态路径的形式证明。

## 5. 可行路线与问题

### A. 直接实现 ACP v1 `terminal/*` client

能把 DSH 客户端的命令检查前置到实际执行入口，理想状态下由 DSH sandbox policy 约束所有经客户端 terminal 的命令。但当前两家安装版都没有执行委托证据，v1 也没有声明权限档位/扩权字段。因此单做 client handler 既不能迫使 Agent 使用它，也不能单靠协议建立 DSH Bash 扩权闭环；还要分别证明原生 execute 已被后端关闭或挡住。

### B. 将 DSH `bash` 作为唯一 MCP 命令入口

MCP `bash` 可以经过现有 DSH `ToolExecutionPipeline`，直接复用 DSH Bash 的 sandbox denial、`cmd-permit`、`auto-permit` 和用户审批。它和 ACP `terminal/*` 是两种接缝。需要先让每个后端的原生 shell 不能执行：Qoder `--tools` 是文档化候选；Antigravity 1.5.29 的可靠关停方法尚未验证。即使命令路径打通，文件工具仍要验证能否通过 ACP v1 `fs/*` 委托或 DSH permissions 处理，不会自动随 Bash 一起接管。

**这条路线有机会复用 DSH 官方执行与审批，减少 ACP 自建规则；但当前还不能叫通用方案。** 成败取决于两家后端原生工具关停是否稳定，并确认 ACP agent 真正转去调用 MCP Bash。

### C. 继续 ACP 原生 permission adapter

这条路已经跨当前两个后端工作，但审批在执行前，且本仓仍需解析 ACP 工具证据与文件路径；它没有 DSH Bash“先跑、越界后再提权”的相同语义。它可作为不能切换到 DSH Bash 的后端兼容层，不能算彻底消除权限规则维护。

## 建议下一闭环

不要先写通用 terminal runtime 或修改默认审批。先做一个**单入口可行性验收**：

1. 在 Qoder ACP 中用 `--tools` 禁掉内置 `Bash`，只给 ACP 暴露 DSH Bash MCP；验证无害命令确实只到 DSH Bash、沙箱拒绝回给 Agent、带 DSH 扩权字段的新调用走原生审批、被拒调用没有插件自动重放。
2. 在 Antigravity 1.5.29 中先用 `PreToolUse` deny 钩子封住 `run_command`，再验证它是否仍能只通过 DSH Bash MCP 完成同一流程；另外查清 1.5.30 ACP permission fix 对 `permissions.deny` 的实际影响。若 1.5.29 Hook 不稳定，须报告真实阻塞，不得假称通用。
3. 单独验证 ACP file access：Qoder 是否会在 client `fs` capability 下把读写交给 Host；Antigravity 是否有等效标准接缝。命令用例过关不能代替文件权限验收。

自动判定的核心证据是：原生 shell 被禁用/拒绝；命令只经 DSH pipeline；sandbox denied 没有修改越界文件；扩权由 DSH 原审批裁决；实际执行发生在新调用中且 adapter 不重放旧命令。后端返回/重试协议需用本地 fixture 验证，真实账号端到端是否需要额度应另行确认。

## 仍未验证

- Antigravity 1.5.29 `PreToolUse` Hook 对 ACP `run_command` 的有效性、settings rule 忽略修复在 1.5.30 的精确版本行为。
- Qoder `--tools` / `--disallowed-tools` 在 ACP 多 session 中是否按官方文档完整禁用内置 Bash；探针没有发 prompt。
- 两家后端在 DSH Bash denial 后会如何组织后续 permission request、模型是否会重发同一/部分重复命令。
- 真正执行级单入口与文件 `fs/*` 委托；现有本机探针只做了 initialize。
- ACP v2 RFD 是否会成为最终规范；当前只是 Preview 提案。

## 一手来源

### ACP
- [ACP v1 Initialization](https://agentclientprotocol.com/protocol/v1/initialization.md)
- [ACP v1 Terminals](https://agentclientprotocol.com/protocol/v1/terminals.md)
- [ACP v1 Tool Calls](https://agentclientprotocol.com/protocol/v1/tool-calls.md)
- [ACP v2 client filesystem/terminal RFD，Preview revision](https://github.com/agentclientprotocol/agent-client-protocol/blob/c0945895a63233bfdbdf95990104c11f5d8d8991/docs/rfds/v2/client-filesystem-terminal-capabilities.mdx)

### DSH 当前安装版
- [dsh-tool-bash/src/index.ts](</nix/store/za6gf39bfiiirmflav2sd8qiz7q1x5jm-dsh-0.2.2-rc.5/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-tool-bash/src/index.ts>)
- [dsh-shell/src/types.ts](</nix/store/za6gf39bfiiirmflav2sd8qiz7q1x5jm-dsh-0.2.2-rc.5/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-shell/src/types.ts>)
- [dsh-api-terminal-controller agent terminal contract](</nix/store/za6gf39bfiiirmflav2sd8qiz7q1x5jm-dsh-0.2.2-rc.5/lib/node_modules/@deepseek-ai/dsh/node_modules/@deepseek-ai/dsh-api-terminal-controller/lib/types/agent.d.ts>)

### 后端官方资料
- [Antigravity ACP](https://antigravity.google/docs/ide/extensions/acp/)
- [Antigravity permissions](https://antigravity.google/docs/permissions/)
- [Antigravity Hooks](https://antigravity.google/docs/hooks/)
- [Antigravity CLI reference](https://antigravity.google/docs/cli/reference/)
- [Antigravity CLI changelog](https://github.com/google-antigravity/antigravity-cli/blob/main/CHANGELOG.md)（需注意 main 版本快于本机 1.5.29；1.5.30 项仅作版本差异证据）
- [Qoder ACP](https://docs.qoder.com/cli/acp)
- [Qoder permissions](https://docs.qoder.com/cli/permissions.md)
- [Qoder CLI reference](https://docs.qoder.com/cli/cli-reference)
