# 宿主重启与真机验收

M1 类验收（需要「真实宿主加载新构建」的验证）之前读这一页。插件代码在本仓库，宿主与 profile 由用户的 nix 配置管；两者之间只有构建产物这一层连接。

## 谁负责

- 构建由 agent 做：`pnpm build` 更新各包的 `lib/index.js` 与 `lib/client.js`。
- **重启 dsh 进程由用户做**。agent 不改 `~/.dsh`、不重启用户会话，也不把「端口有响应」当成已重启的证据。
- 会话所在沙箱连不上用户服务总线时（例如 `curl` 返回 401），只能说明有服务在监听，不能说明加载的构建是新的。

## 步骤

1. 构建并确认产物里有新代码：
   ```sh
   pnpm build
   grep -c '<新代码里的一个标记>' packages/<name>/lib/index.js
   ```
2. 请用户重启 dsh（web 宿主）。新进程启动时才会重新加载 `lib/index.js`。
3. 确认宿主加载的是新构建：比较产物修改时间与进程启动时间，产物比进程新就说明还在跑旧代码。profile 里的包是指向仓库的符号链接，重建会更新文件，但已加载的模块不会热替换。
   ```sh
   stat -c '%y %n' packages/<name>/lib/index.js
   ps -o lstart= -p "$(pgrep -f 'dsh.*web' | head -1)"
   ```
   **agent 的 bash 跑在 `bwrap --unshare-pid` 里时看不到宿主进程**（`ps` 只有沙箱自己），这一步用不了，只能行为取证：找一条只有新构建才会产生的输出。花名册的现成探针是团队为空时调 `list_agents`——新构建返回 `[Team | 0 members, 0 running]`，旧构建返回宿主原生列表。
4. 在新会话或重启后的续接会话里跑 M1 清单。重启前已存在的会话仍运行旧代码，不能拿来验收。
5. 验收结论连同构建时间、进程启动时间、会话 id 写进对应 loop 的 Review。

## 会话日志取证

M1 里有些结论模型侧看不到，只能从宿主会话日志取：注入延迟、worker 是否收到某类注入、cwd 何时被改写。日志位置：

```text
~/.dsh/sessions/--<工作目录转义>--/<session-id>/session.v4.jsonl.zstd
```

目录名把工作目录的 `/` 换成 `-` 并去掉首尾斜杠；`session-<uuid>` 目录是子代理会话。文件是 zstd 压缩的 JSONL，每行一个事件，带 `type`、`seq`、毫秒时间戳 `time` 与 `data`。解压与统计放在同一次 bash 调用里完成（每次调用的 `/tmp` 是隔离的）。

- **注入耗时**：找 `step/start` 与紧随其后的 `user/message`（`data.source.kind == "roster"`），两条事件的 `time` 差就是花名册组装成本，含 `listDescendants` 与全部成员状态读取。loop 4 实测：重启后 8 个冷会话 13 ms，冷却到期全缓存命中 1 ms。
- **worker 是否收到注入**：在 worker 的 `session-<uuid>` 日志里数 `"kind":"roster"`，应为 0。**不要问 worker 自报**——它的回复会被上一轮任务上下文带偏（loop 4 两次实测都答非所问），模型自报不能当隔离证据。
- **cwd 变更**：`working-directory/change` 事件记录投影改写。成员原来的 workspace 目录被删除后，它下次唤醒时宿主会写一条改回项目根目录的事件，花名册随之显示 `cwd: .`。

## M1 操作清单（以 loop 3 花名册为例）

1. 建隔离目录并派两个 worker（一个实现、一个审查），`cwd` 指向各自的 jj workspace。
2. 实现者改文件并交卷；观察 lead 下一步思考前是否出现花名册，3 分钟内不应重复出现。
3. 让 lead 调 `list_agents`，输出应是同一份花名册文本。
4. 让 lead 把带 `<ws>@` 的审查任务发给该 workspace 的作者：应出现一行自审提醒；改派空闲成员不应出现。
5. 红线：不改原生工具入参、`value`、`isError`；花名册 ≤6 行 + 至多 1 行提示；worker 侧看不到花名册；不硬拦 `send_message`。

验收期间保留夹具 workspace 目录。删除后，成员下次唤醒时宿主会把 cwd 改回项目根（见上节 `working-directory/change`），`ws` 断言与自审提醒随之失效；要重测就新建成员，不要复用已被改写的成员。

## 相关

- 宿主边界与安装循环：[AGENTS.md](../../AGENTS.md)
- 宿主侧问题的处理方式：[docs/plans/dsh-sandbox-ssh-fix.md](../plans/dsh-sandbox-ssh-fix.md)
