# Loop contract: bwrap 合成器（第 1 环，零行为变化重构）

## Final goal

bwrap 沙箱从"一个 provider 行"变成合成器：argv 装配与 stock 布局校验只做一次，工具链缓存、会话 `/tmp` 以及以后的能力都按贡献者接入，各自只声明自己的字段，不再顶行、不再重述配置。

## Starting point

- `sandbox` 行只能挂一个 provider（行 = npm 包，`default export` 是 Service）。
- 现在这个行被 [dsh-toolchain-access](../../../packages/toolchain-access/) 占着：`ToolchainAccessSandboxProvider extends LocalSandboxProvider`。十个缓存 preset 实测生效（`~/.cache/uv`、`~/.cargo/registry`、`~/.cache/nix`、`/run/user/1000/just` 均可写）。
- 它自带 pinned stock 布局校验：[bwrap.ts](../../../packages/toolchain-access/src/bwrap.ts) 的 `expectedStockProfileArgs` + `insertGrantBinds`，任何布局偏差 fail-closed。
- patch 行 config 整体替换，所以每多一层装饰器就多一次字段重述。
- 第二个装饰器（会话 `/tmp`）已定形：`--bind <会话目录> /tmp`。机制实测通过 —— `--tmpfs /tmp` 之后的这次 bind 会整体替换 `/tmp`，跨进程持久，其它目录与会话内容不可见。若按原计划落地，它会再复制一份拼接逻辑与一次配置重述。

## Minimum closed loop

- 终点：
  - 新包 `dsh-bwrap-compositor` 独占 `sandbox` 行，负责 stock 布局校验、贡献收集、统一拼接。
  - `dsh-toolchain-access` 变成贡献者：删掉 provider 子类，保留 grant 推导逻辑，注册 `order: 100` 的贡献。
  - **迁移前后同一策略下产出的 bwrap argv 逐字相同**，缓存授权行为不变。
- 边界（本环不做）：
  - 不实现会话 `/tmp`（第 2 环）。
  - 不新增第二个贡献者。
  - 不改 dsh 宿主源码，`bwrapProfileArgs` 一行不动。
  - 不改 toolchain-access 的 grant 推导、预设矩阵与 fail-closed 语义。
  - 不做 profile 配置迁移工具，也不做兼容层。

## Interface and decisions

1. **包与行**。新包 `dsh-bwrap-compositor`（目录 `packages/bwrap-compositor`）。bundle patch 的形状：

   ```yaml
   - id: sandbox
     name: '@deepseek-ai/dsh-sandbox-local'
     disabled: true

   - insert:
       - id: bwrap-compositor
         name: dsh-bwrap-compositor
         config: {}
   ```

   toolchain-access 的 patch 随之改为只插入自己的行，不再 disable `sandbox`、不再插入 provider 行。

2. **接缝类型**（由合成器导出，贡献者 import）：

   ```ts
   interface SandboxMountContext {
     /** 本次 confine 的完整策略。 */
     policy: SandboxPolicy
     /** 调用方会话，合成器用 ctx.agents.get(policy.sessionId) 解析；agentless 调用为 undefined。 */
     session: Session | undefined
     /** 实际选中的 runner，即 confined[0]。默认为 'bwrap'，配置了 runnerCommand 时是包装器。 */
     runner: string
   }

   interface SandboxMount {
     /** 宿主侧真实目录，绝对路径。 */
     source: string
     /** 沙箱内挂载点，绝对路径。可整体替换（/tmp）也可影子挂载（source ≠ target）。 */
     target: string
   }

   interface SandboxMountContributor {
     name: string
     /** 显式顺序，小的先挂；同一 target 后挂覆盖先挂。 */
     order: number
     /** 抛错 = 拒绝执行这条命令（fail-closed）。 */
     mounts(context: SandboxMountContext): readonly SandboxMount[]
   }
   ```

3. **贡献者返回 mounts 对象，不是 argv 片段**。`--bind` 的拼写、绝对路径校验、`--` 注入防护由合成器独占。（已确认这一步最难回退，先定死。）

4. **`runner` 进入上下文**。今天 toolchain-access 在 `confined[0] !== 'bwrap'` 时抛 `GrantArgvError`。贡献者看不到 argv，所以合成器把 runner 名交给它，行为逐字保留。

5. **错误通道 = 抛异常**。贡献者抛什么，合成器原样冒泡，不吞、不包。toolchain-access 的 `ToolchainGrantError` 语义不变。

6. **顺序用显式数字**，不用注册顺序（注册顺序取决于 profile 行排列，脆）。toolchain-access 取 `order: 100`；将来会话 `/tmp` 取 `order: 200`，因为它整体替换 `/tmp`，必须最后。

7. **配置收敛**：合成器的 `Config` 只有 stock 三个字段（`runnerCommand` / `runnerFailureSignatures` / `probeTimeoutMs`），不含任何贡献者字段。toolchain-access 的 `Config` 只剩 `presets` / `paths`，删掉从 stock 重述来的三字段。这就是本环要兑现的收益。

8. **依赖方向**：`dsh-toolchain-access` 以 `dsh-bwrap-compositor` 为 peer（只 import 类型）。反向不依赖，无环。单独安装 toolchain-access 会让 `sandbox` 行无人提供，直接起不来 —— 这是接受的代价。

9. **安全网保留**：pinned stock 布局校验从 toolchain-access 搬进合成器，语义不变。合成器仍然先调 `super.confine()` 拿 stock argv，比对无误后才在 `--` 前拼接贡献者的 mounts；不匹配 fail-closed。

## Acceptance

- Automated：
  - Command: `pnpm typecheck && pnpm check`，外加合成器包自己的 vitest。
  - Cases:
    1. **金标准对比**：三档 mode 各取一份 policy，合成器输出与「stock 布局 + 迁移前 `insertGrantBinds` 插好的结果」逐元素相等。期望值在迁移前生成并固化成夹具，不手抄。
    2. 零贡献者 → 输出与 `super.confine()` 完全一致（逐字节）。
    3. 布局漂移（喂一个缺项的 argv）→ 抛错，且不返回可执行 argv。
    4. 贡献者抛错 → 原样冒泡，异常类型与消息不变。
    5. 非 bwrap runner（`landlock-run`）→ 原样返回，不拼接；带 `runnerCommand` 且贡献者要求 bwrap 时，贡献者按第 4 条 fail-closed。
    6. 现有 `insertGrantBinds` 用例随函数搬进合成器，不重写、不删；toolchain-access 侧只删搬运走的代码。
- Manual：
  - 抽几个 preset 验证仍可写：`touch ~/.cache/uv/x`、`~/.cargo/registry/x`。
  - 普通命令、`git status`、一条本应 EROFS 的写，行为与退出码和迁移前一致。
  - 宿主机上 `dsh --profile web --dump-config`：合成器行只有 stock 三字段，toolchain 行只有 `presets` / `paths`。
  - 红线：任何一条命令因"合成器拼错"失败，本环判不通过，不带病进第 2 环。

## Key path

1. 建 `packages/bwrap-compositor` 骨架（manifest、cordis.patch.yml、dev.patch.yml、tsdown 配置），从 toolchain-access 抄结构。
2. 把 `expectedStockProfileArgs` / `insertGrantBinds` 及其用例搬到合成器，改成多贡献者版本；先跑通单测。
3. 实现 `ctx.sandboxMounts.contribute()` 注册表与 `override confine()`：解析 session、按 order 收集、校验后拼接。
4. toolchain-access 降级：删 provider 子类，把 `resolveGrants` 包成贡献者，补 peer 依赖，`Config` 去掉 stock 三字段。
5. `pnpm install && pnpm check` 通过；按 Manual 清单手测；`jj diff` 复核没有意外改动。
6. 独立评审：实现与自动化验收通过后，起一个没参与编写的 subagent 对照本契约评审代码与测试；有阻塞问题就修并重评，最多 3 轮；3 轮不收敛停下报告。
7. 转 loop-iterate：独立评审通过、Manual 项交用户确认后，主动提示进入 `loop-iterate`。

## 下一环的输入（不属本环，已定但未实现）

- 目录：`/tmp/dsh-scratch/session-<sha256(根会话 id) 前 12 位>`，根目录 0700 且校验属主。
- 作用域：根会话 —— 沿 `header.parentSession` 上溯到 `origin !== 'subagent'` 的那一个，subagent 与父会话共用一个目录。
- 生命周期：`agent/disposed` 后若无任何 agent 解析到该根会话即删目录；dsh 启动时清扫超过保留天数的残留，只认精确形状 `session-[0-9a-f]{12}`。
- 文件工具侧：对根会话与每个子会话调 `ctx.sandboxPolicy.registerWritableRoot(session, dir)`，真实路径由 `renderPolicyContext` 自动进入系统提示。
- 模型侧：`ctx.shellEnv.register` 提供 `DSH_SCRATCH`；一条 `systemPrompt.context` 说明"bash 的 `/tmp` 就是这个目录、文件工具用真实路径"。
- 贡献者 `order: 200`，`target: '/tmp'`。（第 2 环开工时重新过一遍 loop-discuss，这条只是备忘，不构成契约。）

## Review

### 独立评审过程（2 轮）

评审者未参与实现，基线为本契约全文，对照迁移前 revision `svulwwkzpzkm` 与两包实现。共 2 轮。

### 第 1 轮：不通过（2 项阻塞）

1. **非 Linux 拒绝晚于 `super.confine()`**，Windows 后端会先物化 workspace ACE、私有临时目录与 SID（workspace ACE 按宿主设计不撤销），命令虽不跑但已产生副作用，违反"fail-closed 语义不变"。复现：`provider.internals.platform = 'win32'` + 真实贡献者，`aclMaterializeCallsBeforeRefusal=1`。
2. **金标准夹具是手写常量**，不满足"由迁移前实现生成、非手抄"。补充脚本只证明"值相同"，不证明"由旧实现生成"。

已核实无问题的部分：三组接缝类型、两个 `GrantArgvError` 分属不同责任域、`MountSpecError` 属收紧、两层 runner 检查各司其职、缺项 argv 不返回可执行 argv、`grants.ts` 与迁移前哈希一致、无新增门禁豁免。

### 修复

- 接缝新增可选 `preflight?(context: SandboxPreflightContext)`：合成器在 `super.confine()` **之前**按 order 执行；没有注册贡献者时不跑，行为与 stock 一致。toolchain-access 的非 Linux 拒绝移入 `preflight`，条件与消息不变。断言改为"整个 base `confine()` 从未进入"（探测、runner 选择、ACL 授权、私有临时目录只可能发生在其内部），比计数单个 ACL 辅助函数更强且与平台无关。
- 新增 `test/fixtures/generate-golden.ts`：固定 change-id 与源码路径，用 `jj file show` 取出旧实现、动态 import、调用旧 `expectedStockProfileArgs` + `insertGrantBinds` 生成 `golden-argv.ts`。夹具现为脚本输出，文件头记录来源 revision。
- 建议项采纳：`types.ts` 澄清排序作用于贡献者而非单个贡献者内部的挂载；补真实贡献者经合成器的集成用例。

### 第 2 轮：pass

评审独立复现：启用预设 + workspace-write 时 `baseCalls=0`、`aclPreparationCalls=0` 且不返回 argv；`presets: []` 与 read-only 正常进入 stock confine。金标准独立执行生成过程，3/3 案例与当前夹具一致。七项门禁复跑全部退出 0，两包测试 63/63 与 82/82。无阻塞项、无新增建议。

手工宿主验收（缓存可写性、`git status`、`--dump-config` 行字段）未由评审代做，仍按「Acceptance / Manual」交用户确认。

### Against expectations

- Met：
  - 合成器独占 `sandbox` 行：运行时 Inspect 显示 `bwrap-compositor` = `schema`，stock `@deepseek-ai/dsh-sandbox-local` = `inactive`。
  - toolchain-access 降为贡献者：`toolchain-sandbox` = `schema`，投影出的 Config 只有 `presets` / `paths`；合成器行只有 stock 三字段。契约 Interface 第 7 条在真实宿主上成立。
  - 迁移前后 argv 逐字一致：金标准夹具由旧实现生成并 3/3 复现，另有一条真实 contributor→compositor 的完整 argv 断言。
  - 缓存授权行为不变：uv / cargo / nix / gradle / maven / just 六个路径实测 WRITABLE；`/etc` 仍 EROFS，未放宽别处。
  - 边界全部守住：会话 `/tmp` 未动（沙箱内 `ls -A /tmp` 为空、marker 跨调用消失）、无第二个贡献者、`dsh-sandbox-local` 未改、`grants.ts` 与迁移前哈希一致。
  - 自动化验收 6 条与门禁：`typecheck` 25 包、`build`、`test` 19 包（compositor 63 / toolchain-access 82）、`format:check`、`lint`、`check:comments`、`check:suppressions`、`check:client`、`check:pack`、`check:smoke` 全过。
- Not met：无。
- Carried（下一环之外，已单独记计划）：[宿主侧修复计划](../20261207-host-side-repairs.md) 的三项（`--dump-config` 只读模式、Inspect `fieldsOnly`、rustup shim 指向已 GC 的 glibc）。

手测第 3 项用 Inspect Config 替代了 `dsh --profile web --dump-config`（后者在会话内 EROFS），替代理由与等价性已向用户说明并获接受。

### Environment and harness

- 新增 `pnpm check:patch-config`：扫描各 bundle 的 `cordis.patch.yml` / `dev.patch.yml`，要求带 `config` 的行只声明目标插件 `Config` schema 声明过的键，模块路径必须存在。已接线进 `check:quality`（第 14 步，排在 `build` 之后）并在 [quality-gates.md](../../decisions/quality-gates.md) 第 10 节记录范围与限制：它挡的是“键拼错 / schema 无此字段”，挡不住“被顶掉的行里用户设过的值没重述”。
- [AGENTS.md](../../../AGENTS.md) 补两条指针：运行时 profile 在 `/run/user/<uid>/dsh/profile-<hash>/`，判断实际加载以 Cordis Inspect 的 Config 投影为准（`~/.dsh/profiles/<name>` 只是源）；只重建一个包用 `pnpm -C packages/<name> run build`。
- 委派代理上下文耗尽（agent-3）的处理结论：直接换一个重派，不新增委派约定；该类重构仍可分发。
- 未采纳：给 `cordis_inspect_query` 加 `fieldsOnly`（属上游范围，已进宿主侧修复计划）。

### Input to the next loop

- Big circle：不变。bwrap 沙箱已是可扩展的合成器，下一个能力是会话级 `/tmp` 贡献者。
- New starting point：贡献者接缝已含 `preflight` 与 `mounts` 两段，`order` 显式；会话 `/tmp` 只需注册一个 `order: 200`、`target: '/tmp'` 的贡献者，不需要再碰 provider。设计备忘见本契约末节「下一环的输入」，开工前按 `loop-discuss` 重新过一遍。
