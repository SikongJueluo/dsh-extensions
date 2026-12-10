# Loop contract: 交接目标可以新建工作区

## Final goal

`/handoff` 成为任意两个会话之间一键续力的唯一入口：新会话或已有会话、原工作区或新工作区，人工最多只做一次审美判断。

## Starting point

- 上一轮已落地：卡片「新建 / 投递」两种模式、投递到已有会话、英文简报、team/goal 开关、受限预设模型、sidecar 重试、`Dialog` 返回位与 `headerActions`。
- 工作区行现在只能选 origin 或已注册工作区（`workspaceRegistry`）；`--workspace` 只解析已存在的目标。
- `packages/jj-workspace` 的 `ctx.worktrees.create(agent, request)` 是统一入口：内部先建 jj workspace（`createJjWorkspace(host, {cwd,name,from,poolDirectory,signal})`，本来就是会话无关的）或官方 Git worktree，**最后**才 `workingDirectory.set` 切会话、写任务记录；失败不回滚，只会点名已建产物。默认基线是 `-r @`（可变工作副本）。
- 官方 `WorktreeService` 的 git 创建函数内部写死 `workingDirectory.set` 与 `session` 级 CREATED_RECORD，宿主包不可改；照抄 `git worktree add` 逻辑会随 dsh 升级碎掉。
- `ctx.worktrees.status(sessionId)` 在 jj 仓库返回 `{kind:'jj', root, hasGit, blocker, bookmarks: string[]}`，在 git 仓库只返回 `{kind:'git', root}`，其它返回 `{kind:'none'}`。
- 没有 `worktrees` 服务的组合下，交接今天完全不做工作区创建。

## Minimum closed loop

- Endpoint：
  - 卡片（新建模式）的工作区行多一条「新建工作区」：子页输入名字（留空自动生成）+ 选基线，摘要行显示「名字 · 基线」。
  - 基线选项：`最近已提交层（@-，默认）`、`当前工作副本（@，含未提交）`、以及仓库里的每个 bookmark；纯 git 宿主只有前两项的首项（HEAD）。
  - 确认后按能力检测选顺序：
    1. `worktrees.createDetached` 在 → **先建工作区、再建会话**，会话 `meta.cwd` 直接落在新路径；
    2. 只有 `create` → **先建会话（源工作区）、再对该会话调 `create`**，会话目录随之切到新路径；
    3. 都没有 → 卡片不显示「新建工作区」。
  - 成功：简报复制到新路径、会话挂到 `workspaceRegistry`、sidecar 记下 `workspace / bookmark / baseChange`。
  - 失败：报错点名已建产物（workspace/书签/路径），不自动删除；detached 路径失败时**还没有会话**，兜底路径失败时 dispose 刚建的会话；sidecar 保留 retry。
  - 重试：sidecar 已有创建记录时**复用**该工作区，不重复创建。
- Boundary（本轮不做）：
  - 删除/回收已建工作区；
  - 把已建工作区交给别的会话，或抢写别人正在用的工作区；
  - 投递模式的任何联动；
  - 在纯 git 宿主上做「只建不切」（只走兜底顺序）；
  - carried 的 6 条（`--to` 引号、报错文案、双 flag guard、3 个回归断言、触屏自动检查、`xrmwtmwz` 复核）。

## Principle and decisions

- **能力检测按入口形状判定**：`typeof worktrees.createDetached === 'function'` → 干净顺序；否则 `typeof worktrees.create === 'function'` → 兜底顺序；否则隐藏选项。不按 VCS 判定——宿主自己决定 jj 还是 git。
- **`createDetached` 只在 jj-workspace 里实现**（jj 仓库）：复用 `createJjWorkspace` + 任务记录，**不触碰任何会话目录**；host 的执行域由调用方传入的 `sessionId` 解析（只用其 sandbox policy），这个参数必须在类型注释里写清「不会被切换」。非 jj 仓库返回「不支持 detached」的明确错误，交给调用方兜底。
- **基线语义**：默认 `@-`（最近已提交层，保证新工作区基线是稳定的、不带源工作区未提交改动）；可选 `@`（连未提交一起带过去，显式选择才用）；也可选任意 bookmark（透传给 `-r`）。选择写进任务记录与 sidecar，摘要可见。
- **创建时机在 spawn**（简报写完之后），不是确认之后——否则简报超时会留下没人用的工作区。
- **名字**：留空时沿用 `generatedWorktreeName` 风格的默认名（前缀 + 会话 id 片段）；重名由 jj/宿主报错，原样透出报错文案。
- **workspace-first 时不需要 dispose 会话**；兜底顺序失败才 dispose，且错误点名会话 id（沿用上一轮先例）。
- **创建记录写进 sidecar 后再 spawn**（类似 review 绑定），这样 spawn 失败时重试能复用工作区而不是再造一个。
- 卡片只在「新建会话」模式出现工作区行；投递模式不显示。

## Acceptance

- Automated:
  - Command: `pnpm typecheck` + `pnpm -C packages/handoff test` + `pnpm -C packages/jj-workspace test` + `pnpm lint` + `pnpm check:comments`；交付前 `pnpm check:quality`。
  - Cases:
    - jj-workspace：`createDetached` 建出 workspace + 书签 + 任务记录，且**不修改**调用会话的 `workingDirectory`（对照：`create` 会修改）；git 仓库返回「不支持 detached」；基线 `from` 参数能透传到创建。
    - handoff（能力检测）：注入只有 `create` 的假服务 → 走兜底顺序且创建前已有会话；注入 `createDetached` → 走干净顺序且创建失败时 `agents.create` 0 次。
    - 卡片：工作区子页出现「新建工作区」入口；进去后能填名字、能看到「最近已提交层 / 当前工作副本 / 各 bookmark」；提交 payload 含 `createWorkspace: { name, from }`；`worktrees` 缺失时该入口不出现。
    - 基线：默认请求 `@-`；显式选 `@` 或 bookmark 时原样传出；摘要行显示名字与基线。
    - 失败：detached 创建抛错 → 无会话产生、sidecar 未标记、错误含已建产物名；兜底顺序创建抛错 → `dispose` 恰好一次。
    - 重试：sidecar 已有 `workspaceCreated` 记录 → 不再调用 `create`/`createDetached`，直接用记录路径 spawn。
    - 回归：现有卡片/投递/预设测试全绿。
- Default behaviour:
  - 默认仍是「原工作区」；不选「新建工作区」时一切与今天一致。
  - 无 `worktrees` 服务时工作区行只列 origin 与已注册工作区。
  - 纯 git 宿主能看到「新建工作区」，基线只有「最近已提交（HEAD）」。
- Manual（审美判断）：工作区子页（名字 + 基线列表 + 摘要行）的观感；用 `pnpm shot handoff-picker--new-workspace --theme light` 交样本。

## Key path

1. jj-workspace：`createDetached` + 类型 + 测试（不切会话、git 不支持、基线透传）。
2. handoff 数据与卡片：wire 的 `workspaceCreate` 块与 `createWorkspace` 答案、子页 UI、基线列表取自 `worktrees.status`。
3. handoff 执行：`spawn.ts` 的三条路径、`meta.ts` 的 `workspaceCreated` 记录与复用、CLI 旗标（`--workspace new` / `--new-name` / `--base`）。
4. 测试与样本：三条路径用例、重试复用、story + 截图。
5. 独立复核：`jj diff -r <base>..<tip>`，最多 3 轮；有阻断先修再送审，PASS 之后由用户反馈触发的改版只走门禁+自审（见 `docs/decisions/review-budget.md`）。
6. 转入 `loop-iterate`。
