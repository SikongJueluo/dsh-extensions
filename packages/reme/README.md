# dsh-reme

DSH 的 ReMe 记忆接入层：每条用户消息进入模型之前，向 ReMe 服务检索一次工作区记忆，把命中的 Markdown 片段作为一条**非 `user` 源**的合成消息注入本轮 step。一条 Cordis 插件行（`id: reme`）。

记忆本体不在这个包里，而是在 ReMe 工作区（默认 `~/.reme`）的 Markdown 文件里：可以人工编辑、`grep`、`git diff`。插件负责三件事：把每轮对话投递给写回 job（`POST /ingest_turn`），在每条用户消息前按项目范围召回并注入（`POST /search_scoped`），以及在设置页只读展示记忆整理（Observer）的状态与每日预估费用。

## 依赖与默认值

- 需要 ReMe 服务在 `endpoint` 上提供 `POST /search_scoped`（formem 插件提供，见 formem 仓）；本仓库的部署用 nix 包 + `systemd --user` 单元常驻 `127.0.0.1:2333`，工作区 `~/.reme`。
- 服务必须确认本次查询已按会话目录限定范围（`metadata.scope` 回执）。只提供旧 `POST /search` 的服务会被当作「无法确认范围」：插件不注入任何记忆，也不会退回全工作区检索。
- 检索不需要任何 LLM key；服务没起来时插件静默降级（见下）。
- 跨机器部署时，服务端必须能看到会话所在目录的绝对路径并据此判断归属；看不到目录（或目录不在服务端）就属于「无法确认范围」，插件不会注入。
- 换机器只改 `endpoint`：

```yaml
- insert:
    - id: reme
      name: dsh-reme
      config:
        endpoint: http://192.168.1.10:2333
```

| 键 | 默认 | 说明 |
|---|---|---|
| `endpoint` | `http://127.0.0.1:2333` | 服务基地址；跨机器时只改这一项 |
| `enabled` | `true` | 关闭后完全不注册 pre-step 监听 |
| `limit` | `5` | 每次向服务要几条命中 |
| `minScore` | `0` | 低于该分数的命中丢弃 |
| `timeoutMs` | `1500` | 单次召回硬上限，超时按「无记忆」处理 |
| `maxHits` | `8` | 单轮最多注入几条 |
| `maxItemChars` | `640` | 单条命中最多保留多少字符 |
| `maxTotalChars` | `4000` | 整块注入的上限 |
| `minPromptChars` | `7` | 用户消息短于此不检索（按码点计；避免「继续」「ok」这类短句触发噪声召回） |

## 行为

1. `agent/pre-step` 瀑布里先 `await next()` 取得本轮 step 的默认 decision；只处理 `kind === 'enter'`，并且沿用宿主的空 decision 规则（首步为空或被上游清空的 step 不注入，避免把「不发请求」重新变成一次模型调用）。会话工作目录取 `agent.session.header.cwd`，与写回时记录的 `cwd` 同源。
2. 只取 `source.kind === 'user'` 的消息文本：合成通知、以及本插件早前注入的 `reme-memory` 消息都不算用户发言。文本短于 `minPromptChars`（按 Unicode 码点计）直接放行。
3. `POST /search_scoped {query, limit, min_score, cwd}`，整轮 1.5 s 上限；失败/超时/空命中都放行。
   服务端在 `metadata.scope` 回执里声明 `applied: true` 并原样回显 `cwd`，插件核对这两项：
   情景记忆只在同一项目内召回由服务端负责，插件只接受「已确认范围」的结果。
4. 命中按 `path:start_line-end_line` 去重、按预算截断（按码点切，不切断 emoji），拼成一块带出处的文本；放不下的命中跳过，后面的短命中仍可入选。
5. 以 `source.kind = "reme-memory"`、`source.form = "recall"` 的合成消息追加到 decision 末尾。

注入消息的 source 不是 `user`，所以它既不会被当成真实用户发言，写回时也能按 `kind` 过滤掉，避免把注入内容再记成记忆（`ingest` 默认只投递根 agent 的真实 turn）。

## 浏览器端：本轮召回

启用带客户端的 ReMe 插件后，已完成回复的操作栏里会出现一个注入图标和片段数。点开是一张只读浮层：

- 内容全部来自会话事件里那条 `source.kind = "reme-memory"` 的持久化注入：按原顺序逐条列出 `path:start-end` 与当时的正文（含 `…` 截断标记），分条不可靠时整段展示并不显示条数。只有能确认轮次边界和回复标识时才出入口；没有召回、记录不可读或事件还没补齐时不显示入口和空位。
- 查看、展开、刷新都不检索记忆、不调用模型，也不重新读取当前笔记：源笔记被改写或 ReMe 离线后，历史仍显示当时的原文。
- 浮层按触发按钮的位置实测摆放（CSS anchor 在聊天滚动容器里会退化到全窗口兜底），随滚动与窗口尺寸重新定位；再次点击、关闭按钮、Esc 和点外部都能关闭，键盘关闭后焦点回到触发按钮，开关不推挤消息。
- 只表达「当时提供给模型」，不代表模型采纳了这些片段。

开发与验收：

```sh
pnpm -C packages/reme run test        # 归属解析与交互单测
pnpm build:storybook && pnpm shot reme-recall-popover--items --theme dark
node scripts/reme-recall-accept.mjs   # 隔离 home + 假 ReMe：三轮、翻页、刷新、离线、深浅与窄屏截图
```

## 浏览器端：记忆整理与费用（只读）

设置左侧导航的「记忆」是这张只读页的入口（独立分区，不在「插件」分区的标签页下），数据来自宿主经 `endpoint` 连接读取的两个 formem 接口：

- `POST /observer_status`：Observer 的启用/配置状态、模型、首次启用时间与积压。状态不是健康心跳；`answer.usage` 的累计值不当作今日费用，`answer.history.tasks` 不下发。
- `POST /observer_usage`：按 `project`/`task`/`since`/`until` 聚合账本。`task=incremental` 是自动整理，`task=history` 是历史补处理；两端时间都包含，所以相邻自然日都按「本地零点」到「次日零点前 1µs」请求，午夜调用只计一次。

口径：今日 = 今天零点至本次刷新时刻（自动 + 补处理，补处理金额单列）；日均 = 截至昨天、首次启用后最近最多 7 个完整自然日、只算自动整理，除以有完整记录的天数并标明天数（无调用的完整日也计入，记录不全的日子不按零计入）；趋势与日均同窗口、最右单列今天；本月 = 当月首日零点至本次刷新时刻的合计。金额是服务按模型价格算出的估值，按币种分别展示，不换汇、不相加；缺单价或有调用缺用量时标明不完整，不把未知显示为零。浏览器只向宿主通道 `POST /dsh-reme/observer/snapshot` 取数，不直连 ReMe 服务，也不读本地账本。

项目筛选默认「全部项目」，选项来自宿主 workspace registry 里能解析出账本键（`repo:<仓库根>` / `dir:<目录>`，与 formem 的归属规则一致）的目录；状态信息始终是全局的，不随筛选变化。打开/手动刷新/切换项目时才取数，页面停留与关闭不轮询；刷新失败保留上次成功的数据并标出时间，不冒充最新。旧版 formem 没有这两个接口时页面提示接口不存在，召回与写回不受影响。

开发与验收：

```sh
pnpm -C packages/reme run test              # 日边界/汇总/解析/格式与页面状态单测
pnpm build:storybook && pnpm shot reme-observerpage--normal --theme dark --size 900x1000
node scripts/reme-observer-accept.mjs       # 隔离 home + 假 ReMe：七组验收断言、深浅/窄屏截图与请求账本
```

## 降级

服务不可达、超时、返回 `success:false`、载荷不合法（`results` 缺失或每条都缺正文/路径/行号）、
`metadata.scope` 缺失或未确认（`applied` 不是 `true`，或回显的 `cwd` 与所发不同）、命中为空，
都只写一行 debug 日志并放行本轮 step；用户不会看到任何报错，DSH 行为与没有该插件时一致。
其中「未确认范围」是刻意不放行的：加载旧版 formem 的服务即便返回成功，也不会把未经筛选的原文注入会话。

## 部署侧默认值

本仓库的 nix 部署（`~/.config/nixos/home/ai/reme.nix`）把服务日志全关、并清空 `dream_cron` 与 `resource_watch_loop` 的 steps：上游在 INFO 级会记录完整检索 query（即用户原话），而这两个 job 是默认开启的自动写回。`index_update_loop` 保留，负责把新写入的 Markdown 建成索引。

`no_proxy` 里带方括号的 `[::1]` 会让 httpx 客户端直接崩（`InvalidURL: Invalid port: ':1]'`），部署 ReMe 服务时把 `NO_PROXY` 写成 `localhost,127.0.0.1,::1`。
