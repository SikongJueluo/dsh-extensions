# Loop contract: ACP 外部命令审批治理、决策可见性与目录缓存（Loop 8）

## Final goal

让 `dsh-acp-provider` 的所有 ACP 后端在 DeepSeek Harness 内拥有与原生会话一致的审批降噪体验、清晰可查的决策留痕与无感瞬切的预设切换体验。

## Starting point

- Loop 1–7 已完成并在本地提交栈验收闭环（详见 [1-preset-kit-and-plugin-sync.md](1-preset-kit-and-plugin-sync.md) 至 [7-acp-links-context-and-mcp-media.md](7-acp-links-context-and-mcp-media.md)）。
- 真机使用与代码排查暴露出两类高体感痛点：
  1. **ACP 审批过严且完全静默**：
     - [packages/auto-permit/src/judge.ts](../../../packages/auto-permit/src/judge.ts) 的原生提示词面向 DSH bwrap 沙箱越界提权，其中的 `Cache ceiling` 强制 DEFER 规则会把写 `~/.pnpm-store` / `~/.cargo` / `~/.uv` / `~/.cache` 等工具链公共缓存的命令一刀切退回人工（原生会话依赖 `toolchain-access` 沙箱，但 ACP 命令在子进程内部执行，不走 DSH bwrap）；同时要求用户消息逐条点名目标，导致 `workspace-write` 下日常构建/测试命令频繁弹窗；
     - Loop 3 为防止 `agent.inject()` 向 `inbox.nextStep` 塞消息触发多余 `session/prompt`，在 [approval.ts](../../../packages/acp-provider/src/approval.ts) 设了 `suppressNotice: true`，导致 `cmd-permit` / `auto-permit` 放行与退回均完全静默，界面上看不出是否经过审批链；
     - `@deepseek-ai/dsh-user-approval` 的 `ApprovalRequest` 为只读同进程对象（不可原地改写 `req.reason`），而 `@deepseek-ai/dsh-session` 的 `appendPluginRecord`（`ignorable`）可在不污染 `deriveMessages()` 与 `inbox` 的前提下持久化并实时投影到对话流。
  2. **Qoder 真机实测的两处小摩擦**：
     - `qodercli 1.1.105` 虽下发 `reasoning_effort = "none"`，但实测发给 `smodel`（`generation.reasoning.enabled = false`）会被 Qoder 上游直接返回 HTTP `400: Error in upstream response`（切到 `low` 立即正常）；
     - [runtime.ts](../../../packages/acp-provider/src/runtime.ts) 目前仅在存活子进程代次（`gen.catalog`）缓存目录，冷启动或 10 分钟空闲回收后首次切到 `Qoder` 需等待 ~600ms 拉起 `qodercli --acp` 探完目录后才能切换模型栏；另核实 `@deepseek-ai/dsh-storage-domain` 修改既有域 `version` 会触发旧库 `version-mismatch`，因此目录缓存需使用独立 storage domain。
- 本轮涉及 `packages/auto-permit`、`packages/cmd-permit`、`packages/acp-provider`（含纯事件浏览器半插件，继续保持零 UI / 零 CSS）及按需复用的 `packages/ui`（如 `tool-call-node` 扩展），遵循 [AGENTS.md](../../../AGENTS.md)、[comment-policy.md](../../decisions/comment-policy.md)、[quality-gates.md](../../decisions/quality-gates.md) 与宿主边界（不改 `~/.dsh` 或 Nix flake）。

## Minimum closed loop

- **Endpoint**：
  1. 在 `packages/auto-permit` 中为外部 ACP 命令建立与原生 `bash` 严格隔离的审查分支（`EXTERNAL_SYSTEM_PROMPT` / `dsh-auto-permit-external-v1`），保留全部硬安全底线并解除对工作区日常开发命令与工具链公共缓存写的误杀；原生 `bash` 提权路径一字不动；
  2. 在 `acp-provider` / `cmd-permit` / `auto-permit` 之间新增零包依赖的可选决策回调 `recordApprovalDecision(req, decision)`，由 `acp-provider` 落盘为有界 `ignorable` 记录 `plugin:acp-provider/approval-decision`（不进 `deriveMessages()` / `inbox`），并在浏览器半插件按 `toolCallId` 将决策摘要关联标注到对应命令的 `ToolRow`（无匹配 `tool_call` 时兜底为紧凑 `ToolResultNode` 行，继续保持零 UI / 零 CSS）；
  3. 在 `packages/acp-provider` 中为 `qoderDialect.parseCatalog` 屏蔽 `id === 'none'` 思考档位，并新增独立 storage domain `acp_provider_catalog`（`version: 1`）按 `(backendId, command, args)` 持久化缓存最近一次探测的 `AcpCatalog`，实现跨空闲回收与重启的 preset 瞬切。
- **Boundary**（本轮显式排除或推迟）：
  - 不给 ACP 子进程包 `bwrap` 或实现 ACP `terminal/*` / `fs/*` 委托（属独立架构专题，不入本轮）；
  - 不修改原生 DSH `bash` 提权的 `SYSTEM_PROMPT`（`dsh-auto-permit-v8`）、`Cache ceiling`、`isHighRisk`、`container-guard` 与既有 `deliverNotice` 行为；
  - 不新增前端自定义 React 组件或 CSS 到 `packages/acp-provider/src/client/`；
  - 不修改现有 `acp_provider`（`version: 1`）storage domain 的版本号或表结构；
  - 不修改 `~/.dsh`、Nix flake 或 `pkgs.dsh-spinejit`。

## Interface and decisions

### 1. 不可逆架构决定

- **`auto-permit` 外部命令独立审查分支**：
  - 原生 `SYSTEM_PROMPT`（`PROMPT_VERSION = 'dsh-auto-permit-v8'`）保持完全不变；
  - 新增 `EXTERNAL_SYSTEM_PROMPT`（`EXTERNAL_PROMPT_VERSION = 'dsh-auto-permit-external-v1'`），**仅当 `evidence.external === true`**（仅由 `answerExternalCommand` 构造并传入，原生 `bash` 永远不置位）时使用：
    - 保留全部硬底线：`isHighRisk` / `denyShape`、`danger-full-access` 退回人工、写/删目标严格限于 `authorized_writable_roots`（`read-only` 时无写权限）、静态引用脚本/Makefile 先通读、容器边界规则、禁止写凭证与配置目录（`~/.ssh`、`~/.gpg`、`~/.npmrc`、`~/.gitconfig`、`~/.aws`、`~/.netrc`、`~/.dsh`、`~/.qoder`、`~/.gemini` 等）；
    - 放宽两点：① 工作区内常规只读检查与开发/构建/测试/格式化命令符合当前任务意图即允许放行，不要求用户逐条显式点名具体命令；② 工具链公共缓存写入（`~/.pnpm-store`、`~/.cargo`、`~/.cache`、`~/.uv`、`~/.npm`、`~/.gradle/caches`、`~/.m2/repository`、Go 模块缓存、`$XDG_RUNTIME_DIR` 锁文件）不再触发 `Cache ceiling` 强制 DEFER。
- **跨 3 包零依赖决策回调与 `ignorable` 留痕**：
  - 严禁原地修改只读的 `ApprovalRequest`；
  - 在 `AcpProviderService` 上新增方法 `recordApprovalDecision(req: ApprovalRequest, decision: ExternalApprovalDecision): void`；`packages/cmd-permit` 与 `packages/auto-permit` 继续仅通过 `ctx.get('acpProvider')` 鸭子类型可选调用（零包依赖，方法缺失时静默跳过，仍一律不调 `agent.inject()`）；
  - `cmd-permit`（外部命令放行 / 高危退回）与 `auto-permit`（外部命令 `allowed` / `deferred` / `high-risk` / `container-guard`，含经 `auto-permit` 内 `cmdPermit.claim` 放行的路径）在作出决策后立即上报；
  - `acp-provider` 收到后立即向 `agent.session` 追加 `ignorable` 插件记录 `plugin:acp-provider/approval-decision`（字段按字节有界截断，绝不进入 `deriveMessages()` 或 `inbox`），在退回人工时先于弹窗结束即可在流中看到退回理由。
- **浏览器端零 UI / 零 CSS 关联展示（方案 2A）**：
  - 客户端 `acp-tool-call` 投影在同 `toolCallId` 下关联 `plugin:acp-provider/approval-decision`，将简洁标记（如 `· cmd-permit ✓ (pnpm)`、`· auto-permit ✓`、`· auto-permit ✎ deferred: <reason>`、`· auto-permit ⚠ high-risk`）合并到对应命令 `ToolRow` 的 `description`（不额外翻倍增加行数）；
  - 当决策记录早于对应 `tool_call` 到达或缺失 `toolCallId` 时，兜底产出一条紧凑原版 `ToolResultNode` 行（若同 `toolCallId` 后续收到 `tool_call`，合并进同一节点，不重复成两行）；保持 `packages/acp-provider/src/client/` 零自定义组件、零 CSS。
- **Qoder 屏蔽 `none` 与独立域持久目录缓存**：
  - `qoderDialect.parseCatalog` 过滤掉 `id === 'none'` 的思考强度项（若 `defaultEffort === 'none'` 则回退到过滤后的首个选项；若过滤后为空则省略 `efforts` 与 `defaultEffort`）；
  - 新增独立 storage domain `acp_provider_catalog`（`version: 1`，`invalidRecords: 'backup-and-skip'`，不碰 `acp_provider` v1），以 `(backendId, command, args)` 哈希为键持久化最近一次探测的 `AcpCatalog`；
  - `runtime.catalog()` 在子进程未启动且持久化缓存命中时直接返回缓存（不拉起子进程，不加定时 TTL 后台拉起）；在真实建连（`openSession`）或缓存未命中时用实时 `session/new` 探测并更新缓存；更改 `command` 或 `args` 自动失效重探。
- **默认用户可见行为**：
  - 保持 Loop 6 PATH 实时探测默认策略不变，安装/重启后**无需额外改配置**，既有 `Antigravity` / `Qoder` preset 列表无回归，且审批降噪、决策标记、Qoder 屏蔽 `none` 与目录缓存默认生效。

### 2. 核心接口样例

**跨包决策载荷（弱耦合结构，零包依赖）**：

```ts
export interface ExternalApprovalDecision {
  readonly source: 'cmd-permit' | 'auto-permit'
  readonly outcome: 'allowed' | 'deferred' | 'high-risk' | 'container-guard'
  readonly via?: string
  readonly category?: string
  readonly reason?: string
}
```

**Host 写入的 `ignorable` 插件记录（`plugin:acp-provider/approval-decision`）**：

```json
{
  "toolCallId": "call_3967231995520423409",
  "command": "pnpm -C packages/acp-provider run test",
  "source": "auto-permit",
  "outcome": "allowed",
  "reason": "workspace test run within authorized roots"
}
```

**持久目录缓存存储形态（`acp_provider_catalog` domain v1）**：

```json
{
  "backendId": "qoder",
  "command": "qodercli",
  "args": ["--acp"],
  "catalog": {
    "defaultModel": "smodel",
    "defaultEffort": "xhigh",
    "models": [
      {
        "id": "smodel",
        "name": "Sonus (default)",
        "defaultEffort": "xhigh",
        "efforts": [
          { "id": "xhigh", "name": "Extra High" },
          { "id": "high", "name": "High" },
          { "id": "low", "name": "Low" },
          { "id": "max", "name": "Max" },
          { "id": "medium", "name": "Medium" }
        ]
      }
    ],
    "promptCapabilities": { "image": true, "embeddedContext": true }
  },
  "updatedAt": 1796740000000
}
```

## Acceptance

### Automated

- **Command**：`pnpm check:quality`
- **Cases**：
  1. **`auto-permit` 外部命令分支与原生零回归（`packages/auto-permit`）**：
     - `evidence.external === true` 经 `answerExternalCommand` 调 `judge` 时，system prompt 使用 `EXTERNAL_SYSTEM_PROMPT`（`dsh-auto-permit-external-v1`，不含 `Cache ceiling` 强制 DEFER、放行工作区常规开发命令与公共缓存写、保留不可逆与凭证保护）；
     - 原生 `bash` 提权路径仍使用未改动的 `SYSTEM_PROMPT`（`dsh-auto-permit-v8`），既有 356 例单测零回归；
     - 外部高危命令（`isHighRisk` / `containerRisk` / `denyShape`）与 `danger-full-access` 依然硬退回人工、不调 judge。
  2. **跨 3 包决策回调、`ignorable` 留痕与客户端关联展示**：
     - `cmd-permit` 与 `auto-permit` 对外部命令的放行与退回（`allowed` / `deferred` / `high-risk` / `container-guard`）均调 `acpProvider.recordApprovalDecision` 且零 `agent.inject()`；`recordApprovalDecision` 缺失时静默兼容；
     - `acp-provider` 写入有界 `ignorable` 的 `plugin:acp-provider/approval-decision`（不进 `deriveMessages()`，不修改 `req.reason`）；
     - 客户端同 `toolCallId` 下将决策标记合并到对应命令 `ToolRow` 的 `description`，无匹配 `tool_call` 时兜底产出紧凑 `ToolResultNode` 行（同 `toolCallId` 后续收到 `tool_call` 时合并为同一节点不重复）；`pnpm check:client` 全仓通过，客户端保持零 UI / 零 CSS。
  3. **Qoder 屏蔽 `none` 与持久 `AcpCatalog` 缓存（`packages/acp-provider`）**：
     - `qoderDialect.parseCatalog` 过滤 `id === 'none'`（`defaultEffort === 'none'` 时回退剩余首项，过滤后为空则省略 `efforts`）；
     - 首次 `catalog()` 写入独立域 `acp_provider_catalog`（不动 `acp_provider` v1），子进程停掉或重建新 `AcpRuntime` 后再次 `catalog()` 直接命中缓存、不启动子进程；
     - 更改 `command` 或 `args` 时缓存未命中并重新探测；`openSession` 真实建会话时刷新并回写缓存。
  4. **默认行为与文档同步**：
     - 保持 PATH 探测默认行为不变；更新 [packages/acp-provider/README.md](../../../packages/acp-provider/README.md) 与 [packages/auto-permit/README.md](../../../packages/auto-permit/README.md)。

### Manual

在不修改用户配置的前提下重建并重启 Web 实例（按 [host-restart-acceptance.md](../../decisions/host-restart-acceptance.md) 确认加载新构建），逐条核对以下红线：

- **红线 1（默认行为与 Qoder 顺滑体验）**：不改配置重启后，`Antigravity` / `Qoder` preset 列表无回归；切到 `Qoder` 瞬切 `Sonus (default)`（首轮建缓存后跨重启亦瞬切），思考强度列表中不再出现 `none`，直接发消息正常回复不报 400。
- **红线 2（`workspace-write` 降噪与决策可见）**：在 `Antigravity` 会话 `workspace-write` 下触发日常构建/测试命令（如 `pnpm` / `git status`）——由 `cmd-permit` 或 `auto-permit` 自动放行且不触发多余回合，对应命令的 `ToolRow` 上能看到 `cmd-permit ✓` / `auto-permit ✓` 标记；触发高危/越界命令仍退回人工弹窗并能看到退回原因。
- **红线 3（原生与双后端零回归）**：切回普通 `日常`（`personal`）会话确认原生 `bash` 的 `cmd-permit` / `auto-permit` / `toolchain-access` 与既有 notice 零回归；`Antigravity` 与 `Qoder` 既有 `ToolRow`、`file:///` 跳转与 MCP 均无回归。

## Key path

1. 在 `packages/auto-permit` 中新增 `EXTERNAL_SYSTEM_PROMPT` 与 `evidence.external` 隔离分支（保持原生 `SYSTEM_PROMPT` 一字不动），并在 `packages/cmd-permit` 与 `packages/auto-permit` 接入可选 `acpProvider.recordApprovalDecision` 弱耦合回调，补齐单测与 `packages/auto-permit/README.md`。
2. 在 `packages/acp-provider`（及按需 `packages/ui/src/host/tool-call-node`）落地 `recordApprovalDecision` 与有界 `ignorable` 记录 `plugin:acp-provider/approval-decision`、客户端同 `toolCallId` 关联标注与无匹配兜底行、`qoderDialect` 屏蔽 `none`、以及独立域 `acp_provider_catalog` 持久缓存（不动 `acp_provider` v1），补齐单测与 `packages/acp-provider/README.md`；完成后跑通全量 `pnpm check:quality`。
3. 独立审查：实现与自动化验收全部通过后，启动未参与编写的独立 sub-agent 对照本契约审查代码与测试；**每份审核报告首行必须标明 `Round N · change-id <id>`**；若有阻塞问题则修复并复审直至通过，最多 3 轮；超过 3 轮未收敛则立即停止并汇报，不再强改。
4. 交接复盘：独立审查通过且人工验收红线清单交付用户确认后，主动提示进入 `loop-iterate`。

## Review

### Against expectations

- Met：
  - **`auto-permit` 外部命令分支与原生零改动**：[packages/auto-permit/src/judge.ts](../../../packages/auto-permit/src/judge.ts) 新增 `EXTERNAL_SYSTEM_PROMPT`（`dsh-auto-permit-external-v1`），仅在 `evidence.external === true` 时选用，保留全部硬安全底线（不可逆、凭证目录、容器边界、`authorized_writable_roots`、`danger-full-access` 退回），只放宽工作区常规开发命令与工具链公共缓存写；原生 `SYSTEM_PROMPT`（`dsh-auto-permit-v8`）逐字未动。复核实跑 `dsh-auto-permit` **10 文件 / 374 用例 + `notice-order.mjs` 全绿**。
  - **跨 3 包决策回调、`ignorable` 留痕与客户端关联展示**：[packages/cmd-permit/src/index.ts](../../../packages/cmd-permit/src/index.ts) 与 [packages/auto-permit/src/index.ts](../../../packages/auto-permit/src/index.ts) 通过可选 `ctx.get('acpProvider').recordApprovalDecision` 上报（零包依赖、零 `agent.inject()`、外部 `danger-full-access` 均不提前放行）；[packages/acp-provider/src/decision-records.ts](../../../packages/acp-provider/src/decision-records.ts) 写入有界 `ignorable` 记录 `plugin:acp-provider/approval-decision` 且不改只读 `req.reason`；[packages/acp-provider/src/client/record.ts](../../../packages/acp-provider/src/client/record.ts) 与 [packages/ui/src/host/tool-call-node.ts](../../../packages/ui/src/host/tool-call-node.ts) 按 `toolCallId` 将决策标记合入对应命令 `ToolRow`（早到/无匹配兜底紧凑行且后续合并），客户端保持零组件零 CSS。复核实跑 `dsh-cmd-permit` **28/28**、`@dsh-extensions/ui` **45/45**、`pnpm check:client` 全绿。
  - **Qoder 屏蔽 `none` 与持久目录缓存**：[packages/acp-provider/src/dialect.ts](../../../packages/acp-provider/src/dialect.ts) 过滤 `id === 'none'`；[packages/acp-provider/src/storage.ts](../../../packages/acp-provider/src/storage.ts) 与 [packages/acp-provider/src/runtime.ts](../../../packages/acp-provider/src/runtime.ts) 保持 `acp_provider` v1 原封不动，新增独立域 `acp_provider_catalog` v1（`per-record` + `backup-and-skip`），按 `(backendId, command, args)` 缓存并在真实建连（含 resume）刷新回写。复核实跑 `dsh-acp-provider` **14 文件 / 168 用例 + `smoke.mjs` 全绿**，真机 `$DSH_HOME/storages/acp_provider_catalog/catalogs` 已确认生成且旧 `acp_provider.json` 完好。
  - **全量门禁与文档**：实现提交 `mnrnzlqm`（`f8a204fc`，27 文件）经 `pnpm check:quality` **14/14 ok**，复盘独立重跑 `format` / `comments` / `lint` / `dead-code` / `client` **5/5 ok**；两包 README 均已更新，Boundary 全部守住。
  - **独立审查**：2 轮收敛（Round 1 `rework` 捕获 5 个真实阻塞项：cmd-permit 放行 `danger-full-access`、外部提示词 rule(2) 脱离任务意图、`toolCallId` 单边截断分裂、`resume` 未刷缓存、缓存域 init 拖垮挂载 → 全部修复 → Round 2 换人 `pass` 并补 2 处边界回归测试），未超 3 轮上限。
  - **人工验收**：3 条真机红线（Qoder 瞬切与去 `none`、`workspace-write` 审批降噪与决策可见、原生会话与双后端零回归）由用户于 2026-12-09 重启验证后确认通过。
- Not met：无。
- Carried：无阻塞债；已知设计边界记账如下——目录缓存键按契约为 `(backendId, command, args)`（不含 `systemPromptAppend`）；若未来需要让 ACP 命令直接跑在 DSH `bwrap-compositor` + `toolchain-access` 沙箱内，另开专题调研 ACP 原生 `clientCapabilities.terminal` / `fs` 委托。

### Environment and harness

- Loop 6 沉淀进 [AGENTS.md](../../../AGENTS.md) 的多 agent 委派约定（lead 亲做跨包接缝、worker 接独立子域）在本轮运行顺畅，未再出现上下文耗尽零产出。
- 本轮未暴露新的环境或门禁摩擦，无需额外修改工装或规范文档。

### Input to the next loop

- Big circle：Loop 1–8 围绕 `dsh-acp-provider` 的核心大圈（Preset 隔离、多路复用、HTTP MCP、原生审批与外部命令治理、多模态输入/结果、原版 `ToolRow` 与决策留痕、`file:///` 跳转、Context 占用对齐、Qoder 双后端与目录缓存）已完整闭环。
- New starting point：`mnrnzlqm` 已验收闭环（`main` 上方已累积 Loop 5–8 全部本地提交）。下一圈可按用户优先级自由切入：如调研 ACP `terminal/*` / `fs/*` 委托（借道 DSH `bwrap` + `toolchain-access`）、补齐历史细项（如截断测试面 / `check-client` 负向用例）、或转入新的功能方向。
