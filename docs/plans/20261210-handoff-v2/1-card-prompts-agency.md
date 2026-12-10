# Loop contract: handoff 卡片交互、英文简报与执行形态开关（含受限预设）

## Final goal

`/handoff` 成为任意两个会话之间一键续力的通用通道：目标可以是新会话或已有会话，执行形态（模型 / 强度 / 预设 / 工作区 / Team 模式 / goal / 审核循环）一次选清，简报按 matt 规范用英文写成自包含文档，卡片每一步都能反悔。

## Starting point

- 卡片是单页配置：模型、强度、预设、工作区四行 + 自动审核开关，默认值预填，「更改」内联展开子选择器。选完模型直接回摘要，改强度必须再点一次「更改」。
- 子选择器的关闭钮是 `Dialog` 的 `BaseDialog.Close`，走 `handleDialogClose → cancel()`：点中即取消整个交接；唯一可见的返回是页脚右下角「返回配置」。
- `brief.ts` 的六节骨架与 `prompt.ts` 的 bootstrap 提示词是中文。
- 宿主已有可编程开关：`ctx.agentTeams.setEnabled(agent, enabled)`、`ctx.goals.create(agent, { objective })`；两者失败不阻断会话创建。
- `ctx.agents.create` 走 `agents.register → announce(agent, 'startup')`，即 handoff 新建会话的 `agent/created` 源是 `startup`，`create` 会 await 串行 listener 后才放行首条 prompt。preset-kit 的默认模型钩子与 ACP 的 `bindDefaultModel` 都监听这个事件。
- 受限预设（ACP：`allowProviders: [acp-<backend>], exclusive: true`）没有声明 `models.default`；`spawn.ts` 在创建前用 `checkModel` 校验路由并抛错，所以在「受限预设 + 未显式选允许模型」时交接根本走不到预设自己绑模型那一步。反方向（ACP 会话 → 不受限预设）同样被 exclusive 规则挡住。
- 宿主目录 `LlmModelInfo` 不携带「哪个模型是默认」的标记，`ctx.llm` 侧无法还原 ACP backend 声明的默认模型。

## Minimum closed loop

- Endpoint：`/handoff` 从普通会话或受限预设会话发起，都具备以下行为：
  - 选到带思考强度的模型后直接进入强度选择，选完回摘要；
  - 子选择器标题栏左侧「返回」回到摘要且不取消交接，只有摘要页的 X（及摘要页 Esc）取消；
  - 简报与首条 prompt 是英文，带 matt 规范要素；
  - 卡片带 agent team / goal 两个开关，勾了就在新会话首条 prompt 之前真的开启，失败降级为通知；
  - 目标预设受限时多一种「由目标预设决定」的模型选择，交接把模型绑定交给预设，创建后复核，不允许则回滚并报明确错误。
- Boundary（本轮不做）：
  - 交接给已存在的会话（复用上下文窗口）；
  - 新建 jj workspace（只保留现有「选已注册工作区」）；
  - 让 acp-provider 用持久化目录缓存声明 `models.default`；
  - 从 ACP 会话发起交接的实机验证（需要 `agy` / `qodercli` 登录态）；
  - 记住模型的写入规则调整（链式解析后 exclusive 路由留在记忆里不再造成阻断）。

## Principle and decisions

- **模型选择新增语义 `{ kind: 'preset' }`（由目标预设决定）**，与现有 `inherit` / `default` / `model` 并列，出现在浏览器 payload 与 sidecar meta 里。受限预设的默认选择就是它；这里的「受限」只按 `models.allowProviders` 判定——`exclusive` 只有在同时声明了 `allowProviders` 时才有意义（索引就是遍历 allowProviders 建的），单独声明 `exclusive` 无法指认任何路由。
- **spawn 对 `preset` 选择不塞 provider/model**：`agents.create` 不带路由，由 `agent/created` 时预设自己绑（preset-kit 的 `models.default`，或 ACP 适配器的 backend 默认模型）。创建完成后读 `agent.model.current()`：策略允许即成功；不允许或为空则 `handle.dispose()` 停止 agent 并抛出点名预设**与会话 id**的错误。实测 `dispose()` 只卸载 live agent、不删除已持久化的会话，所以错误信息必须点名那条冷会话，不假装删干净。创建前不再为受限预设抛错。
- **默认选择的解析链（客户端与宿主同一顺序）**：继承当前会话 / 已记住的路由（策略允许时）→ 部署默认路由（策略允许时）→ 预设自己声明的 `models.default`（声明且允许时，当作显式路由展示，所有权仍归预设）→ 由目标预设决定（仅受限预设）→ 目录里第一个允许的模型。整条链都不成立才报错；宿主在需要时二次加载目录后重算一次。`defaultChoiceIssue` 只在宿主侧链真正耗尽时下发，卡片按它阻断。
- **「由目标预设决定」时卡片不显示具体模型名**：显示「由 <预设名> 决定」。首次运行没有 ACP 目录缓存时，卡片不能提前显示具体模型，这是本轮接受的代价。
- **开关默认关，能力检测驱动**：`agentTeams` / `goals` service 缺失时卡片不显示对应开关；host 端遇到缺失只写一行通知，交接继续。
- **英文提示词保留现有六节骨架**（Task / Current state / Key decisions / Files / Next steps / Open questions），新增 matt 要素：写下时间与入口、状态可能已变、Suggested skills、已有 artifact 不重复生成、凭据脱敏、按 Task 定制。
- **`Dialog` 组件加一个返回位**：子页在标题栏左侧渲染「← 返回」，子页不渲染关闭钮；摘要页保留关闭钮（X = 取消）。Esc 在子页等同返回，在摘要页等同取消。
- 复用既有链路：模型目录、sidecar 重试闸门、审核绑定、工作区选择都不改语义。

## Acceptance

- Automated:
  - Command: `pnpm typecheck` + `pnpm -C packages/handoff test` + `pnpm lint` + `pnpm check:comments`；动过客户端产物再跑 `pnpm check`。
  - Cases:
    - 卡片（`test/client.test.mjs`）：点带 efforts 的模型项 → 强度选项同页出现；选 effort → 回摘要且 `choose` payload 为 `{kind:'model', provider, model, reasoningEffort}`。
    - 卡片：模型/强度子页点「返回」→ 回摘要，`cancel` 与 `choose` 均 0 次；摘要页 X → `cancel` 1 次；子页 Esc = 返回且不取消。
    - 简报（新增 `test/brief.test.mjs`）：`briefInstruction()` 与 `bootstrapPrompt()` 输出无中文字符（`/[\u4e00-\u9fff]/` 不匹配），且含 `written at`（ISO 时间）、`Suggested skills`、`may have changed`、`do not duplicate`、凭据脱敏的措辞；「按 Task 定制」写在 `briefInstruction()` 里，bootstrap 面向后继会话只保留前五项与来源/透传。
    - Team 开关（`test/preferences-presets.test.mjs`）：payload `team: true` → 对新 agent 调 `agentTeams.setEnabled(agent, true)` 一次且在首条 `followup` 之前；未勾 → 0 次；service 缺失 → 交接成功且源会话收到一条降级通知。
    - Goal 开关：payload `goal: true` → `goals.create(agent, { objective: task })` 一次且在首条 `followup` 之前；实现抛错 → 交接成功且通知可见。
    - 受限预设 spawn：choice `{kind:'preset'}` → `agents.create` 的 agentOptions 不含 provider/model；`model.current()` 返回允许路由 → 成功；返回不允许路由或空 → `handle.dispose()` 一次并抛出含预设名的错误。
    - 受限预设卡片：目录里没有允许 provider 的模型 → 默认选择 `{kind:'preset'}`，不出现「所选模型不适用于目标预设」，提交 payload 为 `{kind:'preset'}`。
    - 反方向：origin 路由为 exclusive、目标预设不受限 → 默认选择解析到部署默认，提交成功。
    - 存入偏好的 exclusive 显式路由：下一次普通交接被链式解析掉（部署默认接手），不再被 `modelPolicyIssue` 挡住。
    - 部署默认也被策略拒绝时：链尾落到目录里第一个允许的模型。
    - 受限预设绑定失败（绑定为空）：`handle.dispose()` 被调用一次，错误文本同时点名预设与会话 id。
    - 回归：现有 host 与 client 测试全部保持绿色；被本轮语义主动改写的用例限于「exclusive source routes are rejected…」与「handoff defaults its target preset and blocks a disallowed route…」，改写后断言链式解析结果。
- Default behaviour:
  - 安装后默认：team / goal 两开关默认关，不改变现有交接结果；受限预设的模型行默认「由目标预设决定」；普通会话之间的交接与今天完全一致。
  - 依赖缺失时降级：无 `presetKit` 时不做策略校验（沿用今天行为）；无 `agentTeams` / `goals` 时隐藏开关、host 端只通知；无模型目录时受限预设仍可交接（走预设绑模型），普通预设沿用记忆/继承。
- Manual（仅审美判断）：卡片首次打开时模型行与强度链的观感、以及「返回」按钮位置是否自然——交付时附 1–2 张截图。

## Key path

1. 卡片交互：`packages/ui` 的 `Dialog` 加返回位与关闭钮抑制；`client/index.tsx` 把模型选择改成「模型 → 强度」连续两段、子页返回、摘要页取消；同步 `test/client.test.mjs`。
2. 英文提示词：`brief.ts` / `prompt.ts` 换成英文并补 matt 要素；新增 `test/brief.test.mjs`。
3. 执行形态开关：wire 加 `team` / `goal`；`shims.d.ts` 加 `agentTeams` / `goals` 最小面；`spawn.ts` 在首条 prompt 前开启并降级通知；卡片加两行开关；扩 `test/preferences-presets.test.mjs`。
4. 受限预设：`choice.ts` 加 `preset` 选择；客户端与 `command.ts` 的默认解析改成链式；`spawn.ts` 去掉创建前抛错，改为创建后复核 + 回滚；补上述用例。
5. 独立复核：实现与自动化验收通过后，开一个未参与实现的 subagent，按本契约审代码与测试；有阻断问题就修，最多 3 轮，记录被审的 change id 并在结论落地前冻结该层。
6. 转入 `loop-iterate` 复盘。

## Review

### Reviewed revision

- 第 1 轮：`ysszpzyq..lnutwptu`（契约 + 四个功能层），3 个阻断——记住/恢复的 exclusive 路由仍被 `modelPolicyIssue` 挡住、宿主解析链缺目录兜底、team/goal 未进 sidecar 导致重试丢失。
- 第 2 轮：`ysszpzyq..lqwmokpx`（加两轮修复层 `wlwvvsvk` / `lqwmokpx`），**PASS**；A/B/C 三个分工问题均判可接受。
- 之后只追加 `mlrzynyq`（smoke 断言随英文提示词更新，仅测试文案），未再送审，由全量门禁覆盖——记为流程缺口，下一轮送审前先冻结。
- 第 1 轮评审者上下文耗尽中断；`review` route 报 coding-plan 窗口耗尽，回退 `execute` 完成第 2 轮。

### Against expectations

- Met：
  - 卡片：选模型直落强度页（`chains a model pick straight into its effort selector`）；子页「← 返回」不取消（`steps back out of a selector…`）；摘要页 X = 取消；`Dialog` 支持返回位并抑制子页关闭钮。
  - 英文简报：`briefInstruction()` / `bootstrapPrompt()` 无 CJK 且带 matt 五要素（`test/brief.test.ts` 6 项）。
  - 执行形态：team/goal 开关按能力检测出现，spawn 在首条 prompt 前开启（`followups: 0` 断言），缺失/失败只通知；重试经 sidecar + `agencyOn` 预填保留选择。
  - 受限预设：`{kind:'preset'}` 语义贯通 client/wire/sidecar；spawn 不预设路由、创建后复核、失败 dispose 且错误点名会话；链式解析覆盖反向与目录兜底。
  - 回归：host 27 项、vitest 30 项、smoke 全绿；`pnpm check:quality` 14 步全绿。
- Not met：自动化项无。Manual 项（卡片观感、返回位是否自然）已由用户重启宿主后实机验收通过（2026-12-10）；样本见两张 storybook 截图（`handoff-picker--summary` / `--model-picker`，light 主题）。
- Carried（并入下一轮）：
  - 无模型目录缓存时，受限预设的模型行只能显示「由目标预设决定」，预览不到具体模型——要 ACP 侧声明 `models.default` 才能解决。
  - `handle.dispose()` 不删除已持久化会话，绑定失败会留一条冷会话（错误信息已点名）。
  - `defaultChoiceIssue` 仍由卡片阻断提交，其正确性依赖宿主链完整（目录加载失败时宿主与卡片可能不同步）。

### Environment and harness

- `AGENTS.md`：迭代期 `--only` 集合加入 `smoke` 并写明「改提示词或用户可见文案必须带上」；新增 `pnpm shot <story>` 一行；委派段补三条——评审 prompt 钉死 revset 与文件清单、route 不可用换 `execute`、jj change id 从 `jj log` 复制。
- `scripts/story-shot.mjs` + 根 `shot` 脚本：把 storybook 静态页截图到 `$DSH_SCRATCH`，客户端观感验收不再需要手搓 demo（浏览器异步 spawn，静态服务与浏览器同进程）。
- `.storybook`：纳入 `packages/handoff/src/client/**/*.stories.tsx`，补 `@source`；新增 `handoff-picker--{summary,model-picker,effort-picker}` 三个 story。
- `session-tmp` 提示词：把「`/tmp/x` 与 `$DSH_SCRATCH/x` 是同一个文件、文件工具按后者拼写」说清楚——本轮就是因为这条只写了一半，截图在 `/tmp` 下 `read_image` 读不到。

### Input to the next loop

- Big circle：维持「任意两会话间一键续力」不变。
- New starting point：`/handoff` 的新会话路径、英文简报、team/goal 开关、受限预设模型解析都已落地；下一轮从「交接给已存在的会话」切入，`choice` / wire / sidecar 已留好扩展位，需要新判的是目标会话的模型与预设语义（已有会话的 route 不能由新会话参数覆盖）。

