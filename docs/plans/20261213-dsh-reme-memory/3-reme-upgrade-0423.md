# Loop contract: ReMe 0.4.2.3 升级（写回前置）

## Final goal

记忆自动增长，而「记什么、怎么切、怎么提炼」全部归 ReMe：DSH 只做两件薄事——turn 结束把真实对话交出去，step 之前把召回注入回来；记忆本体是 `~/.reme` 里可读可改的 Markdown，可查可删、按 workspace 分区、换机器只改 endpoint。

## Starting point

- loop 1（读侧）已上线；loop 2（DSH 侧投递）已评审通过，`kpxsolywwxpl`。服务当前固定 `reme-ai 0.4.1.1`。
- 0.4.2.3 与本轮相关的三处差异（从 PyPI wheel 实测）：① `JobConfig.enabled` 才真正停 job（`application.py` 跳过其启动、HTTP/MCP 不再 serve）；② 插件机制存在（`reme.plugins` entry point group + 包内 `plugin.yaml` 的 `backends` / `application_defaults` + 配置 `plugins: [...]`）；③ 默认配置新增 `optimize_index_cron`、`proactive_refresh` / `proactive_refresh_cron`、`session_*`、`job_status`、`app_config` 等 job。
- 单元当前用 `jobs.dream_cron.steps=[] jobs.resource_watch_loop.steps=[]` 关写回；新版本改用 `enabled=false`。
- 0.4.2.3 的 `/reindex` 语义变了：它只重建 BM25/embedding/tag 索引、**不再重扫工作区文件**；新写入的 Markdown 由 `index_update_loop` watcher 异步索引（实测写入后约数秒可检索）。因此读侧验收从「write → reindex → search」改成「write → 轮询 search 直到命中（≤30 s）」。
- 依赖解析：`uv lock` 需要用 PyPI 作为 default index（`reme-ai 0.4.2.3` 的 core extra 新增 `openai-codex`，清华镜像还没有）；`requires-python` 收窄到 `>=3.13,<3.14`，与 nix 侧 python313 一致。
- 真实服务目前没有 ingest job（`/ingest_turn` 返回 404，预期）。

## Minimum closed loop

- Endpoint：`nh os switch` 后服务跑在 `reme-ai 0.4.2.3`，`/health_check` 绿，读侧 `reme-accept` 全绿；写回/模型类 job（`dream_cron`、`resource_watch_loop`、`proactive_refresh_cron`）全部 disabled；日志仍不落用户原文；`reme.plugin` 与 `reme.plugins` entry point group 在 nix 产物里可用——为下一轮 formem 插件铺路。
- Boundary（本轮不做）：
  - 写 formem Python 插件、实现 ingest job、配置任何 LLM key；
  - 改 DSH 插件（`packages/reme`）；
  - embedding / 向量检索；
  - 升级后的新功能（proactive、session_* 等）接线。

## Principle and decisions

- **版本固定 `reme-ai[core]==0.4.2.3`**（PyPI 当前 latest），`pkgs/reme/uv.lock` 重锁、nix 包重建；不跟随浮动版本。
- **写回/模型类 job 用 `enabled=false`**：`dream_cron`（23:00 提炼）、`resource_watch_loop`（resource 文件解释成 daily 笔记）、`proactive_refresh_cron`（每日 18:00 主动兴趣刷新，走模型）；保留 `index_update_loop`（索引跟随文件变化）、`digest_watch_loop`（catalog 更新）、`optimize_index_cron`（索引维护，无模型）。
- **日志与网络边界不变**：`log_to_console=false log_to_file=false`（上游 INFO 会记录完整检索 query）、`NO_PROXY=localhost,127.0.0.1,::1`（无方括号，httpx 的 `[::1]` 会崩）。
- **升级不改行为承诺**：读侧召回/注入的配置与语义不变；`plugins` 默认为空，插件机制不被意外启用。
- **参数名以新版本为准**：若 0.4.2.3 改了某个 CLI 字段名，以「服务能起 + 覆盖项确实生效」为准调整，并在合同里回填。
- **关掉 0.4.2.3 新增的默认 HTTP 面**：新版本 `service.web_enabled` 与 `service.mcp_enabled` 默认都是 `true`——会把 ReMe 自带 SPA 挂到 `GET /`、MCP 挂到 `POST /mcp`；而它的 SPA 兜底路由让「未实现 job」的 POST 从 404 变成 405（`/ingest_turn` 实测 405）。本轮边界是「只做升级、不接新功能」，所以单元显式加 `service.web_enabled=false service.mcp_enabled=false`：恢复 0.4.1.1 的 HTTP job 面，`/ingest_turn` 回到 404，这也让上一轮合同里「404 = ReMe 侧未实现」的信号继续成立。
- **锁文件的两个不变量写进 `pkgs/reme/pyproject.toml`**：必须用 PyPI 作为 default index（清华镜像缺 `openai-codex`），`requires-python` 钉在 3.13 单行（与 flake 的 python313 一致）。

## Acceptance

- Automated:
  - Command: `nix build --no-link --print-out-paths .#reme`；`<out>/bin/python -c 'import importlib.metadata as m; print(m.version("reme-ai"))'`；`<out>/bin/python -c 'import reme.plugin, reme.entry_point as e; print(e.PLUGIN_ENTRY_POINT_GROUP)'`；`nix eval --json .#nixosConfigurations.Minisforum.config.home-manager.users.sikongjueluo.systemd.user.services.reme.Service`；探针端口跑单元同款命令行；`node scripts/reme-accept.mjs --skip-llm`；`node scripts/reme-accept.mjs`（完整，含两次 headless）。
  - Cases:
    - 版本：`reme-ai` 报 `0.4.2.3`；`bin/reme` 可执行。
    - 插件机制就绪：`reme.plugin` 可导入，`PLUGIN_ENTRY_POINT_GROUP == "reme.plugins"`。
    - 单元静态：`ExecStart` 含 `jobs.dream_cron.enabled=false jobs.resource_watch_loop.enabled=false jobs.proactive_refresh_cron.enabled=false`、`log_to_console=false log_to_file=false`，`Environment` 的 `NO_PROXY` 不含方括号。
    - 探针运行：用单元同款命令行在 2334 起服务 → `/health_check` 成功；`POST /app_config` 读到三个写回/模型 job `enabled=false`、索引类 job `enabled=true`、`service.web_enabled/mcp_enabled` 均为 `false`；`/job_status` 里三个关闭 job 零执行、两个保留 loop 在跑；`/ingest_turn`、`/mcp`、`GET /` 均返回 404；带唯一 marker 的 `/search` 不出现于服务 stdout。
    - 读侧回归：`reme-accept --skip-llm` 全绿（含真实 declaration 的 web 装载断言；写入后轮询 `/search` 直到 watcher 索引到 token）。
    - 召回不回归：完整 `reme-accept` 两次 headless 全绿（token 只存在于 ReMe，回答里答出；会话日志有 `source.kind=reme-memory` 事件）。
- Default behaviour: 切换后服务自动重启在新版本，随 login 常驻；日志与写回边界与上一轮一致；HTTP 面只有 job 端点（`web_enabled=false`、`mcp_enabled=false`，`GET /` 与 `/mcp` 均为 404）；全程不需要任何 LLM key；`/ingest_turn` 仍是 404（ReMe 侧插件未实现）。
- Manual: 无（`nh os switch` 是部署动作，不算验收项）。

## Key path

1. nix 层：`pkgs/reme/pyproject.toml` 升到 0.4.2.3 → `uv lock` → `nix build .#reme` → 单元参数换成 `enabled=false` → 探针端口自检（health / job_status / marker 日志）。用户执行 `nh os switch` 后由 agent 跑服务侧断言与读侧回归。
2. Independent review：实现与自动化验收通过后起独立子代理对照本契约评审；记录被判的 change id（`~/.config/nixos`）并冻结该层，最多 3 轮；3 轮不收敛停下报告。
3. Hand off to the loop review：评审通过后提示进入 `loop-iterate`。

## Review

### Reviewed revision
- R1：`msnkwkkwwqom`@`568ae8ca` → 评审受阻（环境问题，未产生代码结论），换可执行工具的路线重跑
- R1'：`msnkwkkwwqom`@`568ae8ca` → rework（2 条阻塞：0.4.2.3 默认打开 web/MCP 暴露面；SPA 兜底路由让「未实现 job」从 404 变成 405）
- R2：`msnkwkkwwqom`@`16dbe9fb` + `lwqqxmzzxmvn`@`41762dab` + `vrxtytmtovwr`@`4160879b` → **pass**
- 两个仓库的 `@` 都是无关工作；被评层与线上部署内容逐字一致

### Against expectations
- Met：
  - 版本：`nix build .#reme` → `/nix/store/2vvsbjgq…`，`reme-ai 0.4.2.3`；线上 `/health_check` 报 `ReMe v0.4.2.3 - healthy`。
  - 插件机制：`reme.plugin` 可导入，`PLUGIN_ENTRY_POINT_GROUP == "reme.plugins"`，entry point 列表为空。
  - 单元：`nix eval` 与磁盘单元逐字一致，含三个 `jobs.*.enabled=false`、`log_to_console/file=false`、`service.web_enabled/mcp_enabled=false`、`NO_PROXY` 无方括号。
  - `enabled=false` 真停：`/app_config` 三个 job `false`、索引类 `true`；`/job_status` 三个 job 0 次执行、两个保留 loop 各 1 条 running；源码三道闸门（start 前 return、`check_enabled`、路由过滤）对齐。
  - 日志边界：带 marker 的 `/search` 后 journal 0 命中；`~/logs` 0 文件。
  - 暴露面：`POST /ingest_turn` → 404（默认配置下是 405）、`POST /mcp` → 404、`GET /` → 404。
  - 读侧回归：完整 `reme-accept` 独立复跑 63.5 s 全绿（watcher 命中、headless 答出 token、会话日志有 `source.kind=reme-memory`、死端口零注入、真实 declaration 组合无 warning）。
  - 依赖：`uv.lock` 中清华镜像 URL 0 条、151 包全部 pypi.org、`requires-python = "==3.13.*"`；产物 narHash 与首轮一致（本轮只改单元与注释，包字节未变）。
  - Boundary：nix 层只动 3 文件；`packages/reme` 自 loop 2 未改；formem 仍空壳；无 LLM key。
- Not met：无功能项未达成。
- Carried（进下一轮）：
  - N5 上游 0.4.2.3 重写了 markdown chunker，命中项的 `text`/行号可能与 0.4.1.1 不同（DSH 读取的字段与阈值未变，仅记录）；
  - N6 验收前先用 `/app_config` 确认 `index_update_loop.enabled`，避免「索引 loop 被关 → 轮询白等 30 s」；
  - N7 非空旧索引的兼容性本轮未覆盖（工作区本就是空的）；
  - formem Python 插件与真实 `/ingest_turn` job（下一轮主体）。

### Environment and harness
- `nix build --no-link` 的产物会在两次调用之间被 GC：验收与评审都应加 `-o` out-link 固定。
- 合同叙述层滞后已记录、不回改正文：`:10` 的「三处差异」实为四处；`:46`「HTTP 面只有 job 端点」严格说 FastAPI 的 `/docs`、`/redoc`、`/openapi.json` 仍 200（0.4.1.1 相同，非本次变化）；`:51` 的 Key path 未同步新参数。
- 0.4.2.3 默认 `service.web_enabled/mcp_enabled = true`（SPA + MCP）；本轮显式关闭并写进 Principle，`/ingest_turn` 因此保持 404 语义。
- `/reindex` 在 0.4.2.3 只重建索引、不重扫文件：验收改为轮询 watcher（合同 Principle/Acceptance 已记录）。

### Input to the next loop
- Big circle：不变 —— 记忆是 `~/.reme` 里可读可改的 Markdown，可查可删、按 workspace 分区、换机器只改 endpoint，写回与整理由 ReMe 自己的 job 完成。
- New starting point：基础设施就绪 —— ReMe 0.4.2.3 + `reme.plugins` 插件机制 + `plugins: []` 可启用 + DSH 侧投递已生效（journal 每轮 `POST /ingest_turn` 404）。下一轮 = 写 formem Python 插件（用户设计）→ 真实 ingest job → 端到端验收（第一轮对话后 `~/.reme/daily/<今天>/` 出现文件，新会话召回原话，零 LLM key）。
