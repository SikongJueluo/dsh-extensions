# 百炼 Token Plan 接入（more-providers + plan-usage）

日期：2026-12-11。结论先说：**provider 侧零代码，plan-usage 侧要新写一个源，且它的凭证不是 API key，而是 `bl` CLI 的控制台登录态。** 本文记录调研结论、实现设计与未验证项。按仓库宿主边界，flake 改动与 `bl auth login` 由用户执行。

## 1. 结论

1. **pi-ai 原生支持**。`@earendil-works/pi-ai` 1.5.x 内置三个 catalog：`qwen-token-plan`（国际）、`qwen-token-plan-cn`（国内）、`qwen-token-plan-individual`（国际个人版子集），都是 OpenAI Chat Completions 协议，baseUrl 分别是 `https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1` 和 `https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1`。
2. **more-providers 不用改代码**。用 `kind: builtin`，`catalog` 省略即等于路由 id。本地用 `buildRoutes` 实测：`qwen-token-plan-cn` 路由建出 21 个模型，baseUrl 与 provider id 都正确重写。
3. **用量没有 API-key 端点**。`token-plan.*.maas.aliyuncs.com` 下只有 chat/models；本次实测 `/compatible-mode/v1/usage`、`/v1/token_plan/remains` 等路径要么 404，要么被网关在路由前统一 401，**拿 `sk-sp-` key 换不出百分比**。个人版唯一可编程的数据源是控制台网关 `https://bailian-cs.console.aliyun.com/cli/api.json`，凭证是 `bl` CLI 的**控制台 token**：`config.json` 只有 `aliyun_oauth.session_ref`，token 缓存在 `oauth/<ref>.json` 的 `session.consoleTokens` 里（OAuth access token 直调会被拒，见 §4.1）。
4. 联调后修正：第一版把 `config.json` 里并不存在的 `access_token` 当凭证，导致卡片连监控列表都进不去。2026-12-11 用本机真实登录态（bl 2.21.0）定位并改为读 console token。

## 2. 事实核对

| 结论 | 证据 |
|---|---|
| pi-ai 1.5.0 / 1.5.2 都带三个 qwen token plan catalog | `node_modules/@earendil-works/pi-ai/dist/providers/qwen-token-plan*.js`；宿主 1.5.2 的 CN catalog 同为 21 个模型 |
| `kind: builtin` 可直接用这套 catalog | 用 `resolveConfig` + `buildRoutes` 跑通，`piProvider.getModels()` 返回 21 条，`baseUrl` 为 CN token-plan 端点 |
| stock `dsh-llm-pi-ai` 也认这三个 provider id | 其模块文档写明「route 命中已安装的 pi-ai provider 即继承端点、协议与模型目录」；本 bundle 把它 `disabled: true`，所以实际走 more-providers 自己的 registry |
| Token Plan 是订阅月 Credits，不是 token 包，也没有固定 5h 窗口 | 阿里云文档：额度按订阅月重置（订阅日起算，不结转），Credits 折算系数不公开 |
| 个人版配额只能查控制台网关 | 未登录探测 `POST /cli/api.json?action=BroadScopeAspnGateway&product=sfm_bailian&api=zeldaHttp.apikeyMgr.%2Ftokenplan%2Fpersonal%2Fapi%2Fv2%2Fusage` 返回 `BailianGateway.Login.NotLogined`；`ai-usagebar`（MIT）用同一网关 + CLI 登录态 |
| 网关只认 console token，不认 OAuth access token | 2026-12-11 本机实测：同一 URL/表单，`Bearer <aliyun_oauth.access_token>` → `BailianGateway.Login.NotLogined`；`Bearer <consoleTokens[...].token>` → 200 + 真实 `per1Month*` |
| token 缓存位置与键 | `bl` 2.21.0 源码（`bailian-cli-core` 的 `getConsoleCredential` / `Ni` / `exchangeConsoleToken`）：`oauth/<session_ref>.json` 的 `session.consoleTokens[JSON.stringify([region, site, switchAgent, gateway])]`，`gateway` 取 `aliyun_oauth.console_gateway` |
| 团队版另有官方 OpenAPI | `GetSubscriptionStats`（`modelstudio.cn-beijing.aliyuncs.com/tokenplan/subscription/stats`），AccessKey 签名，只覆盖团队版；个人版不适用 |

## 3. more-providers 侧（flake 改动，用户执行）

`~/.dsh/more-providers.yaml` 由 home-manager 软链，实际写在 flake 里。加一条路由：

```yaml
providers:
  qwen-token-plan-cn:
    kind: builtin
    displayName: 百炼 Token 套餐（CN）
    secretName: qwen-token-plan-cn-api-key
    # 可选：套餐里混着 deepseek / glm / kimi / minimax，只留 qwen 时用 filter
    # filter:
    #   include:
    #     - { match: '^qwen3\.' }
```

要点：

- key 是 `sk-sp-` 开头的 Token Plan 专属 Key，和按量付费的 `sk-` 不通用。放到 `/run/user/<uid>/agenix/qwen-token-plan-cn-api-key`。
- 国际化账号把路由与 catalog 换成 `qwen-token-plan`（或 `qwen-token-plan-individual`，只暴露个人版文档里的 9 个模型），key 用 `QWEN_TOKEN_PLAN_API_KEY` 对应的那条。
- 一个 provider 一条路由，模型列表里会出现 21 个模型（CN 与国际目录相同）。
- 目录里 `cost` 全是 0：套餐订阅制，DSH 的成本显示为 $0 属预期。

## 4. plan-usage 侧

### 4.1 凭证与前置

- 读 `$BAILIAN_CONFIG_DIR/config.json`，否则 `~/.bailian/config.json`：取 `aliyun_oauth.session_ref`、`console_region` / `console_site`、`console_gateway`。
- 再读同目录 `oauth/<session_ref>.json`，从 `session.consoleTokens` 里取当前 target 的 `{ token, expiresAt? }`：先按 `JSON.stringify([region, site, switch_agent ?? null, console_gateway ?? null])` 精确匹配，再退化为「同 region+site 的已登录 cell」，`expiresAt` 已过期的条目不算。
- 该文件由 `bl auth login --console` 生成，**只读，不写、不刷新**。但登录本身不铸 console token：`bl usage token-plan`（或任何控制台命令）第一次调用时才由 CLI 用 STS 调 `GenerateCLIAccessToken` 换出并写回；因此用户跑一次 `bl usage token-plan` 是必要的。token 缺失/过期时卡片显示可操作文案，而不是静默消失。
- 宿主侧前置（flake）：`bailian-cli` 包进环境 → `bl auth login --console`（国际站加 `--console-site international`）→ `bl usage token-plan` 一次。

### 4.2 请求

```
POST https://{host}/cli/api.json?action={action}&product=sfm_bailian&api=zeldaHttp.apikeyMgr.%2Ftokenplan%2Fpersonal%2Fapi%2Fv2%2Fusage
Authorization: Bearer <consoleTokens entry token>
Content-Type: application/x-www-form-urlencoded

region=<console_region>&params=<encodeURIComponent(JSON)>
```

`params` 固定为：

```json
{"Api":"zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage","V":"1.0",
 "Data":{"cornerstoneParam":{"protocol":"V2","console":"ONE_CONSOLE","productCode":"p_efm",
 "switchUserType":3,"consoleSite":"BAILIAN_ALIYUN"}}}
```

`api` 参数里五个 `/` 必须全部写成 `%2F`。host 与 action 由登录文件的两个字段决定：

| console_region | console_site | host | action |
|---|---|---|---|
| cn-beijing | domestic | `bailian-cs.console.aliyun.com` | `BroadScopeAspnGateway` |
| cn-beijing | international | `bailian-cs.console.alibabacloud.com` | `BroadScopeAspnGateway` |
| ap-southeast-1 | domestic | `modelstudio-cs.console.aliyun.com` | `IntlBroadScopeAspnGateway` |
| ap-southeast-1 | international | `bailian-singapore-cs.alibabacloud.com` | `IntlBroadScopeAspnGateway` |

未知取值回落到 `cn-beijing` + `domestic`。

### 4.3 响应

真实响应是双层信封，字段在 `data.DataV2.data.data`：

```json
{"code":"200","data":{"DataV2":{"data":{"code":"SUCCESS","success":true,
  "data":{"per5HourPercentage":0.4217,"per5HourResetTime":1789200000000,
          "per1WeekPercentage":0.7356,"per1WeekResetTime":1789600000000,
          "per1MonthPercentage":0.44,"per1MonthResetTime":1794067200000}}}},
 "successResponse":true}
```

- `per*Percentage` 是 **0–1 小数**，乘 100 取整；字段缺失表示该窗口不存在，**不能当 0%**。
- `per*ResetTime` 是 epoch 毫秒，过去时间丢弃。
- 个人版常见只有 `per1Month*`；国际 Individual 可能带 5h/周窗。源按「有几个窗显示几个窗」处理。
- 失败形态：`success:false` + `errorCode`；`NotLogined` / `NotLogin` / `TokenError` 一律当作登录失效。

### 4.4 映射到 plan-usage 契约

新增 `src/sources/bailian.ts`，实现 `QuotaSource`：

- `id`: `bailian-token-plan`；`routes`: `qwen-token-plan`、`qwen-token-plan-cn`、`qwen-token-plan-individual`。
- `ready(route)`：路由在列表内且 `config.json` + `oauth/<ref>.json` 可读（登录存在）；token 缺失/过期仍算「可监控」，交给 `get` 返回 `undefined` 并打日志，让设置页显示可操作错误而不是静默无卡。
- `get(route)`：解析 5h / 周 / 月三个窗口 → `QuotaSnapshot.fiveHour` / `weekly` / `monthly`；`windowMinutes` 只对 5h（300）与周（10080）填写，月度由订阅日起算（28–31 天），不填。
- **重试**：网关偶发 200 + `Success` 但不带窗口字段，按上游实现的做法立即重试，最多 3 次、间隔 400ms；仍空则返回 `undefined`，不出 0% 假数据。
- 强制 `fetch` 走注入的 `fetchImpl`，便于 smoke 用假响应验证；不 spawn 子进程、不读浏览器 Cookie。
- 配置项：`bailian.configPath`（可选）覆盖登录文件路径；默认按 `BAILIAN_CONFIG_DIR` → `~/.bailian/config.json`。

`service.ts` 装配一个实例，`channel.ts` 给该源加一条错误文案（token 被网关拒绝时提示 `bl usage token-plan` 刷新，而不是笼统的 fetch failed）。

### 4.5 不做的事

- 不估算 Credits：折算系数未公开，按 token 数估算必然偏。
- 不接团队版 `GetSubscriptionStats`：需要 AccessKey + 签名，且用户是个人版。
- 不读浏览器 Cookie：会话更易过期，且要额外搬运 `sec_token`。
- 不显示套餐档位：要额外调 `subscription` 接口才有 commodityCode，第一版先不做。

## 5. 验证计划

1. `pnpm -C packages/plan-usage build`，`pnpm -C packages/plan-usage smoke`：新增的解析向量（双层信封、只有月窗、缺字段、`NotLogined`、非法比例）与假 gateway 端到端断言。
2. more-providers 侧加一条 catalog 断言（`qwen-token-plan-cn` 建出 21 个模型），防止 pi-ai 目录改名后静默失效。
3. 装 `bl` 登录后，在设置页看「Coding 套餐用量」是否出现 `qwen-token-plan-cn` 卡片、百分比与重置时间是否与 `bl usage token-plan --output json` 一致。
4. 2026-12-11 已用本机真实登录态验证：用构建产物直接 `readConsoleSession` + `BailianTokenPlanSource.get('qwen-token-plan-cn')` 得到 `monthly.percent = 2`、`resetAt = 1799596800000`，与 `bl usage token-plan --output json`（`per1MonthPercentage: 0.016216685`）一致。仍需重启 dsh 后确认设置页卡片。

## 6. 风险与限制

- 控制台网关是内部接口，字段或 host 可能变；解析器对缺失字段返回 `undefined`，不会误显示。
- 登录态过期没有自动刷新，卡片会退化成错误提示。
- 月度窗口的重置时间来自订阅日，跨月时长度不固定，进度条的「重置倒计时」只按上报值走。
- 一个账号同时有多个 Token Plan（个人版 + 团队版）时，网关只回当前登录选中的那一个。

## 7. 实现状态（2026-12-11）

已落地：

- [plan-usage/bailian.ts](../../packages/plan-usage/src/sources/bailian.ts)：`BailianTokenPlanSource`，含网关矩阵、登录文件解析、双层信封解码、0–1 比例换算、空窗口重试；`parseBailianUsage` 等纯函数单独导出。
- [service.ts](../../packages/plan-usage/src/service.ts) 装配该源；[channel.ts](../../packages/plan-usage/src/channel.ts) 为登录过期补一句可操作文案；[index.ts](../../packages/plan-usage/src/index.ts) 暴露 `bailian.configPath` / `bailian.routes` 行配置，版本升到 0.3.0。
- [smoke.mjs](../../packages/plan-usage/smoke.mjs)：21 条百炼断言（信封各层、只有月窗、缺字段、非法比例、`NotLogined`、网关矩阵、URL/表单编码、假 gateway 端到端、空窗口重试、缺登录文件、会话过期）。
- [more-providers 测试](../../packages/more-providers/test/apply.test.ts)：断言 `qwen-token-plan-cn` catalog 能建出路由与 CN 端点；README 与 example.yaml 补订阅套餐目录说明。

门禁：`pnpm check:quality` 全绿（format / comments / lint / types / build / patch-config / tests / smoke / client / pack / storybook）。

后续修正（同一功能，第二层 commit）：凭证改读 `oauth/<ref>.json` 的 console token；`ready()` 只看登录文件是否存在，token 缺失时由 `get` 报错；`channel.ts` 文案改为 `bl usage token-plan`；smoke 增 6 条（console token 位置、网关拼写差异、pre 网关覆盖、过期 token、平铺 `access_token` 不算会话、无 token 不 fetch）。

还需要用户执行：

1. flake 里装 `bailian-cli`，执行 `bl auth login --console`，再跑一次 `bl usage token-plan` 让 CLI 铸出 console token。
2. 在 `more-providers.yaml` 加 §3 的路由、把 `sk-sp-` key 放进 agenix。
3. `pnpm -C packages/plan-usage build && pnpm -C packages/more-providers build`，再重启 dsh-web（或按安装循环重新 `dsh plugin add`）。
4. **重启 dsh-web**（宿主插件在启动时装载，`lib/index.js` 已重建），设置页「Coding 套餐用量」应出现 `qwen-token-plan-cn` 卡片，数值与 `bl usage token-plan --output json` 一致；不一致把网关响应贴回来，按日志核对字段。
