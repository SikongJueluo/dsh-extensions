# dsh-session-tmp

给每个会话一个**跨命令持久、别的会话看不见**的 `/tmp`：bash 里写 `/tmp/x`，下一条命令还在，
同一个会话的 subagent 也能读到；临时产物不必再往仓库里丢。

## 为什么存在

宿主默认给每条 bash 命令挂一块全新的 `/tmp` tmpfs，命令结束即销毁。于是模型很快发现
`/tmp` 不可靠，退而把中间产物写进工作区，仓库里垃圾满天飞；agent team 也找不到一个
"会话内共享、但不算工作区"的地方交换文件。

本插件不做沙箱改造，只是往 bwrap 的 argv 里多挂一条 `--bind <会话目录> /tmp`。
`--tmpfs /tmp` 之后的这次 bind 会整体替换 `/tmp`，其余部分照旧每次清空，所以
"临时文件不跨命令" 与 "有些东西要跨命令" 两个需求可以同时满足。

## 怎么挂

本包是 [dsh-bwrap-compositor](../bwrap-compositor/) 的挂载贡献者（`order: 200`），
`inject = ['sandbox']`。必须与合成器同时安装：本包不提供 `sandbox` 行。

```yaml
- insert:
    - id: session-tmp
      name: dsh-session-tmp
      config: {}
```

## 磁盘布局

```text
~/.dsh/scratch/                       0700，属主校验（$DSH_HOME 决定前缀）
  session-<sha256(根会话 id) 前 12 位>/  0700，一次对话一个
```

根会话 = 沿 `header.origin === 'subagent'` 上溯到的最外层会话。所以：

| 情形 | 目录 |
|---|---|
| 一次普通对话 | 自己的目录 |
| 它起的所有 subagent | 同一个目录 |
| resume 同一会话 | 同一个目录，内容还在 |
| fork / handoff 出的新会话 | 新目录 |

**根目录必须在 `/tmp` 之外**。沙箱里 `/tmp` 被会话目录整体替换，根目录若留在 `/tmp` 下，
bash 里就再也走不到它，`$DSH_SCRATCH` 在那里指不到东西——一个会话内共享的路径至少要能在
bash 和文件工具里都解析得开。代价是兄弟会话目录在 bash 里**只读可见**（`--ro-bind / /`
给的是只读，目录同为 0700、同 uid）；`/tmp` 本身仍只放本会话的文件。

dsh 启动时扫一次根目录，删掉 mtime 超过 `retentionDays` 且名字严格匹配
`session-[0-9a-f]{12}` 的目录；其它文件、符号链接、名字不匹配的目录一律不动。
**不做会话结束删除**——`disposed` 之后马上 resume 是真实场景，删了等于清空用户刚 clone 的东西。

## 模型怎么用

bash 里 `/tmp` 就是那个目录：

```sh
git clone <repo> /tmp/scratch-repo     # 下一条命令还在
diff /tmp/a.json /tmp/b.json           # 跨命令、跨 subagent 都在
```

文件工具（`write` / `read` / `edit`）不经过沙箱挂载：它们的 `/tmp` 是 dsh 进程自己的
`/tmp`，写进去 bash 永远读不到。所以插件用 `ctx.tools.guard` 直接拒绝文件工具写 `/tmp`，
报错里给出这个会话的 scratch 路径，而不是让它静默落到另一个目录。

写路径请用 `$DSH_SCRATCH`。它和 bash 的 `/tmp` 指向同一个目录，同一个绝对路径在两边都
成立：

```text
bash:        /tmp/notes.md
file tools:  $DSH_SCRATCH/notes.md    # 同一个文件
```

插件会用一条 system prompt 说明这件事。

## 配置

| 字段 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 关掉后贡献者不再挂载，`/tmp` 退回每次命令清空 |
| `root` | `$DSH_HOME/scratch` | 会话目录的父目录；必须属主可控（0700），且必须在 `/tmp` 之外 |
| `retentionDays` | `7` | 启动清扫的保留期 |

## 已知限制

- **不 fail-closed**。非 Linux 后端、`read-only` 模式、根目录不可用都只是退化为现状
  （`/tmp` 每次清空）并 warn 一次，不会让命令跑不了。这与 toolchain-access 相反——那个
  缺授权会让构建直接失败，所以必须报错。
- 同一会话里两个 subagent 并发写 `/tmp/同名文件` 会互相覆盖。需要隔离就让它们各自建子目录；
  按 agent 分层等于放弃共享，本插件不做。
- 只支持 Linux bwrap 后端；其它平台的会话 `/tmp` 保持现状。
- 文件工具写 `/tmp` 会被拒绝，**读**不拦：spill 的完整输出、附件这类宿主机临时文件仍在真
  `/tmp` 里，拦读会把它们一起挡掉。读 `/tmp` 读不到，说明那是 bash 侧的文件。
- 兄弟会话目录在 bash 里只读可见（见「磁盘布局」），这是路径统一换来的。