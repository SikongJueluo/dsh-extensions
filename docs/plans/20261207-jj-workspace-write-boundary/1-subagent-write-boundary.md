# Loop contract: worker 的可写边界跟着它的工作区

## Final goal

会话的可写边界跟随它当前所在的工作目录；被派到 jj 工作区的 worker 写不进源工作树，两个 agent 的改动面不再重叠。

## Starting point

- `session-write-access` 已经 disable 了 stock 的 `sandbox-policy` 行并自己提供该服务（`packages/session-write-access/cordis.patch.yml`）；文件工具围栏、bash 沙箱、`bwrap-compositor` 的挂载都从 `sandboxPolicy.resolve()` 取根，所以只改这一处，执法端全部跟随。
- 现状：`applyGroupPolicy()` 用群记录里的 `workspaceRoot`（建群时根会话的 `header.cwd`）覆盖 `base.workspaceRoot`。子会话即使 `cd` 到 `.agents/workspaces/<ws>`，边界仍是项目根。
- 实测（临时 jj 仓库）：工作区里只跑 `jj st` 也会写共享 store `<repo>/.jj/repo/{index,op_heads,op_store,store}`；把 `<repo>/.jj` 设为只读后直接 `Failed to take lock for Git import/export`。工作区自身只写 `<ws>/.jj/working_copy/*`。所以「只允许工作区目录」对 jj 不可行，必须为 VCS 元数据开例外。
- `SandboxPolicyService.resolve()`（宿主 `dsh-sandbox-policy/lib/index.js:174`）是**同步**方法，且设计上不碰磁盘：输入全在内存（会话事件投影、群记录、运行时注册表、配置），返回一次调用的快照。因此**不在 resolve 里做任何 I/O**，也不为它缓存探测结果。
- 同一服务已提供注册口：`registerWritableRoot(session, directory)`（同文件 204 行），effect 作用域、按会话、运行时有效，注释注明 resume/fork 后必须重新注册。
- 群记录已持久化在 `~/.dsh/storages/session_write_access.json`（约 339K），`workspaceRoot` 是建群时写死的。

## Minimum closed loop

- **Endpoint**：`session.header.origin === 'subagent'` 的会话，其 `workspace-write` 边界 = 它当前的工作目录（落在家族上限内时），并在目录变化时把该仓库的 `.jj`（colocated 再含 `.git`）注册为额外可写根；它对源工作树的写入被围栏拒绝，而工作区里的 `jj` 命令仍正常工作。根会话行为不变。
- **Boundary（本轮不做）**：
  - 根会话（hero 勾选进工作区的 lead）仍以项目根为边界 —— 下一 loop 再推广
  - 群记录的字段与迁移（`workspaceRoot` 只改解释，不改写法）
  - 宿主 `dsh-sandbox-policy` / `dsh-subagent` 改动（归 nix / 上游）
  - 已启动进程的权限回溯（接受现状：新调用立即生效，老进程保留旧权限）
  - 越界后的自动扩权（沿用现有 `write_access_request` 通道）
  - 路径替换的 check-to-use 窗口：worker 用「边界还是上限时启动的旧进程」把已记账的子目录换成符号链接，下一次工具调用会先取到旧策略、执行端 realpath 后落到上限外。见 [write-root-toctou.md](../20261207-write-root-toctou.md)，属宿主执行端问题

## Interface and decisions

- **生效根**：只在目录事件（`working-directory/access`）里把投影值物理化（`realpath`），仅当物理目录位于家族上限内才记账为生效根；`resolve()` 同步读这份 (投影值 → 生效根) 记账，投影值与记账不符（未记账、已失效）时退回上限。`resolve()` 仍不碰磁盘，也绝不把未经物理化的路径当边界。
- **例外根**：不在 `resolve()` 里探测。改为在会话绑定的工作目录投影上订阅：值变化（含 resume/fork 后绑定的首次值）时，若会话是 subagent，就从家族上限向上找最近的含 `.jj` 或 `.git` 的目录，用 `registerWritableRoot(session, dir)` 注册该目录下实际存在的 `.jj` 与 `.git`；目录切换或绑定销毁时释放（effect 作用域），因此不存在长期缓存。
- **作用范围**：仅 `origin === 'subagent'`；其它会话维持现状（含 `header.origin === undefined` 的根会话与 fork 出来的 seeded 会话）。
- **群记录**：`workspaceRoot` 语义降为「家族上限」；不新增字段、不迁移。
- **回退**：`workingDirectory` 服务缺失（headless 组合）时退回现状，不报错、不注册。
- **不变量**：`resolve()` 保持同步且无 I/O，任何探测都不许塞回去。

## Acceptance

- Automated:
  - Command: `pnpm -C packages/session-write-access test && pnpm -C packages/session-write-access typecheck`
  - Cases:

    | 场景 | 断言 |
    |---|---|
    | 根会话（`origin` 缺省） | `resolve().workspaceRoot` 仍等于群记录上限，且不注册额外根 |
    | subagent，目录事件后逻辑 cwd = 上限内子目录 | `resolve().workspaceRoot` = 该子目录 |
    | 同上，且上限根含 `.jj` | 目录切换后 `resolve().additionalWritableRoots` 含 `<上限根>/.jj`，既有 grants 不丢 |
    | subagent 目录切回上限根 | 注册被释放，额外根不再含 `.jj` |
    | 上限根既无 `.jj` 也无 `.git` | 不注册任何额外根 |
    | 逻辑 cwd 是指向上限之外的符号链接 | `resolve().workspaceRoot` 仍为上限（不放大） |
    | 同一会话重复触发目录事件 | 额外根不重复、不丢失 |
    | 未触发目录事件时调用 `resolve()` | 边界仍是上限、额外根不含 `.jj`（物理化与注册只发生在目录事件里） |

- Manual:
  - 临时 jj 仓库：`jj workspace add --name w1 -r @ -- .agents/workspaces/w1`，`subagent({ cwd: ".agents/workspaces/w1" })` 让 worker 写 `w1/proof.txt`（成功）、写 `<repo>/proof.txt`（被拒）、跑 `jj st`（正常）。
  - 红线：不改 `jj` 配置；不自动创建或删除 workspace；lead 自己的可写范围不变。

## Key path

1. `src/paths.ts`：新增纯函数 `vcsMetadataRoots(ceiling)`（异步、向上找最近的 `.jj`/`.git`，返回实际存在的目录），不复用进 `resolve()`。
2. `src/service.ts`：注入 `workingDirectory` 与 `sessions`（均可选），在会话绑定上订阅工作目录投影；变化时按作用范围与上限计算并 `registerWritableRoot`，用 effect 释放；绑定销毁即释放。
3. `src/policy.ts`：`applyGroupPolicy` 接受生效根，不再直接用 `group.workspaceRoot` 覆盖；保持纯函数。
4. 测试：`test/service.test.ts` 覆盖上表七条（含“`resolve()` 不触发探测”）；`test/policy.test.ts` 覆盖纯函数分支。
5. 独立评审（未参与实现，最多 3 轮）→ 手动验收。
6. 通过后进入 `loop-iterate`。
## Review

### Reviewed revision

- 实现层 `tylurskz`（终态 commit `68cdd62`）。正式评审 agent-6：round 1 按 `b95a3a2a` 判 `rework`（`.jj`/`.git` 为文件时向上回穿到外层仓库），修复后 round 2 判 `pass`。评审者 agent-5 中途崩溃，其提出的符号链接越界与 `sessions` 契约问题此前已修。评审期间该层同样被 squash 重写（流程缺陷，已写进技能模板）。

### Against expectations

- Met（Endpoint · 真实 subagent 实测）：worker `pwd` = `.agents/workspaces/swa-e2e`；策略原文 `workspace-write`、工作区即该目录、额外根 `[<repo>/.jj, <repo>/.git]`；写工作区成功、写仓库根被 `[sandbox: file access denied under workspace-write mode]` 拒绝；工作区内 `jj st` 正常。
- Met（Acceptance 7 条 + 补充）：91 tests 覆盖收窄、注册、释放（切回上限 / `agent/disposed` / 插件卸载）、无 VCS 元数据、重复事件幂等、未触发事件保持上限、符号链接不放大、文件标记不回穿、根会话不收窄。
- Met（自动验收）：91 tests、全仓 `pnpm typecheck`、全仓 `npx oxlint`、`check:comments`。
- Met（评审）：round 2 `pass`，无 blocking。
- Not met：无。
- Carried：根会话（hero 进工作区的 lead）仍以项目根为边界 —— 下一个 loop；TOCTOU（旧进程把已记账子目录换成符号链接后，执行端 realpath 落到上限外）见 [write-root-toctou.md](../20261207-write-root-toctou.md)，属宿主执行端；resume/fork 只有「重复目录事件幂等」用例，没有真正的 resume 端到端。

### Environment and harness

- 与 loop 1 相同四项（AGENTS.md 日志入口待补、`ctx.logger` 无 console 出口、技能模板、`scripts/session-log.mjs`）。
- 本 loop 额外确认：`pnpm run lint` 在本机会话被 rtk 改写成 `rtk lint` 而失败，`npx oxlint` 才是可信入口 —— 已由 rtk-rewrite 的包管理器保护修复。

### Input to the next loop

- Big circle：成立。
- New starting point：worker 硬隔离已可用；下一轮建议切「根会话也收窄」——它是 `f1563e6e` 里 lead 用绝对路径写主库的直接原因。
