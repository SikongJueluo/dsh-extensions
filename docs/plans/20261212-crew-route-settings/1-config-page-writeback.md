# Loop contract: crew 委派路由设置页与写回

## Final goal

委派策略完全图形化：路由、候选、排序、模型与思考档位、ACP preset、配额与可用性都在设置页里管，`crew.yaml` 仍是可读、可版本化的唯一真源；改一条路由从「查 provider id、改 Nix、rebuild」变成设置页里的几次点击。

## Starting point

- `~/.dsh/crew.yaml` 现在是 home-manager 软链（0444），源在 `~/.config/nixos/home/ai/dsh/default.nix` 的 `home.file.".dsh/crew.yaml"`；插件和未来的 GUI 都写不进去，`home-manager switch` 还会覆盖手改。
- `packages/config` 负责读、解析、整份校验、目录监听与 fail-closed；`ConfigStore` 只有 `state/get/subscribe/reportFailure`，没有写 API，也没有主动 reload。
- crew 宿主侧：`Config{provider,configFile}`、`parseCrewPolicy`（严格键：root/route/candidate）、`selectRoute` 按候选顺序跳过解析失败与套餐配额耗尽的候选、`startChild` 只传 `agentOptions`。
- 宿主 `SubagentStartRequest.agentPreset` 已存在，spawn provider 的 `capabilities.agentPreset = true`。ACP provider id 是 `acp-<id>`，adapter 要求子 agent 的 preset 等于 `spec.presetId ?? provider`；ACP 状态路由 `GET /dsh-acp-provider/status` 返回 `{backends:[{id,presetId?,status}]}`。
- `ctx.llm.listProviders()` 给已注册 provider；`listModels(provider)` 给模型与 `reasoning.efforts/defaultEffort`。ACP 的目录读取可能拉起后端进程，不能全量预取。
- i18n 现状：`ctx.locale` 已提供命名空间、扁平「键 → 模板」、`{name}` 插值、英文兜底；8 个插件在 TS 里内联 `{zh,en}`，handoff 直接写死中文，客户端没有 JSON 文案表。
- 客户端挂载点是 `settings.section`；`scripts/check-client.mjs` 会 materialize client bundle 并渲染每个注册 slot；`pnpm shot` 可截 storybook 静态页。

## Minimum closed loop

- Endpoint: 设置页新增「委派路由」分区，能编辑 route 的 `desc`、增删候选、拖动排序；候选 provider 来自宿主 live 注册表，模型与思考档位按 provider 懒加载；选 `acp-*` 时自动补 `preset`。保存时先整份校验，再原子写回 `~/.dsh/crew.yaml`；文件被外部改过就拒写；写后热加载，新建委派立即用新策略，不重启。Nix 只负责首次播种。
- Boundary: 不做运行时失败重试（交给 auto-continue）；不做配额与可用性展示；不碰 more-providers 的账号管理；不迁移其他插件的 i18n，也不加全仓中文检查脚本；文件缺失时不在界面新建；不做后台子 agent 的失败换人。

## Principle and decisions

### 真源与落盘

- `crew.yaml` 仍是唯一真源；插件的 `registerConfig` 监听、整份校验、fail-closed 语义不变。
- 不可逆决策（已确认 A）：Nix 不再管理文件内容，只在文件不存在时播种。`home.file.".dsh/crew.yaml"` 删除，换成 activation：
  ```nix
  home.activation.dshCrewSeed = lib.hm.dag.entryAfter [ "writeBoundary" ] ''
    target="$HOME/.dsh/crew.yaml"
    if [ -L "$target" ]; then rm -f "$target"; fi
    if [ ! -e "$target" ]; then install -m 0600 ${./crew.yaml} "$target"; fi
  '';
  ```
  首次 switch 把旧软链换成普通文件（0600），之后不再覆盖。模块参数从 `{...}` 改成 `{ lib, ... }`。
- 写协议：revision 是文件原始字节的 sha256；`GET` 返回 `revision`；`PUT` 带 `revision`，在 `withFileLock(file)` 内重读、比对、校验、`writeFileAtomic(file, text, { mode: 0o600 })`。序列化用固定文件头加 `yaml.stringify({ routes }, { lineWidth: 0 })`；`routes` 内手写的注释会在保存后丢失，这是接受的代价。
- 写前在锁内复查目标：软链 → `403 { reason: 'symlink' }`；读到的普通文件在被写前换成另一个 inode → `409 conflict`；不可写 → `403 { reason: 'permissions' }`，绝不把软链替换成普通文件。
- 已知限制：`writeFileAtomic` 用 rename 提交，无法与外部 `ln -sfn` / `mv` 做原子互斥，锁只约束本插件的写者；外部在“最终复查”与 rename 之间的微秒级窗口换链不在威胁模型内。
- 宿主路由统一在前缀 `/dsh-crew` 下，所有请求先过 `connection.requestRejection(req)`；请求体上限 64 KiB；响应 `cache-control: no-store`。

### 数据模型

- `RouteTarget` 增加可选 `preset?: string`；`parseCrewPolicy` 的候选键集合变成 `provider/model/reasoningEffort/preset`，`preset` 非空才保留。
- route 的 `desc` 不新增字段：它已经是系统提示路由表里给模型看的那一行，GUI 直接编辑它。
- `subagent`/`create_agent` 的候选落到 `acp-*` 且没有 `preset` 时，`selectRoute` 跳过并给出 `acp preset missing`，有后续候选就继续，没有则报错点名该字段。

```yaml
routes:
  execute:
    desc: 用于常规代码执行、文件修改、资料查找和结果可以直接验证的任务；成本较低。
    candidates:
      - provider: command-code
        model: deepseek/deepseek-v4.1-flash
        reasoningEffort: high
      - provider: acp-qoder
        model: qwen3-coder
        preset: acp-qoder
```

### 宿主接口（供客户端调用）

```text
GET /dsh-crew/config
200 {"file":"/home/u/.dsh/crew.yaml","exists":true,"writable":true,"revision":"<sha256>","policy":{"routes":{...}}}
200 {"file":"...","exists":false}                                   // 文件缺失
200 {"file":"...","exists":true,"writable":false,"reason":"symlink","revision":"...","policy":{...}}
200 {"file":"...","exists":true,"writable":true,"revision":"...","error":"config.routes.x: ..."}  // 内容无效

PUT /dsh-crew/config {"revision":"<sha256>","policy":{"routes":{...}}}
200 {"revision":"<sha256>","policy":{...}}
400 {"error":"config.routes.execute.candidates[0].model: expected a non-empty string"}
403 {"error":"read-only","reason":"symlink"}
404 {"error":"the configuration file does not exist"}
409 {"error":"conflict","revision":"<sha256>","policy":{...}}

GET /dsh-crew/catalog
200 {"providers":[{"id":"command-code","name":"Command Code"}]}

GET /dsh-crew/catalog/<provider>
200 {"models":[{"id":"deepseek/deepseek-v4.1-flash","name":"DeepSeek V4.1 Flash",
                "efforts":[{"id":"high","name":"High"}],"defaultEffort":"high"}]}
404 {"error":"unknown provider"}   502 {"error":"<catalog failure>"}
```

- 保存成功后宿主自己 reload，并等 store 发布新 revision 再回 200；`parseCrewPolicy` 的错误文本原样放进 400，前端按 `config.routes.*` 路径定位。
- ACP 的 preset 由客户端映射：`acp-<id>` → 同 id backend 的 `presetId ?? 'acp-' + id`；`/dsh-acp-provider/status` 404（插件未装）时静默跳过，不报错。

### 客户端

- 新分区注册到 `settings.section`，id `dsh-crew`，`label` 走新 i18n helper；布局为左路由列表、右详情（`desc` 文本框 + 候选表格 + 拖拽把手），底部保存栏显示 revision 状态。
- 候选行：provider 下拉（`GET /dsh-crew/catalog`）→ 模型下拉（按 provider 懒加载 `/catalog/<provider>`）→ 思考档位下拉（模型 `efforts`，可留空）→ 拖拽把手。移动端用 `PointerSensor` 约 200ms 延迟，避免抢滚动；`KeyboardSensor` 默认键位保留；读屏播报经 `Accessibility.configure` 用 messages 里的中英文案。
- 拖动依赖 `@dnd-kit/react` 与 `@dnd-kit/dom`，catalog 精确钉 `0.5.3`；重排逻辑抽成纯函数 `moveCandidate(list, from, to)`，供单测。
- 保存分支：200 刷新 revision 并提示已生效；400 在对应字段旁显示路径消息；409 显示冲突条、保留草稿、提供「重新读取」；403/404 显示只读或缺失说明并禁用保存。
- 初始状态：`exists:false` 或 `policy:null` 时只显示文件路径与错误，保存禁用，不提供新建。

### i18n

- 新建私有包 `packages/i18n`，不构建、直接导出源码；`defineMessages` 以每键 `{ zh, en }` 的形式声明，少一种语言直接编译报错；`registerMessages` 转置成 `{zh,en}` 调 `ctx.locale.register` 并 `bind`，返回带键类型的 `t`。
- 这一圈只有 crew 新页面使用；`ctx.locale` 仍是唯一运行时，不引入 i18next/FormatJS。

## Acceptance

- Automated:
  - Command: `pnpm check:quality`（全量，包含 `pnpm typecheck`、`pnpm lint`、build、tests、smoke、client、pack、storybook）。迭代期用 `pnpm check:quality --only=format,comments,lint,types,smoke,tests` 收敛，交付前跑全量。
  - Cases:
    - 宿主与策略（`packages/crew/test/config-route.test.ts` 与 `packages/crew/test/preset.test.ts`，smoke 保留既有断言）:
      - `preset` 解析保留并写进候选；`startActivation` 收到 `agentPreset`；非 ACP 候选不带 `agentPreset`。
      - `acp-*` 候选缺 `preset`：跳过并给出 `acp preset missing`；有后续候选则落到下一个，没有则报错点名该字段。
      - `GET /dsh-crew/config`：普通文件 `writable:true` + revision + policy；软链 `writable:false, reason:'symlink'`；无效 YAML `policy` 缺失 + `error`。
      - `PUT` 合法：200；文件为规范 YAML、权限 0600；store 热加载，路由表 `desc` 变化。
      - `PUT` 非法（未知键、空 candidates）：400，文件字节不变。
      - `PUT` 过期 revision：409，文件字节不变，响应带当前 revision。
      - `PUT` 软链：403，软链仍指向原目标。
      - `GET /dsh-crew/catalog` 与 `/catalog/<provider>`：mock 的 provider、模型、efforts 原样返回；未知 provider 404；目录读取抛错 502。
      - 文件缺失：GET `exists:false`，PUT 404。
    - 客户端:
      - `pnpm check:client` materialize 后渲染每个注册 slot，新 section 初始态不抛错。
      - `moveCandidate` 纯函数：第 2 项拖到第 0 项，顺序正确，保存 payload 与界面顺序一致。
      - `api` 模块状态映射：200/400/403/404/409 各走对分支；ACP 映射 `acp-<id>` → `presetId ?? 'acp-<id>'`，status 404 静默跳过。
    - i18n:
      - `defineMessages` 返回原目录；`registerMessages` 注册 zh/en 并保留 `{name}` 插值。
      - 类型测试：en 少键、键名拼错各一处 `@ts-expect-error`，由 `pnpm typecheck` 守住。
  - 实测（2026-12-12）：`pnpm check:quality` 14 步全绿；新增用例 i18n 2、config 包 reload 2、宿主 30（config-route 17 + catalog-route 6 + preset 7）、客户端 41（api 19 + save-error 20 + reorder 2）；截图在 `.tmp/shots/crew-delegation-routes--*.png`（760×720 / 760×1500，light/dark）。
- Default behaviour: 安装后设置页出现「委派路由」，显示播种文件里的路由；provider 只列 live 注册的，模型按需加载；选 ACP provider 自动填 preset；保存即热加载，只影响新建 agent。软链/不可写时页面只读并说明原因；文件无效时显示错误且保存禁用；ACP 插件未装时不出现 `acp-*` 选项，也不报错。
- Manual: `pnpm shot` 出亮/暗两张设置页截图，确认布局、拖拽把手、只读与冲突提示的位置可读。
- 部署后检查（用户 rebuild 后由 agent 执行，不要求用户操作）：`~/.dsh/crew.yaml` 为普通文件、0600，内容等于 flake 源；下一次 `home-manager switch` 不再覆盖它。

## Key path

1. 按层实现并自检：`packages/i18n` → crew 宿主（数据模型、选择跳过、三条路由、reload）→ crew 客户端（页面、拖动、保存状态）→ Nix seed。每层一个 `jj` 层，测过再 `jj new`。
2. Independent review: 自动化验收通过后，另起一个未参与实现的 subagent，钉死被审范围（`jj diff -r <change-id>`）与本契约，禁止全仓探索；有阻塞问题就修并复审，最多 3 轮；评审期间冻结该层，不在原层上改写。3 轮不收敛立即停下报告。
3. Hand off to the loop review: 评审通过后进入 `loop-iterate`，把实测数字与偏差补进本页。
