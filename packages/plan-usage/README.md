# dsh-plan-usage

**Coding 套餐配额查询**：把 GLM / OpenAI（Codex）/ MiniMax / OpenCode Go / Command Code / Kimi Coding Plan / 百炼 Token Plan 七家的限额窗口发布成 `planUsage` 宿主服务，并在设置页增加「Coding 套餐用量」分区（进度条 + 重置倒计时）。独立可用——不装 dsh-auto-continue 也能随时手动看剩多少限额。

**只显示实际注册且能解析到 key 的路由**：服务与 `ctx.llm.listProviders()` 求交（随 `llm/adapters-updated` 刷新），设置页再过滤掉配额源解析不到 key 的路线——没有 key 就不出空卡；不想看某家时删掉它的 key 即可，不必同时删 provider。GLM 的别名家族（zai-coding-cn / glm / zai / …）收敛为你实际配置的那一条，一家订阅一张卡。

## 数据源（七源聚合）

| 源 | 路由 | 端点 | 认证 | 实测依据 |
|---|---|---|---|---|
| GLM | `zai-coding-cn`, `zai`, `zai-coding`, `glm`, `glm-cn`, `zhipu-bigmodel-coding` | `{host}/api/monitor/usage/quota/limit` | API key（env） | OpenTokenUsage / opencodex（MIT） |
| OpenAI Codex | `chatgpt` | `https://chatgpt.com/backend-api/wham/usage` | **ChatGPT OAuth**（经 `oauthProviders` 服务，自动刷新轮换） | headroom（MIT） |
| MiniMax | `minimax`, `minimax-cn` | `{host}/v1/token_plan/remains` | API key（`MINIMAX_API_KEY` / `MINIMAX_CN_API_KEY`） | ai-usagebar（MIT） |
| OpenCode Go | `opencode-go` | `https://opencode.ai/zen/go/v1/usage` | API key（`OPENCODE_API_KEY`；403 = 无 Go 订阅） | 官方未公开端点，实测 2026-10-13 |
| Command Code | `command-code` | `https://api.commandcode.ai/alpha/billing/credits`（+ `whoami` / `subscriptions`） | API key（`CMD_API_KEY` / `COMMAND_CODE_API_KEY`） | CLI 1.53.0 alpha 路由；hermes / opencodex / CodexBar 交叉验证 |
| Kimi Coding Plan | `kimi-coding` | `https://api.kimi.com/coding/v1/usages` | API key（`providerKeys` 优先，回退 `KIMI_API_KEY`；401/403 = 不是订阅 key） | 真实订阅 key 实测 2026-12-12 |
| 百炼 Token Plan | `qwen-token-plan`, `qwen-token-plan-cn`, `qwen-token-plan-individual` | 控制台网关 `/cli/api.json?api=zeldaHttp.apikeyMgr.%2Ftokenplan%2Fpersonal%2Fapi%2Fv2%2Fusage`（按登录文件的 region × site 选 host） | **`bl` CLI 控制台登录态**：`config.json` 的 `aliyun_oauth.session_ref` 指向 `oauth/<ref>.json`，取其中缓存的 console token | 阿里云官方 CLI `bl usage token-plan`（2.21.0 源码与实测）；OAuth access token 直调返回 `BailianGateway.Login.NotLogined` |

各家 wire 语义在源内归一为 `fiveHour`（滚动短窗）+ `weekly`（+ `monthly` 月度窗 / GLM 的 `monthlyMcp`），统一为「已消耗 %」与 **epoch 毫秒** 重置时间：

- GLM：`limits[]` 数组（`TOKENS_LIMIT`/`CREDIT_LIMIT`，`unit/number` 定窗口），兼容 legacy 平铺字段；`TIME_LIMIT` 为月度 MCP。
- OpenAI：`rate_limit.primary_window` / `secondary_window`（`used_percent`、`reset_at` **秒**→毫秒、`limit_window_seconds`→windowMinutes）；`plan_type`→level。
- MiniMax：永远 HTTP 200（错误在 `base_resp.status_code`）；百分比是**剩余**（反转）；时间戳毫秒；`general` 桶即文本/coding；**2049 自动翻区**（key 属于另一区域时切换 minimax.io ↔ minimaxi.com 并记住）。
- OpenCode Go：`usage.rolling/weekly/monthly` 三窗，仅 `status` / `percent` / `resetsAt`（ISO-8601→毫秒），无金额；`percent` 为**已消耗**整数；`rate-limited` 一律按 100% 计；端点未公开且变更过一次，防御性解码。
- Kimi Coding：`usages.limit_5h` / `limit_7d` 的 `used_ratio` 是 **0–1 已用比例**（×100 取整），`reset_time` 是 ISO-8601→毫秒；5h / 周窗显式带 `windowMinutes`。ratio map 缺失时才回退同一响应里的旧计数形状 `usage`（周窗）+ `limits[]`（5h），避免两套表示混读。
- Command Code：`windowLimits.fiveHour/weekly`（`used/cap`、`resetAt` 毫秒或 ISO、`exceeded`）；月度窗用 `monthlyCreditsGranted - monthlyCredits` 算已用，`remaining` 以 USD 显示；grant 缺失时仍显示余额但不出百分比；`limited:false` 表示按量付费、不出滚动窗。
- 百炼：`per5HourPercentage` / `per1WeekPercentage` / `per1MonthPercentage` 是 **0–1 小数**（×100 取整），`per*ResetTime` 是 epoch 毫秒；字段缺失表示该窗口不存在（常见只有月窗），不能当 0%。网关偶发 200 但不带窗口，源会立即重试最多 3 次。

共享同一端点+key 的路由合并为一次上游调用；服务层再按路由做 TTL 缓存 + 并发去重（等待中的恢复 agent 与设置页共用）。

**key 解析**：装了 [dsh-more-providers](../more-providers/) 时，GLM / OpenCode / Kimi / MiniMax / CommandCode source 优先调用 `ctx.get('providerKeys')?.key(route)`，再回退各 source 的 env / `providers` 配置；未装该插件时行为与旧版完全一致。`chatgpt` 走同一 bundle 的 `oauthProviders` 服务。

**百炼的凭证不是 API key**：Token Plan 没有任何「用 `sk-sp-` key 查余量」的端点，源改读官方 `bl` CLI 的登录态（可用 `BAILIAN_CONFIG_DIR` 或行配置 `bailian.configPath` 指到别处）。`bl auth login --console` 只在 `~/.bailian/config.json` 写 `aliyun_oauth.session_ref`；真正的凭证是 `oauth/<ref>.json` 里 `session.consoleTokens` 的 console token（键为 `[region, site, switchAgent, gateway]` 的 JSON 数组），**OAuth access token 本身会被网关拒绝**（`BailianGateway.Login.NotLogined`）。所以还需跑一次 `bl usage token-plan` 让 CLI 铸出并缓存这个 token；token 缺失或过期时卡片显示「run `bl usage token-plan`」而不是静默消失。没登录就不出卡片，模型调用本身不受影响。

## 服务契约

```ts
ctx.get('planUsage')  // PlanUsageService | undefined（未挂载即 undefined）

interface PlanUsageService {
  get(provider: string, opts?: { maxAgeMs?: number; force?: boolean }): Promise<QuotaSnapshot | undefined>
  providers(): string[]        // 已知源路由 ∩ 本进程实际注册的 LLM 路由
  monitored(provider: string): boolean
  sourceId(provider: string): string | undefined
}
```

`get` 永不抛错：无源、无凭证、上游失败都返回 `undefined`。`QuotaSnapshot` 含 `fiveHour` / `weekly` / `monthly`（月度窗，OpenCode 与 Command Code）/ `monthlyMcp`（各带 `percent` / `used` / `total` / `remaining` / `unit` / `resetAt` / `windowMinutes`）与 `level`。

**OpenAI 依赖说明**：`chatgpt` 路由的 token 经 `oauthProviders` 服务获取（[dsh-more-providers](../more-providers/) 提供，原 dsh-oauth-providers 已并入本包），未装该插件或未登录时此源优雅降级为 `undefined`。

**Command Code 依赖说明**：卡片只在 `command-code` 路由实际注册时出现，通常由 [dsh-more-providers](../more-providers/) 注册；source 优先用该插件的 `providerKeys` 服务，回退 `CMD_API_KEY` / `COMMAND_CODE_API_KEY` 环境变量。

## 配置（cordis 行）

```yaml
- id: plan-usage
  name: dsh-plan-usage
  config:
    quotaCacheMs: 60000      # 配额 API 缓存 TTL
    providers:               # 可选：覆盖/新增 GLM 系 monitor
      zai-coding-cn:
        monitorBaseUrl: https://open.bigmodel.cn
        apiKeyEnv: ZAI_CODING_CN_API_KEY
    commandCode:             # 可选：对齐 dsh-more-providers 的 env / staging origin
      apiKeyEnv: CMD_API_KEY
      baseURL: https://api.commandcode.ai
    bailian:                 # 可选：百炼控制台登录文件与路由名覆盖
      configPath: ''         # 默认 $BAILIAN_CONFIG_DIR/config.json → ~/.bailian/config.json
      routes: []             # 默认 qwen-token-plan / -cn / -individual
```

`commandCode.apiKeyEnv` 用于 provider 侧改了 `apiKeyEnv` 的场景；装了 dsh-more-providers 时，
它的 `providerKeys` 服务会先于本项和默认 env 被尝试。

## 设置页

浏览器半（`src/client/index.tsx`，构建为 `lib/client.js`）在设置页增加「Coding 套餐用量」分区：每个可监控路由一张卡——滚动窗（API 上报窗口大小时按实际显示，如 "5h 窗口"）、周窗、月度窗（OpenCode Go / Command Code；GLM 的月度 MCP 预算另有一条）的消耗进度条、重置倒计时（秒级跳动）、手动刷新，可见时每分钟自动刷新。Command Code 的月度窗额外显示 `$x.xx left` 形式的剩余额度。经本包自有通道 `POST /dsh-plan-usage/quota` 读取（与连接 RPC 同信封、同鉴权）。

## 开发

```fish
pnpm -C packages/plan-usage build
dsh --profile web --patch ./packages/plan-usage/dev.patch.yml --no-open --port 3180
```

验证：`pnpm -C packages/plan-usage smoke`（五源实测向量 + 区域翻转 + 真实 Cordis 上下文的服务注册与路由过滤）。

## 已知限制

- 六个配额 API 均为未公开端点；上游字段变更时解析器返回 `undefined`（消费方自行兜底），不会误展示。
- Command Code 的 `/alpha/*` 路由是 CLI 内部接口，且 `$1` Go plan 不允许外部工具；Go key 会优雅降级为无卡片数据。
- 无 key 的路由不再显示空卡；`PlanUsageService.providers()` 仍按契约返回 live 路由全集，过滤发生在本包设置页的 channel。
- OpenAI 源依赖 dsh-more-providers 的 `oauthProviders` 服务（软依赖；未装或未登录时该卡不出现）。
- 仅 GLM 系支持 `providers` 配置覆盖；OpenAI/MiniMax/OpenCode/Kimi/Command Code 端点固定。
- 百炼的网关是控制台内部接口，登录态过期不会自动刷新：重新跑 `bl auth login --console` 后刷新即可。团队版另有官方 `GetSubscriptionStats`（AccessKey 签名），本包暂不接。
