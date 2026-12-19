# session tmp：bash 的 `/tmp` 和文件工具的 `/tmp` 为什么不是一处

2026-12-19 调研，基于 dsh 0.2.2-rc.5 源码与本机实测。

## 结论

1. `session-tmp` 确实把 `/tmp` 换成了会话目录，但**只在 bash 的 bwrap 命名空间里**。文件工具
   （read / write / edit）不走命名空间，它们的 `/tmp` 是 dsh 进程自己的 `/tmp`。
2. 同一个文件因此有两种拼法、且都通：bash 的 `/tmp/x` 与文件工具的 `$DSH_SCRATCH/x` 是同一个
   inode（已双向实测）。
3. 这不是配置能修的问题：文件工具在进程内解析路径（`ctx.fs.resolve`），没有挂载层。要让两边
   `tmp` 真正一致，要么让 `/tmp` 本来就是同一目录（便宜，放弃会话私有），要么改文件工具侧（贵）。

## 实测

| 视角 | `/tmp` 实际指向 | 证据 |
| --- | --- | --- |
| bash | 本会话的 scratch 目录 `<root>/session-a2bcb4ce4fb2` | `findmnt /tmp` → `/dev/nvme0n1p7[/@/tmp/dsh-scratch/session-a2bcb4ce4fb2]`；`ls /tmp/dsh-scratch` → 不存在（真实路径被遮住） |
| 文件工具 | dsh 进程的 `/tmp` | `read /tmp/probe.txt` → not found，而 bash 刚写过；`read /tmp/dsh-scratch/session-a2bcb4ce4fb2/probe.txt` → 读到同一份内容 |

反向更危险：write 工具写 `/tmp/via-filetool.txt` **成功**，bash 里 `cat /tmp/via-filetool.txt`
→ No such file。文件工具写 `/tmp` 不报错，只是落在另一个目录，模型看不出来。

## 机制

- **bash 侧**：[packages/session-tmp/src/index.ts:169](../../packages/session-tmp/src/index.ts#L169)
  的贡献者返回 `[{ source: <会话目录>, target: '/tmp' }]`；合成器
  [packages/bwrap-compositor/src/splice.ts:25](../../packages/bwrap-compositor/src/splice.ts#L25)
  钉住 stock 布局（`--ro-bind / /` … `--tmpfs /tmp` …），贡献的 bind 插在 `--` 之前、后挂覆盖
  先挂，`/tmp` 就被整块换成会话目录。
- **文件工具侧**：`read` / `write` / `edit` 只做
  `ctx.fs.resolve(filePath, sessionResolveOptions(ctx, exec))`（`dsh-tool-fs/src/write.ts:118`、
  `edit.ts:124`、`read-target.ts:24`）。`ctx.fs` 是进程内的 `SandboxedFileSystem`
  （`dsh-fs-sandbox`）：读直通，写按 policy 围栏，没有命名空间。
- **围栏不拦 `/tmp`**：`dsh-sandbox/src/roots.ts:105` 的 `writableRoots()` 无条件把 `/tmp` 与
  `os.tmpdir()` 算作可写根。所以文件工具写 `/tmp` 是合法的，只是写进了进程 `/tmp`。
- **两条现成接缝都改不了路径**：`ctx.fs.resolve` 的签名只有 `{ cwd }`
  （`dsh-fs/src/index.ts:149`），拿不到会话；`tools/pre-execute` 的 `PreToolDecision` 只有
  allow / deny / ask / cancel，没有替换参数的分支，参数在 policy 之前已冻结。

## 三条路

| 方案 | 改什么 | 成本 | 代价 |
| --- | --- | --- | --- |
| **A. 让 `/tmp` 名副其实同一处** | mount 改成 `{ source: os.tmpdir(), target: '/tmp' }` | 核心 ~10 行 | `/tmp` 不再会话私有、也不再每条命令清空；跨会话同一片 /tmp，同名文件会撞 |
| **B. 只统一拼写** | root 移出 `/tmp` + bash 里给会话目录加一条 self-bind，使 `$DSH_SCRATCH` 两边同一个绝对路径 | 核心 ~40 行 | 文件工具的 `/tmp` 仍是进程 tmp；兄弟会话目录在 bash 里变成只读可见 |
| **C. 文件工具的 `/tmp` 解析到会话目录** | fork `dsh-tool-fs` 做路径重写，或换掉 `ctx.fs` 后端 | 1900 行包 fork / 等于改语义 | 不建议 |

细节：

- **A** 之后 bash 的 `/tmp/x` 与文件工具的 `/tmp/x` 是同一个文件，`$DSH_SCRATCH` 也仍可用（它
  在 host `/tmp` 下，bash 直接看得见）。插件从「换掉 /tmp」退化为「让 /tmp 持久 + 每会话一个
  私有子目录」。
- **B** 之后 bash 里 `/tmp/x` 与 `$DSH_SCRATCH/x` 都通，文件工具用后者。「文件工具写 /tmp」这个
  静默分叉可以再用一条 `ctx.tools.guard()`（`dsh-tools/src/index.ts:384`）拒绝文件工具写
  `/tmp/**` 来堵掉，约 20 行。
- **B 的隐私降级**：`--ro-bind / /` 会把 root 暴露给 bash，同 uid 的兄弟会话目录变成可读。要保住
  「不可达」得给合成器加一种 tmpfs 挂载来遮住 root 的父目录，约 +40 行。
- **C 的两条路**都不划算：fork `dsh-tool-fs` 要跟着 dsh 升级维护；换 `ctx.fs` 后端拿不到会话
  （只有 `cwd`），只能按工作区归类，和 bash 按根会话目录对不上。

## 建议

按要的语义选：

- 「模型不用再记两种拼法，`/tmp` 继续私有」→ **B**。我倾这个：不动 `/tmp` 的私有语义（并发会话
  各写各的 `/tmp`，不互相污染），只把唯一可信路径收敛成 `$DSH_SCRATCH`，再加一条 guard 堵掉
  静默分叉。
- 「`/tmp` 在哪都得一样」→ **A**，改完两边 `/tmp` 就是同一目录，代价是 `/tmp` 正式变成跨会话
  公共垃圾场。

## 待确认

- 文件工具的 `/tmp` 是否就是系统真实 `/tmp`（dsh 服务可能被 systemd PrivateTmp 隔开）未验证；
  不影响「两处不同」的结论。
- 以上基于 dsh 0.2.2-rc.5。升到 0.3 后需复核 `dsh-fs` / `dsh-tool-fs` 是否新增路径别名。
- `~/.dsh/AGENTS.md`（源 `home/ai/AGENTS.base.md:68`）还写着「file tools cannot read it」，已过期：
  会话目录现在是本会话的额外可写目录，文件工具能读写 `$DSH_SCRATCH`。建议改成「文件工具用
  `$DSH_SCRATCH`，`/tmp` 只在 bash 里成立」。

## 落地（2026-12-20，已实现）

选 **B**，并把「唯一可信路径」做实：scratch 根从 `/tmp/dsh-scratch` 移到 `$DSH_HOME/scratch`
（默认 `~/.dsh/scratch`），这样 `$DSH_SCRATCH` 在 bash 和文件工具里都解析得开——同一个绝对路径，
同一个目录。沙箱里 `/tmp` 仍然被整个替换成该会话目录，所以 `/tmp` 这份视图里只有本会话的文件。

两处代码：

| 位置 | 作用 |
|---|---|
| `packages/session-tmp/src/guard.ts` | `ctx.tools.guard`：文件工具 `write` / `edit` / `apply_patch` / `str_replace_editor` 落在 `/tmp`（且不在本会话 scratch 下）就拒绝，报错直接给出该会话的 scratch 路径 |
| `packages/session-tmp/src/scratch.ts` | `DEFAULT_SCRATCH_ROOT = dshHomePath('scratch')`，根目录必须在 `/tmp` 之外 |

为什么不拦读：`dsh-spill-local` 的默认根是 `mkdtempSync(join(tmpdir(), 'dsh-spill-'))`，spill 的完整
输出就落在宿主 `/tmp`，附件同理；拦读会把这两样一起挡掉。写没有这类合法用途——写进宿主 `/tmp`
的产物任何 shell 都读不到。

换来的代价：兄弟会话目录在 bash 里只读可见（`--ro-bind / /`，同为 0700 同 uid）。这条已写进
插件 README 的「磁盘布局」与「已知限制」。

bwrap 布局已用嵌套 bwrap 手工验证：`--tmpfs /tmp --bind <root>/session-x <root>/session-x
--bind <root>/session-x /tmp` 下，`/tmp` 只含本会话文件，且 `<root>/session-x` 在命名空间里能直接读到。
**未验证**：真实 dsh 进程里注册的可写根是否足以让文件工具写新根（代码路径已核对
`sandboxPolicy.resolve()` → `writableRoots()` → 额外根，需重启后实测）。
