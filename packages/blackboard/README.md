# dsh-blackboard

**会话树级共享黑板**：同一棵 subagent 树里的 lead 与 worker 各自保留独立上下文与工作区，但通过
一份 Markdown 黑板自动交换少量硬事实（坑点 / 契约 / 决策）——写端一行 `board_write`，读端在
`wait_agent` / `send_message` / `team_task_list` / `team_task_update` 的结果之后收到一条**插件上下文**
（`additionalContexts`，source kind 为 `blackboard`、form 为 `notice`），里面只有新条目的标题；
需要正文时再 `board_read()` 拉全板。不动 system prompt、不改原生工具的返回内容（原生卡片照常渲染），
也不需要人工复制同步。

## 工具

```text
board_write({ key, summary, kind?, scope? })
  必填 key（稳定键，同 key 即覆写；≤80 字符，不含换行）
  必填 summary（单行事实，默认上限 120 字符）
  可选 kind = gotcha | contract | decision（默认 gotcha）
  可选 scope = 路径前缀（默认 "global"）
  → { version, key, total, previousSummary?, notice? }

board_read()
  → { version, entries: [{ key, summary, kind, scope, author, version }] }
```

`author` 取调用 agent 在树内的名字（取不到时用 session id 前缀）；`version` 是板级单调版本，
每条目的 `version` 是**该 key** 的写入次数。同 key 冲突按后写覆盖，`previousSummary` 如实报告被覆盖
的内容——没有乐观锁、没有批量、本轮也没有删除（过期条目靠覆写更新）。

## 读端搭便车与写端提醒

- **搭便车**：`injectTools` 里工具的结果之后追加一条插件上下文：

  ```text
  [board v7 | +2 since v5]
    auth-refresh-race — Refresh token 并发会重复失效…
    api-timeout — /v2/orders 超时统一 8s
  ```

  水位线按 agent 独立：新 agent 首次最多列 `firstHintLimit` 条（`[board v12 | +12]`），超出部分提示
  `…还有 N 条，board_read 看全板`，且**水位只推进已展示条目**，下次调用补齐剩余；之后只列增量
  （`since vN`），没有新内容就不追加。只推标题，正文由 `board_read()` 主动拉。
- **写端提醒**：`team_task_update(action:"complete")` 且本 turn 没写过黑板时，追加一行
  `[board v7] 本次有新契约/坑点/决策吗？board_write 一行即可。`，**同一 turn 内只提醒一次**、
  **不阻断**交卷；agent 转 idle（正常收尾、abort、error 都会到 idle）时清掉本 turn 的「已写」与
  「已提醒」标记。
- 搭便车与提醒的任何失败都只记日志、原样返回工具结果，不会把成功的工具调用标成错误。

## 文件与生命周期

`<rootCwd>/.dsh/blackboard/<rootSessionId>.md` —— 根会话的 working directory 下，按根 session id
一个文件；目录不存在自动创建。树根由宿主 `ctx.subagents.rootOf(agent)` 判定（普通 session fork
是独立树，各自一块板）。只对 lead 的整棵 subagent 树可见，Session 归档不清理（文件留给人查；
`.dsh/` 已在仓库 `.gitignore` 中）。格式是可手改的 Markdown：

```markdown
<!-- board version: 7 -->

## board-entry
key: auth-refresh-race
kind: gotcha
scope: src/auth/
author: worker-a
version: 3
summary: Refresh token 并发会重复失效，测试需串行或 mock 时钟
```

解析按 `## board-entry` 分块、按字段名取值，因此 summary 里出现 `## [`、`<!-- version: 0 -->` 之类
片段不会破坏板结构，也不会篡改版本头。读写都走插件内的单 Promise 队列，写入用临时文件 + rename
原子替换，因此并发写不会截断、读不到半截文件；写入失败会清掉临时文件。

## Config

插件行配置（全部可选，schema 提供默认值）：

| 键 | 默认 | 含义 |
|---|---|---|
| `maxEntries` | 40 | 软上限：第 41 条仍写入成功，结果尾部带 `[board] 41/40，考虑覆写旧 key` |
| `summaryLimit` | 120 | summary 最大字符数，超长写入被拒 |
| `firstHintLimit` | 12 | 新 agent 首次提示最多列出的条目数 |
| `remindOnComplete` | true | 交卷且本 turn 没写过黑板时追加一行提醒 |
| `injectTools` | `wait_agent` / `send_message` / `team_task_list` / `team_task_update` | 结果之后带黑板的工具 |

## 安装

```sh
pnpm build    # 位于仓库根
dsh plugin --profile <profile> add ./packages/blackboard
dsh --profile <profile> --dump-config   # 应出现 "# == dsh-blackboard" 层
```

开发 overlay（不安装，立即生效；重建后需重启 dsh 进程）：

```sh
dsh --profile web --patch $PWD/packages/blackboard/dev.patch.yml --no-open --port <端口>
```

host-only 插件，无浏览器半（没有 `src/client`、没有 `dsh.client`）。

## 边界

- 黑板文件由插件直接经 `node:fs` 读写，不经 bash 工具的沙箱策略。这是「窄共享通道」的显式取舍：
  只写 `<rootCwd>/.dsh/blackboard/` 下按 root session 命名的一个 Markdown 文件，不读项目源码、
  不写其他路径。
- 面向「少量硬事实」而不是聊天记录：写端只有单行 summary，读端只有标题提示；条目不删除、不
  RAG、不打分淘汰——过期内容靠覆写同一个 key 更新。
