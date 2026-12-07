# Loop contract: 模型目录瞬时失败的重试与诊断

## Final goal

宿主插件图重建期间，客户端的模型目录读取不再冒泡成用户可见错误；每次失败都在宿主日志留下可查证据，下次能直接定位触发时刻与次数。

## Starting point

- `session/modelCatalog` 在宿主 `sessionController` 的提供者 fiber 非 ACTIVE 时返回 `gateway/service-unavailable`（`dsh-api-gateway` 的 strict `get`，只在 ACTIVE 时返回值），客户端无重试、无等待。
- 本仓唯一发送方是 preset-kit 的 `ModelDirectory.loadCatalog()`（`packages/preset-kit/src/client/model-directory.ts:472`）；more-providers 的入口在 preset-kit 菜单里被 `inlineModelSections: true` 抑制（`packages/more-providers/src/client/recent.tsx:89`）。
- 目录请求是周期性自动发的：`llm/models-updated`（宿主每 10 分钟刷新一次模型列表）以及 adapters / settings / credentials 事件都会 `invalidateCatalog()` 并重载，不是用户操作触发。
- 失败路径已有三处 `ctx.logger('dsh-preset-kit').warn(...)`（`src/client/index.tsx:163`、`src/client/model-directory.ts:431`、`:513`），只落到浏览器 console。
- preset-kit 的 host 半已注入 `webServer`（`src/service.ts:40`）并注册了 `/dsh-preset-kit` 前缀路由（`src/channel.ts`），认证沿用 `connection.requestRejection`。

## Minimum closed loop

- **Endpoint**：模型目录遇到瞬时 code 时自动重试一次；仍失败则不弹 toast、保留旧目录；失败摘要以一行 warn 落到宿主 logger —— systemd 启动时进 journal（`journalctl --user | grep dsh-preset-kit`），终端启动时进那个终端。
- **Boundary（本轮不做）**：
  - auto-continue 对被 `aborted/disposed` 掐断的会话自动续跑（下一个 loop）
  - 宿主侧改造：gateway 有界等待、agent 生命周期迁到 session binding（归 nix / 上游）
  - 诊断查询接口（GET 最近 N 条）、写文件、写会话事件
  - more-providers / handoff / auto-permit 的同类调用；重试逻辑先留在 preset-kit 内，出现第二个消费者再抽共享模块

## Interface and decisions

- 路由：`POST /dsh-preset-kit/diagnostics`，复用现有 prefix 路由与同一套认证；成功回 `204 No Content`；客户端不读响应，上报失败不影响目录读取。
- 请求体（白名单，出现未知字段返回 400 且不记录）：

  ```json
  {
    "event": "catalog-load-failed",
    "code": "gateway/service-unavailable",
    "attempt": 2,
    "generation": 7,
    "failures": 3,
    "at": "2026-12-07T09:12:33.120Z"
  }
  ```

- 宿主日志行：`model catalog load failed code=<code> attempt=<n>/2 generation=<n> failures=<n> at=<iso>`；同时走 `ctx.logger.warn` 与宿主 console 直写 —— 本部署没有 console exporter，cordis logger 默认只进内存缓冲，不直写就看不见。
- 宿主限流：**全局限流**（同一插件实例内）1 条 / 10 秒，超出直接回 204 丢弃，不排队。单用户部署下多来源通常来自同一场重建；按来源分流需要在 body 里增加页面实例字段，本轮不加。
- 重试：总共 2 次（首发 + 1 次重试），间隔 300ms；只重试 `gateway/service-unavailable`、`gateway/context-unavailable`。
- 上报体里的 `attempt` 只允许 1 或 2，其它值按非法请求 400；`at` 必须是严格的 UTC ISO 形式（`.SSS` 毫秒 + `Z`）且日历上存在。
- 最终失败：状态回 idle（不是 `error`）、保留旧 catalog、不弹「目录加载失败」toast、只发一次诊断 + 一次 `console.warn`。非瞬时错误维持现有 toast 行为。
- `failures` 按页面生命周期计，只有目录结果被采纳（当前 generation 且仍是当前请求）时才清零；被 refresh 取代的旧请求即使成功也不清零。
- 一次失败只产生一条客户端 warn：warn 放在唯一的上报点，调用处的 catch 对瞬时错误不再重复 warn，非瞬时错误维持原 warn。
- 不带 `sessionId`；`at` 用客户端观测时间。

## Acceptance

- Automated:
  - Command: `pnpm -C packages/preset-kit test && pnpm -C packages/preset-kit typecheck`
  - Cases:

    | 场景 | 断言 |
    |---|---|
    | 首次 reject `gateway/service-unavailable`、重试 resolve | 共 2 次请求；目录可用；不进入 error、不弹 toast |
    | 两次都 reject `gateway/service-unavailable` | 共 2 次请求；状态非 error；无 toast；上报 1 次、字段与日志行一致 |
    | reject `gateway/cancelled` | 不重试，只有 1 次请求 |
    | 上报体含未知字段 | 路由回 400，宿主不产生日志 |
    | 10 秒内第二次上报 | 回 204，但宿主只记录第一条 |
    | 成功一次后再失败 | `failures` 从 0 重新计数 |

- Manual:
  - 起本地 dsh：`dsh --profile web --patch $PWD/packages/preset-kit/dev.patch.yml --no-open --port <非 9090>`；在页面 devtools 里 POST 诊断路由，确认返回 204、宿主 logger 出现对应行（journal 或启动终端，取决于启动方式）、界面不弹 toast。
  - 红线：不改 more-providers、不改宿主；桌面与 dsh-mobile 代理路径落到同一行 journal。

## Key path

1. `src/client/model-directory.ts`：`loadCatalog()` 加一次性重试与 code 白名单；后台刷新路径最终失败时不把状态置 `error`，保留旧目录。
2. `src/client/model-select.tsx`：周期刷新失败不弹 toast，非瞬时错误维持现有行为。
3. `src/client/index.tsx` 与 `model-directory.ts`：把三处 `warn` 收口成一次「上报 + console」。
4. `src/channel.ts`、`src/service.ts`：新增诊断路由，严格校验 + 宿主限流 + `ctx.logger.warn`。
5. 独立评审：实现与自动化验收通过后，起一个未参与实现的 sub-agent 按本契约核对代码与测试，最多 3 轮。
6. 手动验收交给用户确认后，进入 `loop-iterate`。