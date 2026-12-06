# dsh-bwrap-compositor

bwrap 沙箱的**合成器**：独占 `sandbox` 行，负责 stock 布局校验、贡献收集与
argv 拼接；能力插件只声明自己要挂的 `{source, target}`，不再顶行、不再重述
config。

为什么存在：patch 行的 config 整体替换，每多一层 provider 装饰器就要重述一次
`runnerCommand` / `runnerFailureSignatures` / `probeTimeoutMs`，还会各自复制
一份「校验 stock 布局再插 `--bind`」的逻辑。合成器把这部分做成一次性的：钉版
布局校验（`expectedStockProfileArgs`）与唯一的 argv 编辑（`insertMounts`）只在
这里有一份，贡献者按 `order` 排队交出挂载清单。

```text
contributor A (order 100) ─┐
contributor B (order 200) ─┤
                           ├─→ 合成器：校验 stock 布局 → 在 -- 前拼 --bind → 一个 argv
LocalSandboxProvider  ─────┘   （任何一步不匹配：抛错，命令不跑）
```

## 行怎么挂

`sandbox` 行在 base composition 里指向 `@deepseek-ai/dsh-sandbox-local`；本包的
bundle patch 禁掉那一行、插入自己：

```yaml
- id: sandbox
  name: '@deepseek-ai/dsh-sandbox-local'
  disabled: true

- insert:
    - id: bwrap-compositor
      name: dsh-bwrap-compositor
      config: {}
```

行 config 只有 stock 三个字段（`runnerCommand` / `runnerFailureSignatures` /
`probeTimeoutMs`），字段语义、默认值与互相约束（`runnerCommand` 必须配
`runnerFailureSignatures`；`probeTimeoutMs` 必须为正有限数）都照宿主
`dsh-sandbox-local` 的源码，校验由 `super()` 完成；贡献者自己的字段不进这一行。

```sh
pnpm build
dsh --profile web --patch $PWD/packages/bwrap-compositor/dev.patch.yml --no-open --port <端口>
# 或装进 profile（贡献者包必须在它之后可用）
dsh plugin --profile <profile> add ./packages/bwrap-compositor
```

## 贡献者怎么写

在插件的 `apply` 里取注册表、登记一个贡献者。注册随**调用方插件 fiber** 释放
（`ctx.effect`），卸载插件即撤掉贡献：

```ts
import { mountsOf } from 'dsh-bwrap-compositor'

export const inject = ['sandbox']

export function apply(ctx) {
  const dispose = mountsOf(ctx).contribute({
    name: 'session-tmp',
    order: 200,
    preflight: ({ policy }) => {
      if (policy.mode !== 'workspace-write') throw new Error('session-tmp needs workspace-write')
    },
    mounts: ({ policy, session, runner }) => {
      if (runner !== 'bwrap') throw new Error('session-tmp needs the stock bwrap runner')
      if (session === undefined) return []
      return [{ source: sessionScratchDir(session), target: '/tmp' }]
    },
  })
  ctx.effect(() => dispose)
}
```

要点：

- **返回挂载，不返回 argv**。`--bind` 的拼写、绝对路径校验与 `--` 注入防护由
  合成器独占；贡献者只给绝对路径对。相对路径或含换行的路径会被
  `MountSpecError` 拒绝。
- **顺序是显式数字**。贡献者按 `order` 升序执行，同一 `target` 后挂覆盖先挂（所以整体替换
  `/tmp` 的贡献者要排在缓存类之后，例如 `order: 200`）。同 `order` 按 `name`
  字典序决胜，注册顺序不参与。
- **抛错 = 拒绝执行**。合成器原样冒泡，不吞不包；异常类型与消息由贡献者自己
  定义。
- **该在 wrap 之前拒绝的，放进 `preflight`**。`preflight` 在 `super.confine()`
  之前、按同一 `order` 执行，所以拒绝时不会留下探测、ACL 授权或私有临时目录等
  后端状态；`mounts` 跑在 wrap 之后，那里的拒绝只是让命令不跑。
- `runner` 是实际选中的 runner（`confined[0]`，默认 `bwrap`，配置了
  `runnerCommand` 时是包装器）。合成器只在 runner 是裸 `bwrap` 时拼接，所以
  贡献者按 `runner` 自行 fail-closed，语义与迁移前的 `GrantArgvError` 一致。
- `session` 由 `ctx.agents.get(policy.sessionId)?.session` 解析；agentless 调用
  与没有 agents 服务的宿主都是 `undefined`（不会抛错）。

## 接缝

`src/types.ts` 定稿的类型（贡献者 import 用）：

| 类型 | 用途 |
|---|---|
| `SandboxMountContext` | 一次 confine 的 `policy` / `session` / `runner` |
| `SandboxMount` | 一对 `{ source, target }`，都是绝对路径 |
| `SandboxMountContributor` | `{ name, order, preflight?(context), mounts(context) }` |
| `SandboxPreflightContext` | wrap 之前的 `policy` / `session`（还没有 runner） |

`mountsOf(ctx)` 从 `ctx.sandbox` 上取注册表；沙箱行不是合成器时它报错而不是
静默返回空表。

## 开发

```sh
pnpm -C packages/bwrap-compositor test        # splice / registry / provider
pnpm -C packages/bwrap-compositor typecheck
pnpm -C packages/bwrap-compositor build
```

`test/fixtures/golden-argv.ts` 是**迁移前**实现产出的金标准 argv（只由该实现
生成，不手抄）：`insertMounts` 必须逐元素复现它。

升级 dsh 后：跑本包与各贡献者包的测试，布局漂移会直接暴露在
`expectedStockProfileArgs` 的比对里。
