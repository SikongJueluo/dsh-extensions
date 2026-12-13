# 配置重载会杀死在途 turn：现场、机理与本仓补丁

## 现象

正常使用中，某个会话的 turn 突然静默消失，UI 报「The DSH process exited before this turn finished」。同一时刻其他会话也被中断，模型菜单短暂清空后自行恢复。进程没有重启，systemd 无 Started/Stopped，mihomo 无断连。

## 现场（2026-12-13 18:27，本机）

| 时间 | 事件 |
| --- | --- |
| 18:27:04.199 | 新会话 `9458024b`（`Projects/skills`）创建，写入 4 条初始化事件 |
| 18:27:05.809 | `/run/user/1000/dsh/profile-BQFU0y/cordis.patch.yml` 被改写（仅 `ui-settings-general.welcomeNoticeVersion`） |
| 18:27:08.069 | 新会话待处理 inbox 被取消，agent 被拆除 |
| 18:27:09.429 | 新会话 `session/end-seed`（重新挂载） |
| 18:27:09.698 | `.config-nixos` 会话 `38133221` 在 269ms 后同样 `session/end-seed` |
| 18:27:16.375 | `auto-continue` 注入 `RESTART_RESUME_MESSAGE` 并启动 turn 74 |

进程 PID 2628345 全程未变，`/proc` 身份与 profile 目录均未更换。`auto-continue` 的注入则只可能来自 `adopt()`（`apply()` 时执行、挂载后等 5s），因此那一刻的插件行被重新 apply。`llm-deepseek` 的 10 分钟轮询在 18:08/18:18/18:28 未被打断，说明重建是局部的，不是全树重启。

## 机理

- 任一设置写入走 `ConfigEditor.edit()`：`writeFileAtomic` 后调用 `reconcileProfilePatches()`，再 `recompose()`，最终 `entry.update()` 作用在根 Include 行上；include 的 `_scheduleApply()` 执行 `root.update(tree)`。
- `dsh-hmr` 同时监听同一文件，首个配置事件必定 reconcile（`lastInputs` 初始为 `undefined`，即使内容未变）。
- `EntryGroup.update` 对每行执行 `Entry.update(options, create=true, force=true)`；未变化的行只发 `loader/partial-dispose` 后 no-op，真正受影响的行会重新 `apply()`。
- 会话层在该范围内：新会话的 agent 在第一条消息落盘前被拆，所有打开的会话被重新 attach。repair 随后把未闭合 turn 补成 `interrupted`，UI 将其渲染成「进程退出」。
- 这条路径成功时不写任何日志；`recompose` 只在 `restart required` 或模块 pending 时 warn。

## 本仓补丁（已实施）

1. `auto-continue`：restart mirror 记录 `{version:2, pid, boot_id}`，日志里区分「本进程重挂」与「上一进程」。重挂后仍会续跑被真正打断的 turn（`canResume` 要求 agent 已 idle 且回合以 interrupted/disposed 结束），但文案不再谎称进程重启。挂载/拆卸/续跑各打一条 warn 日志。
2. `auto-continue`：`RESTART_RESUME_MESSAGE` 改为「重启、崩溃或配置重载中断了本 turn」，不再宣称 harness restarted。
3. `preset-kit`：`resetConnected()` 保留最后一次选中的模型，连接换代时菜单不再瞬间清空。

## 宿主侧待办（需落 flake，本仓不直接改）

1. `ConfigEditor.edit`：`equalExceptVolatile` 成立时短路，不调用 `reconcileProfilePatches`。`welcomeNoticeVersion`、`agent-default-model` 等 volatile 字段的写入不应重建插件树。
2. `dsh-hmr`：初始化 `lastInputs`，避免每个进程的第一个配置事件无条件 reconcile。
3. `repair.openTurnClosers`：不应把仍在途的 turn 关闭；至少区分「进程重启后的残留」与「插件重挂」。
4. 客户端：新建会话不再写 `welcomeNoticeVersion`（或在会话初始化完成后异步写）。
5. UI：`interrupted` 的文案改为「模型请求被中断」，不要再说进程退出。

## 验收

- journal 出现 `auto-continue: restart mirror loaded (..., same process: true)` 且没有跟随 resume。
- 新建会话并触发一次设置写入后，其他打开会话不再出现成批 `session/end-seed`。

## 控制实验（2026-12-13）

[`repro.mjs`](20261213-profile-reload-kills-turns/repro.mjs) 在隔离 `DSH_HOME` 里启动 `dsh headless`，用假 provider 把首个请求挂住，在 turn 在途时从进程内调用 `configEditor.edit()` 改动一个 volatile 行，再放行请求。

结果：**turn 正常完成**，探针插件只 apply 一次（没有被重挂）。可见「宿主侧写配置 + recompose」本身不足以打断 turn；剩余变量在 web 客户端/连接层。上游反馈文本见 [`issue.md`](20261213-profile-reload-kills-turns/issue.md)。
