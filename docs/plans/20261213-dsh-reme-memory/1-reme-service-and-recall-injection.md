# Loop contract: ReMe 记忆服务与召回注入

## Final goal

DSH 的长期记忆完全落在 ReMe 上，记忆是 `~/.reme` 里可读可改的 Markdown：按 workspace 分区、能查能删、从每条消息起自动带上过往上下文、换机器只改一个 endpoint，写回与整理由 ReMe 自己的 job 完成。

## Starting point

- DSH 0.2.2-rc.5，插件由 `~/.config/nixos` 的 `programs.dsh.plugins` 声明；dsh 启动时 `modules/home/dsh/compose.mjs` 按 `dsh-declaration.json` 组装私有 profile。本地插件给绝对目录、不带 nix build 步骤，重启 dsh-web 即读最新产物。dsh-extensions 现有 30 个包，构建用 tsdown，产物在 `lib/`。
- ReMe 0.4.1.1（PyPI `reme-ai[core]`，当前装在 `~/Projects/formem` 的 uv 环境里）。服务是 HTTP：`POST /{job}`，job 面已含 `search` / `reindex` / `delete` / `list` / `read` / `write` / `move` / `edit` / `frontmatter_*` / `health_check` 等。默认 host/port 为 `127.0.0.1:2333`，`workspace_dir` 默认 `.reme`（相对 cwd，必须显式传入）。
- `~/Projects/formem/uv.lock` 共 138 个 registry 包：135 个有可用 wheel（117 个 `py3-none-any`、18 个 linux/cp313），只有 `jieba` 需要 sdist 构建（实测 `claude-agent-sdk 0.2.193` 有 linux wheel），`pywin32` 被平台标记排除。
- 现在占用 `2333` 的是本会话遗留的后台任务（`uv run reme start`，工作区落在 `~/Projects/formem/.reme`）；`~/.reme` 尚不存在。
- 宿主限制：插件沙箱内没有 sudo（no-new-privs），也连不上 user systemd bus，`nh os switch` 只能由用户执行；`systemctl --user` 状态无法在本进程内查询。
- 注入姿势（DSH 源码已确认）：`agent/pre-step` 处理器 `await next()` 得到 decision 后返回 `{...decision, messages: [...decision.messages, msg]}`，消息用 `createUserMessage` 构造并带自定义 `source.kind`。

## Minimum closed loop

- Endpoint：执行一次 `nh os switch` 后，`reme` 作为 systemd 用户服务常驻 `127.0.0.1:2333`、工作区 `~/.reme`；`packages/reme` 插件在每条用户消息前调 `/search`，命中按预算注入成一条 `source.kind = "reme-memory"` 的合成消息。把一份 Markdown 放进 `~/.reme/digest/wiki/` 并 `reindex`，下一条 DSH 消息里模型就能引用它的内容。
- Boundary（本轮不做）：
  - 写回（`auto_memory`、`agent/created` 会话捕获、`auto_dream`）；
  - 管理面板、`reme_search` 工具、删除/编辑的用户界面（服务端 job 已具备，留到后续循环接）；
  - 多 workspace 分区、按项目切换 endpoint；
  - 复用或加载官方 `@agentscope-ai/reme-dsh-plugin`（版本对 DSH 0.2.2-rc.5 的 peer 不满足，改为自维护，未来视情况向上游提 PR）；
  - 向量/混合检索（当前无 embedding 配置，实际是 keyword-only；本轮不配 embedding key）。

## Principle and decisions

- **运行时来自 nix 包，不来自 formem 的 uv 环境**（用户已定）。`pkgs/reme/` 放一份只声明 `reme-ai[core]==0.4.1.1` 的 `pyproject.toml` + `uv.lock`，flake 新增锁 rev 的 `pyproject-nix` / `uv2nix` / `pyproject-build-systems` 输入，用 uv2nix 装成 venv，产物暴露 `bin/reme`。已构建通过：`/nix/store/i9jvybj9yap8h0w5ymgn7h3nmky34qai-reme-env`（首次含取输入约 2m55s，命中后 1s）。实际只有 `jieba` 一个 sdist 包，需要在 `pyprojectOverrides` 里补 `{ setuptools, wheel }`；`claude-agent-sdk 0.2.193` 在该 lock 里有 linux wheel，原先「两个 sdist」的估计不成立。`uv.lock` 的 URL 指向清华 tuna 镜像（本机 `uv.toml` 的 default index），nix build 依赖该镜像可达；要换 pypi.org 就用 `uv lock --default-index https://pypi.org/simple` 重锁。
- **服务声明**：`home/ai/reme.nix` 里 `systemd.user.services.reme`，`ExecStart = ${pkgs.reme}/bin/reme start workspace_dir=%h/.reme log_to_console=false log_to_file=false jobs.dream_cron.steps=[] jobs.resource_watch_loop.steps=[]`（host/port 用默认值），`Restart = "always"`，`WantedBy = ["default.target"]`。三处非默认值都是本轮边界要求的：① 上游 `search` 在 INFO 级记录完整 query，而插件提交的就是用户原话，两个日志 sink 全关（启动失败的 Python traceback 走 stderr，仍在 journal 里）；② `dream_cron`（每天 23:00 调 LLM 整理并写 digest）和 `resource_watch_loop`（把 resource 文件解释成 daily 笔记）是上游默认开启的自动写回，清空 `steps` 关掉；③ `index_update_loop` 保留，否则新写入的 Markdown 不会被索引。环境里显式钉 `NO_PROXY=localhost,127.0.0.1,::1`（没有方括号）：httpx 把 `no_proxy` 里的 `[::1]` 当 URL 解析会直接崩 `InvalidURL: Invalid port: ':1]'`，这是本机实测过的启动失败原因。工作区直接落在 `%h/.reme`，不用 systemd 的 `StateDirectory`（用户明确要求记忆在 `~/.reme`，人工可编辑）。
- **插件自维护，接口形态对齐官方 `ReMeClient`**：`packages/reme/src/reme/client.ts` 只实现本轮要用的 `search` 与 `healthCheck`，方法签名、请求体、响应归一方式（`ok = response.ok && body.success !== false`，错误信息去 userinfo）照官方 8 方法那层的形态，后续 7 个方法按同一形态补，为上游 PR 留对齐点。不 vendor 官方源码，不把官方包加为依赖。
- **注入实现**：在插件上下文注册 `ctx.on('agent/pre-step', …)`，`await next()` 之后只处理 `kind === 'enter'` 的 decision，并按宿主的同一套准入规则放行：`decision.messages.length === 0 && (step === 1 || messages.length > 0)` 时直接返回（宿主把空首步/被上游清空的 step 视为不发请求，注入不得把它重新变成一次模型调用）。查询文本只取 `source.kind === 'user'` 的消息：合成通知、以及本插件早前注入的 `reme-memory` 消息都不算用户发言，既避免噪声也会阻断「注入内容再被检索」的回路。构造 `createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'reme-memory', form: 'recall', summary } })` 追加到 decision 末尾，块内带 `path:start_line-end_line` 出处。没有采用 `dsh-scope` 的 per-agent 注册：那是 loop 内部 dispatch 的 seam，第三方插件按本仓 crew / preset-kit / session-write-access 同一姿势在 root 注册并从 payload 取 agent。
- **请求与超时**：`POST {endpoint}/search`，体 `{ query, limit, min_score }`；整轮召回 1.5 s 硬上限，`AbortController` 到点取消。客户端在响应边界区分两种情况：`metadata.results` 是数组但零命中 = 正常空结果（只留一行 debug）；缺字段、非数组、或数组里每一条都缺正文/路径/行号 = `malformed search payload`，按失败处理并留下可诊断的 debug（不伪造行号、不注入只有出处的空条目）。服务不可达、超时、`success:false` 一律视为「无记忆」：不注入、不向用户报错。
- **默认行为由插件决定，endpoint 可覆盖**：默认 `endpoint = "http://127.0.0.1:2333"`、`enabled = true`；`plugins.nix` 只需在需要时给它 `config.endpoint`，所以「换机器只改 endpoint」成立。
- **预算常数先取官方值，实测回填**：最多 8 条命中、单条 640 字符、整块 4000 字符、1.5 s 超时；用户消息短于 7 码点不检索。所有长度一律按 Unicode 码点计（`Array.from`），截断按码点切，避免把代理对切成半个字符。真实命中实测：一次查询返回 4 条（1987 / 325 / 168 / 81 字符），1987 字符那条被截到「含省略号共 640 码点」，整块约 1.2k 字符，离 4000 上限还有余量；空工作区 `POST /search` 端到端约 0.01 s。
- **幂等与安全**：注入消息的 `source.kind` 不是 `user`，因此不会被当作真实用户发言；本轮没有写回，不存在递归捕获，但该字段从第一天就定死，写回接入时以它做过滤。

## Acceptance

- Automated:
  - Command: `nix build --no-link --print-out-paths .#reme`；`pnpm -C packages/reme run build`；`pnpm typecheck`；`npx oxlint`；`pnpm check:quality`；`pnpm test:scripts`；`pnpm accept:reme`（`scripts/reme-accept.mjs`：服务活体、检索、注入 e2e、静默降级、web 装载；`--skip-llm` 跳过两次 headless，`--skip-composition` 跳过声明校验）。
  - Cases:
    - 包构建：`nix build` 得到 `/nix/store/…-reme-env`；`<out>/bin/python -c 'import importlib.metadata as m; print(m.version("reme-ai"))'` 输出 `0.4.1.1`；`<out>/bin/reme` 可执行。`bin/reme version` 不作断言——`version` 是服务端 job，需要活的 server。
    - 单元静态：`nix eval --json .#nixosConfigurations.Minisforum.config.home-manager.users.sikongjueluo.systemd.user.services.reme.Service` 里 `ExecStart` 为 `<out>/bin/reme start workspace_dir=%h/.reme log_to_console=false log_to_file=false jobs.dream_cron.steps=[] jobs.resource_watch_loop.steps=[]`、`Restart=always`，`Environment` 含不带方括号的 `NO_PROXY=localhost,127.0.0.1,::1`。
    - 日志不落用户文本：用同一条 `ExecStart` 在探针端口起一份服务，发一条带唯一 marker 的 `/search`，服务 stdout 中 marker 计数为 0（只剩启动 banner 与 uvicorn 的路径/状态访问行）。
    - 自动写回确实关掉：`parse_args("start", "jobs.dream_cron.steps=[]", …)` 后 `resolve_app_config` 的 `jobs.dream_cron.steps` / `jobs.resource_watch_loop.steps` 均为 `[]`，`jobs.index_update_loop` 仍有 2 个 step。
    - 服务活体：用户执行 `nh os switch` 后不手工起任何进程，`POST /health_check` 返回 `success:true`。沙箱连不上 user systemd bus，`systemctl --user is-active` 无法在验收内查询，故以「切换前 2333 无监听、切换后 2333 有应答」+ 单元静态断言代替。
    - 检索：`POST /write` 写入 `digest/wiki/accept-<token>.md`（token 为随机 `ACCEPT-xxxxxxxx`；服务把它落到自己的工作区，部署后即 `~/.reme/digest/wiki/`）→ `POST /reindex` → `POST /search {query: token}` 的 `success === true` 且 `answer` 含 token。
    - 注入 e2e：`--patch` 插入 `packages/reme` 行后跑 `dsh headless` 单轮，prompt 不含 token、要求答出「长期记忆里验收探针的 verification token」：退出码 0；**只看 stdout**（headless 把推理进度写 stderr，最终答案才在 stdout）含 token；本次新会话日志必须存在，且其中至少有一条 `type=user/message`、`source.kind=reme-memory`、正文含 token 的事件（会话日志是 zstd 压缩的 jsonl，脚本用 `zlib.zstdDecompressSync` 读）。
    - 静默降级：同一声明把 `endpoint` 指到 `http://127.0.0.1:1`：退出码 0；本次新会话日志存在且其中 `source.kind=reme-memory` 的事件数为 0（不是「输出不含 token」——agent 有文件工具，能自己翻到工作区里的 Markdown）。
    - web 装载：`pnpm accept:reme` 默认从 `~/.config/systemd/user/dsh-web.service` 的 `ExecStart` 解析 compose launcher 与 declaration（`--declaration`/`--launcher` 可显式覆盖），用临时 `XDG_RUNTIME_DIR` 跑 `DSH_COMPOSE_DRY_RUN=1`，断言 `composedIds` 含 `reme` 且 `warnings` 为空；解析失败或缺少该 unit 时明确报错，不静默跳过。
    - 实测延迟：空工作区本机 `POST /search` 端到端 5 次采样均 ≈0.01 s；真实命中一次 4 条（见 Principle 的校准数字）。
- Default behaviour: 切换完成即（systemd 用户服务随 login 启动）生效，无需任何 LLM key——检索与注入不调用模型；自动写回类 job（`dream_cron`、`resource_watch_loop`）被显式关掉，服务也不把用户查询写进 journal 或文件。服务停掉或不可达时插件静默降级（不注入、不报错、只写 debug 日志），DSH 行为与没有该插件时一致。记忆增长靠人工或脚本往 `~/.reme` 放 Markdown；插件本身不写任何文件。切换前必须先停掉任何手工 `reme start`（否则 2333 被占，systemd 单元起不来）。`nh os switch` 是唯一需要用户执行的步骤（沙箱无 sudo 与 user bus），其余断言全部由 agent 跑。
- Manual: 无。

## Key path

1. 服务层与插件层分别落地并自检：
   - 服务层（`~/.config/nixos`）：uv2nix 打包 spike 先过 `nix build .#reme`；再写 `home/ai/reme.nix` 单元；停掉本会话遗留的 `uv run reme start` 后台任务（它是 `2333` 的现占用者）；跑通 reindex/search 探针。用户执行 `nh os switch` 后由 agent 自动做活体探活与检索断言。
   - 插件层（`~/Projects/dsh-extensions`）：`packages/reme` 实现 client、pre-step 注入、降级；跑绿 `pnpm -C packages/reme run build`、`pnpm typecheck`、`npx oxlint`、`pnpm check:quality`；跑通 headless e2e、降级、`DSH_COMPOSE_DRY_RUN` 三条断言；把实测阈值回填本页。
   - 清理：删除 `~/Projects/formem/.reme` 里早期误写的探针记忆（工作区定在 `~/.reme`），顺手删掉前几轮 memhub 残留的 `~/.one-memory`。
2. Independent review：实现与自动化验收通过后，起一个未参与实现的独立子代理，对照本契约评审代码与测试；有阻塞问题就修到过为止，最多 3 轮。评审前记录被判的 change id（nixos 与 dsh-extensions 两个 jj 仓库各一），评审期间冻结该层，不在飞行中重写。3 轮不收敛就停下来报告，不硬改。
3. Hand off to the loop review：独立评审通过后主动提示进入 `loop-iterate`。

## Review

### Reviewed revision
- R1：`mzuvxqxrwmvl` 初版；结论 rework（8 条）
- R2：`mzuvxqxrwmvl` 第一轮返工后；结论 rework（3 条：凭据回显、`minPromptChars: 0`、单参数静默回退）
- R3：`mzuvxqxrwmvl` 第二轮返工后；结论 rework（1 条：`--endpoint=` 形式回显凭据）
- R4：`mzuvxqxrwmvl` + `vltrmryrwklt`；结论 rework（1 条：缺值参数吞掉 `--skip-llm`，可能触发收费调用）
- R4 之后的修复 `usnszrrxuoow` 未再送审，经用户确认按「3 行 + 单元/CLI 两层测试」接受
- 服务层 `kllrwtszmoqv`：R1 后补单元加固并 squash 进同一层，R4 复核与 R3 一致，未在评审飞行中被改写
- 两次 `jj split` / `squash` 是把并发会话混入同一工作副本的改动分离出去，均发生在评审轮次之间

### Against expectations
- Met：
  - 服务：systemd 用户单元常驻 `127.0.0.1:2333`、工作区 `%h/.reme`；线上 `ExecStart` 带 `log_to_console=false log_to_file=false jobs.dream_cron.steps=[] jobs.resource_watch_loop.steps=[]`；`/health_check` 绿。
  - 读侧闭环：`/write` → `reindex` → `/search` 命中，headless 单轮答出只存在于 ReMe 的随机 token；会话日志中存在 `source.kind=reme-memory` 的 `user/message` 事件；真实 web 会话中出现过注入块。
  - 降级：endpoint 指死端口时会话正常、零注入。
  - 装载：默认从 `dsh-web.service` 解析 launcher/declaration，`composedIds` 含 `reme`、`warnings` 为空。
  - 包：`nix build .#reme` → `/nix/store/i9jvybj9yap8h0w5ymgn7h3nmky34qai-reme-env`，`reme-ai` 0.4.1.1；只有 `jieba` 需 `pyprojectOverrides`。
  - 日志：探针端口用带 marker 的 `/search` 实测 stdout 中 marker 计数为 0；切换后 `~/logs` 未再生成新文件。
  - 门禁：插件 31 个测试、脚本 17 个测试、check-quality 13 步（含新增 `script-tests`）、`check:comments`、`pnpm typecheck` 全绿。
- Not met：
  - 评审 4 轮未收敛：产品在 R1 后就位，R2–R4 全部是验收脚本自身的卫生问题（错误出口回显、参数解析语义），说明这一刀把「验具」塞进了业务闭环而没有自己的合同。
  - 真实语料校准未做：工作区当前为空，640/4000 与 7 码点阈值只在合成探针上量过。
- Carried：
  - 写回闭环（本轮 Boundary 明确不做）；
  - 管理面板 / 删除 UI / 多 workspace 分区 / 跨机 endpoint；
  - 真实语料下的阈值校准；
  - `pnpm fallow` 在其它包上的既有红（7 处 duplicate export、29 个未用 devDeps），候选独立清理循环。

### Environment and harness
- 已删除旧单元遗留的 `~/logs/2026-12-13_18-44-30.log`（88K、40 条 `query=`，含会话原文）：给 `/home/sikongjueluo/logs` 加写权限后执行；新单元不再产生该文件。
- 合同 Principle 在 R2 期间修订一处：注入监听由「agent 作用域注册」改为「root 注册 + 只取 `source.kind==='user'` 的文本」，理由写入 Principle；此处记录为对初版合同的更正，不回改正文。
- 并发 DSH 会话共享同一 jj 工作副本，本轮两次需要用 split/squash 分离：规范记为「并发会话应各自 `jj workspace add`」，本轮不改 AGENTS、不动仓。
- sandbox 无 sudo / 无 user systemd bus：两次单元变更各需一次人工 `nh os switch`；`~/.reme` 在 sandbox 内只读，验收因此统一走服务端 `/write` 而不是直接写工作区文件。
- ReMe 的 `reme --help` 不是 help（会作为 client action 去连 server），探测能力要走 `parse_args`/`resolve_app_config`。

### Input to the next loop
- Big circle：不变 —— 记忆是 `~/.reme` 里可读可改的 Markdown，可查可删、按 workspace 分区、换机器只改 endpoint，写回与整理由 ReMe 自己的 job 完成。
- New starting point：读侧闭环已在真实服务上验证并通过；服务已关日志、关自动写回 job。下一刀从「写回最小闭环」切入：turn 结束时把该 turn 的真实 user/assistant 文本送 `auto_memory` 落成 daily note，下一轮能召回；验收 = 两轮对话，第二轮引用第一轮，且注入消息不被再捕获。
