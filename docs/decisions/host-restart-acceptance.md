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

## M1 操作清单（以 loop 3 花名册为例）

1. 建隔离目录并派两个 worker（一个实现、一个审查），`cwd` 指向各自的 jj workspace。
2. 实现者改文件并交卷；观察 lead 下一步思考前是否出现花名册，3 分钟内不应重复出现。
3. 让 lead 调 `list_agents`，输出应是同一份花名册文本。
4. 让 lead 把带 `<ws>@` 的审查任务发给该 workspace 的作者：应出现一行自审提醒；改派空闲成员不应出现。
5. 红线：不改原生工具入参、`value`、`isError`；花名册 ≤6 行 + 至多 1 行提示；worker 侧看不到花名册；不硬拦 `send_message`。

## 相关

- 宿主边界与安装循环：[AGENTS.md](../../AGENTS.md)
- 宿主侧问题的处理方式：[docs/plans/dsh-sandbox-ssh-fix.md](../plans/dsh-sandbox-ssh-fix.md)
