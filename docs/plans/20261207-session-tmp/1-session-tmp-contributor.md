# Loop contract: 会话级 /tmp（dsh-session-tmp）

## Final goal

每个 DSH 会话（含其全部子 agent）拥有一个跨命令持久、其它会话不可见、按会话清理的 `/tmp`，临时产物不再落进仓库。

## Starting point

- 合成器已就位（第 1 环）：`sandbox` 行由 `dsh-bwrap-compositor` 独占；贡献者接缝是 `preflight?(context)` + `mounts(context)`，顺序由显式 `order` 决定，`--bind` 拼写在合成器里只有一份。
- 机制已实测：`--tmpfs /tmp` 之后再 `--bind <目录> /tmp` 会整体替换 `/tmp`，跨进程持久，其余内容不可见。`toolchain-access` 的十个 preset 没有一个落在 `/tmp` 下，`order: 200` 排在它后面不会互相覆盖。
- 宿主 `/tmp` 没有 `tmp.mount`（是磁盘），由 systemd-tmpfiles 定期清理。
- `ctx.sandboxPolicy.registerWritableRoot()` 是运行期授权，resume / fork 后要重新登记；subagent 是独立 Session，不共享父会话的登记。
- `SessionHeader.parentSession` 只由 subagent 写入；普通 fork 不写（历史 fork 可能残留但 `origin` 不是 subagent）。宿主的 `archive-admission` 就是按 `origin === 'subagent' && parentSession !== undefined` 上溯的。
- `renderPolicyContext` 会自动把 additional writable directories 的绝对路径写进系统提示，登记后无需另写路径。

## Minimum closed loop

- 终点：
  - `workspace-write` 会话的 bash 里，`/tmp` 就是本次会话的目录：跨命令持久，别的会话既看不到也写不到。
  - 同一会话的全部 subagent 落在同一个目录，可直接交换中间产物。
  - 文件工具经真实路径 `/tmp/dsh-scratch/session-<hash12>/…` 读写同一目录。
  - bash 里 `$DSH_SCRATCH` 给出该真实路径。
  - dsh 启动时清掉超过保留期的残留目录。
- 边界（本环不做）：
  - 不做会话结束删除（`agent/disposed` 之后马上 resume 是真实场景，删掉等于清空用户刚 clone 的东西）。
  - 不做配额、大小限制、审计、UI。
  - 不做 per-agent 子目录（那等于放弃共享）。
  - 不做非 bwrap 后端（landlock / seatbelt / windows-acl）的会话 `/tmp`，这些环境退化为现状。
  - `read-only` 模式不挂载、不登记。

## Interface and decisions

1. **新包 `dsh-session-tmp`**：只 import 合成器的 `mountsOf` 与接缝类型，自带 `apply` / `Config` / `inject: ['sandbox']`。bundle patch 只插入自己一行，不 disable `sandbox`、不碰 `toolchain-sandbox`。

   ```yaml
   - insert:
       - id: session-tmp
         name: dsh-session-tmp
         config: {}
   ```

2. **贡献者**：

   ```ts
   mountsOf(ctx).contribute({
     name: 'session-tmp',
     order: 200,
     preflight: ({ policy }) => { /* 非 workspace-write / 非 linux 直接返回，不抛错 */ },
     mounts: ({ policy, session }) => {
       if (policy.mode !== 'workspace-write' || session === undefined) return []
       return [{ source: sessionDir(rootSessionOf(session)), target: '/tmp' }]
     },
   })
   ```

   与 toolchain-access 不同，这里**不 fail-closed**：挂不上等于退回现状（`/tmp` 每次清空），比让命令跑不了轻。降级时打一条 warn，仅一次。
   降级条件包括 `context.runner !== 'bwrap'`——合成器可能选到 landlock/seatbelt 后端，那些后端拼不了这条挂载；此时必须返回空数组，否则合成器会以 GrantArgvError 让命令失败。

3. **目录**：根 `/tmp/dsh-scratch` 必须**已存在且已经是 0700**、属主为当前用户；缺则建，权限/属主不符则**拒绝并整条降级**（不对配置的根做 chmod，避免误设为 HOME 或工作区时被悄悄收紧并清扫）。根在本进程内校验通过之后又被替换成非目录，按会话路径同一机制隔离改名并重建（只对已校验过的根生效，所以启动时误配的文件绝不会被挪走）。会话目录 `session-<sha256(根会话 id) 前 12 位>`（0700）由插件创建、必要时收紧；被文件或符号链接占用时**改名为 `<目录>.occupied-<时间戳>` 后重建**并不删除数据，warn 里给出新路径——这样已登记的可写根在本次调用前一定重新有效，红线（命令不得因本贡献者失败）由隔离而非删除来满足。

   跨会话不可见以默认根为前提：`/tmp` 挂载整体替换后兄弟目录不可达；`root` 配到 `/tmp` 之外时该保证不成立（`--ro-bind / /` 仍可读同 uid 的 0700 目录），README 与配置描述都写明这一点。

4. **根会话解析**：`while (header.origin === 'subagent' && header.parentSession !== undefined)`，带 visited 集合防环。

5. **文件工具那一半**：`ctx.on('agent/created')` 里对该会话 `registerWritableRoot(session, dir)`，disposer 走 `ctx.effect`。resume / fork 会重新触发 `agent/created`，所以不需要额外的恢复逻辑。

6. **模型怎么用**：`ctx.shellEnv.register` 提供 `DSH_SCRATCH`；一条 `systemPrompt.context` 说明「bash 的 `/tmp` 就是本次会话临时区、文件工具用 `DSH_SCRATCH` 指向的真实路径、临时产物不要写进仓库」。

7. **启动清扫**：插件加载时扫一次根目录，只删形状精确匹配 `session-[0-9a-f]{12}` 且 mtime 超过 `retentionDays` 的目录；其它名字、文件、符号链接一律不动。插件加载时没有活 agent，保留期又远大于任何一次会话，所以不会碰到正在用的目录。

8. **配置**：`enabled`（默认 `true`）、`root`（默认 `/tmp/dsh-scratch`）、`retentionDays`（默认 `7`）。字段少，不重述任何别的包的字段。

## Acceptance

- Automated：
  - Command: `pnpm typecheck && pnpm check`，外加本包 vitest 与 `pnpm check:patch-config`。
  - Cases:
    1. 根会话解析：`origin: 'subagent'` 的两级链 → 最上层 id；无 `parentSession` → 自身；有 `parentSession` 但 `origin` 不是 subagent（历史 fork）→ 自身；成环 → 终止并取遇到的第一个非 subagent。
    2. 目录命名：同 id 稳定、12 位小写 hex、不同 id 不撞。
    3. 贡献者输出：`workspace-write` + linux + 有 session → 恰好一条 `{source, target: '/tmp'}`；`read-only` / 非 linux / `enabled: false` / 无 session → 空数组，且不抛错。
    4. 清扫：`session-0123456789ab` 且超期 → 删；未超期 → 保留；`session-backup`、`session-abc`、普通文件、符号链接 → 一律不动。
    5. 经真实 `BwrapCompositorProvider`：贡献者的 `--bind <source> /tmp` 出现在 `--` 之前，且排在 `order: 100` 的贡献者之后（同一次调用里两者的相对位置正确）。
    6. 合成器与 toolchain-access 既有测试全绿（本环不得改动它们的断言）。
- Manual：
  - bash 里 `echo x > /tmp/a.txt`，下一条命令 `cat /tmp/a.txt` 仍在；`ls -A /tmp` 只有自己写的东西。
  - 另开一个会话写 `/tmp/b.txt`，回第一个会话 `ls /tmp/b.txt` 不存在。
  - 起两个 subagent 往 `/tmp/share.txt` 追加内容，父会话读到两行。
  - 文件工具写 `$DSH_SCRATCH/f.txt` 后，bash 里 `cat /tmp/f.txt` 读到同一内容。
  - 重启 dsh 后 resume 同一会话，目录内容仍在。
  - 红线：任何一条命令因为本贡献者而失败（例如 bind 源不存在）判不通过。

## Key path

1. 建包骨架（从 `packages/bwrap-compositor` 抄 manifest、patch、tsdown 配置），先跑通空插件加载。
2. 目录服务：根目录 0700 + 属主校验、会话目录命名、根会话解析、启动清扫；配套单测。
3. 贡献者：`preflight` + `mounts`，接进合成器；配套经真实 provider 的集成断言。
4. `agent/created` 登记可写根、`shellEnv` 的 `DSH_SCRATCH`、一条 `systemPrompt.context`。
5. `pnpm check` 与 `pnpm check:patch-config` 通过，按 Manual 清单手测。
6. 独立评审：实现与自动化验收通过后，起一个没参与编写的 subagent 对照本契约评审；有阻塞问题就修并重评，最多 3 轮；3 轮不收敛停下报告。
7. 转 loop-iterate：独立评审通过、Manual 项交用户确认后，主动提示进入 `loop-iterate`。
