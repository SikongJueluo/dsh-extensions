import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context, Service } from '@deepseek-ai/cordis'
import {
  BailianTokenPlanSource,
  CommandCodeSource,
  Config,
  KimiCodingSource,
  MiniMaxSource,
  OpenAiUsageSource,
  OpenCodeGoSource,
  PlanUsageService,
  QuotaMonitor,
  apply,
  consumedFromRemaining,
  inject,
  monitoredProviders,
  name,
  parseCodexUsage,
  gatewayFor,
  hasWindows,
  parseBailianUsage,
  parseCommandCodeCredits,
  parseKimiUsage,
  parseMiniMaxRemains,
  parseOpenCodeGoUsage,
  parseQuotaBody,
  readConsoleSession,
  resolveMonitor,
  usageRequestBody,
  usageUrl,
} from './lib/index.js'

let failures = 0
function check(label, condition) {
  if (condition) {
    console.log('ok -', label)
  } else {
    failures += 1
    console.error('FAIL -', label)
  }
}

const config = Config({})
console.log('plugin:', name, '| inject:', inject)
check('quotaCacheMs default 60s', config.quotaCacheMs === 60_000)
check('providers default empty', Object.keys(config.providers).length === 0)
check('command-code monitor defaults empty', Object.keys(config.commandCode).length === 0)

check(
  'zai-coding-cn builtin monitor',
  resolveMonitor('zai-coding-cn')?.monitorBaseUrl === 'https://open.bigmodel.cn',
)
check('zai builtin monitor', resolveMonitor('zai')?.monitorBaseUrl === 'https://api.z.ai')
check('unknown provider has no monitor', resolveMonitor('unknown') === undefined)
check(
  'user override wins',
  resolveMonitor('zai-coding-cn', { 'zai-coding-cn': { monitorBaseUrl: 'https://proxy.example' } })
    ?.monitorBaseUrl === 'https://proxy.example',
)
check(
  'monitoredProviders merges builtins and config',
  monitoredProviders({ extra: { monitorBaseUrl: 'https://x' } }).includes('extra'),
)

const v2Limits = parseQuotaBody({
  success: true,
  data: {
    limits: [
      {
        type: 'TIME_LIMIT',
        unit: 5,
        number: 1,
        usage: 4000,
        currentValue: 0,
        remaining: 4000,
        percentage: 0,
        nextResetTime: 1788073095998,
        usageDetails: [],
      },
      { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 100, nextResetTime: 1787056863927 },
      { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 20, nextResetTime: 1787641095989 },
    ],
    level: 'max',
  },
})
check(
  'glm v2: 5h 100% + reset + windowMinutes',
  v2Limits?.fiveHour?.percent === 100 &&
    v2Limits?.fiveHour?.resetAt === 1787056863927 &&
    v2Limits?.fiveHour?.windowMinutes === 300,
)
check('glm v2: weekly 20%', v2Limits?.weekly?.percent === 20)
check('glm v2: monthly MCP present', v2Limits?.monthlyMcp?.percent === 0)
check('glm v2: level', v2Limits?.level === 'max')

const creditLimits = parseQuotaBody({
  success: true,
  data: {
    limits: [
      {
        type: 'CREDIT_LIMIT',
        unit: 3,
        number: 5,
        percentage: 20,
        currentValue: 200,
        usage: 1000,
        nextResetTime: 1789000000000,
      },
      {
        type: 'TOKENS_LIMIT',
        unit: 6,
        number: 1,
        currentValue: 156,
        usage: 300,
        nextResetTime: 1789600000000,
      },
    ],
  },
})
check('glm CREDIT_LIMIT alias parsed as 5h', creditLimits?.fiveHour?.percent === 20)
check('glm weekly percentage derived from used/total', creditLimits?.weekly?.percent === 52)
check(
  'glm empty limits array does not fall back',
  parseQuotaBody({ success: true, data: { limits: [], fiveHourPercent: 40 } }) === null,
)
check(
  'glm legacy flat fields parsed',
  parseQuotaBody({ success: true, data: { fiveHourPercent: 40.5, weeklyPercent: 52 } })?.source ===
    'glm:legacy',
)
check(
  'glm success:false rejected',
  parseQuotaBody({ success: false, data: { limits: [] } }) === null,
)

const codexBody = {
  plan_type: 'plus',
  rate_limit: {
    primary_window: { used_percent: 42.5, limit_window_seconds: 18000, reset_at: 1787056863 },
    secondary_window: { used_percent: 10, limit_window_seconds: 604800, reset_at: 1787641095 },
  },
  credits: { has_credits: false, unlimited: false, balance: '$0.00' },
  rate_limit_reached_type: null,
  promo: null,
}
const codex = parseCodexUsage(codexBody)
check('codex: primary window mapped to fiveHour', codex?.fiveHour?.percent === 42.5)
check('codex: reset_at seconds converted to ms', codex?.fiveHour?.resetAt === 1787056863000)
check('codex: window minutes derived', codex?.fiveHour?.windowMinutes === 300)
check(
  'codex: secondary window mapped to weekly',
  codex?.weekly?.percent === 10 &&
    codex?.weekly?.resetAt === 1787641095000 &&
    codex?.weekly?.windowMinutes === 10080,
)
check('codex: plan_type as level', codex?.level === 'plus')

const codexNoSecondary = parseCodexUsage({
  rate_limit: { primary_window: { used_percent: 5, reset_at: 1787056863 } },
})
check(
  'codex: missing secondary tolerated',
  codexNoSecondary?.fiveHour?.percent === 5 && codexNoSecondary?.weekly === undefined,
)
check('codex: no rate_limit rejected', parseCodexUsage({ plan_type: 'plus' }) === undefined)

const openaiFetches = []
const openai = new OpenAiUsageSource({
  getToken: async () => undefined,
  fetchImpl: async (url, init) => {
    openaiFetches.push({
      url,
      auth: init?.headers?.authorization,
      account: init?.headers?.['chatgpt-account-id'],
    })
    return new Response(JSON.stringify(codexBody), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  },
  logger: { warn() {} },
})
check(
  'openai: missing token resolves undefined without fetching',
  (await openai.get('chatgpt')) === undefined && openaiFetches.length === 0,
)
const signedIn = new OpenAiUsageSource({
  getToken: async () => ({ access: 'tok-1', accountId: 'acc-9' }),
  fetchImpl: openai.fetchImpl,
  logger: { warn() {} },
})
const codexSnapshot = await signedIn.get('chatgpt')
check(
  'openai: authenticated fetch parses',
  codexSnapshot?.provider === 'chatgpt' &&
    codexSnapshot?.fiveHour?.percent === 42.5 &&
    codexSnapshot?.source === 'openai:usage',
)
check(
  'openai: codex headers sent',
  openaiFetches[0]?.auth === 'Bearer tok-1' &&
    openaiFetches[0]?.account === 'acc-9' &&
    String(openaiFetches[0]?.url).endsWith('/backend-api/wham/usage'),
)

const minimaxLive = {
  model_remains: [
    {
      start_time: 1785164400000,
      end_time: 1785182400000,
      model_name: 'general',
      weekly_start_time: 1785110400000,
      weekly_end_time: 1785715200000,
      current_interval_remaining_percent: 99,
      current_weekly_remaining_percent: 99,
    },
    {
      start_time: 1785110400000,
      end_time: 1785196800000,
      model_name: 'video',
      weekly_start_time: 1785110400000,
      weekly_end_time: 1785715200000,
      current_interval_remaining_percent: 100,
      current_weekly_remaining_percent: 100,
    },
  ],
  base_resp: { status_code: 0, status_msg: 'success' },
}
const minimax = parseMiniMaxRemains(minimaxLive)
check(
  'minimax: remaining inverted to consumed',
  minimax.fiveHour?.percent === 1 && minimax.weekly?.percent === 1,
)
check('minimax: interval reset from end_time ms', minimax.fiveHour?.resetAt === 1785182400000)
check('minimax: interval window derived per bucket (5h)', minimax.fiveHour?.windowMinutes === 300)
check('minimax: weekly window 7d', minimax.weekly?.windowMinutes === 10080)
check(
  'minimax: consumed clamps out-of-range',
  consumedFromRemaining(150) === 0 && consumedFromRemaining(-5) === 100,
)
check(
  'minimax: in-band auth failure rejected',
  'error' in
    parseMiniMaxRemains({ base_resp: { status_code: 2049, status_msg: 'invalid api key' } }),
)
check(
  'minimax: video-only bucket is an error',
  'error' in
    parseMiniMaxRemains({
      model_remains: [
        {
          model_name: 'video',
          start_time: 1,
          end_time: 2,
          current_interval_remaining_percent: 100,
          weekly_start_time: 1,
          weekly_end_time: 2,
          current_weekly_remaining_percent: 100,
        },
      ],
      base_resp: { status_code: 0 },
    }),
)
check(
  'minimax: degenerate bounds drop reset but keep percent',
  (() => {
    const parsed = parseMiniMaxRemains({
      model_remains: [
        {
          model_name: 'general',
          start_time: 0,
          end_time: 0,
          current_interval_remaining_percent: 40,
          weekly_start_time: 0,
          weekly_end_time: 0,
          current_weekly_remaining_percent: 55,
        },
      ],
      base_resp: { status_code: 0 },
    })
    return (
      !('error' in parsed) &&
      parsed.fiveHour?.percent === 60 &&
      parsed.fiveHour?.resetAt === undefined &&
      parsed.weekly?.percent === 45
    )
  })(),
)

const minimaxCalls = []
const minimaxEnv = { MINIMAX_API_KEY: 'mm-key' }
const minimaxSource = new MiniMaxSource({
  env: minimaxEnv,
  fetchImpl: async (url, init) => {
    minimaxCalls.push({ url, auth: init?.headers?.authorization })
    return new Response(JSON.stringify(minimaxLive), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  },
  logger: { warn() {} },
})
check(
  'minimax: unkeyed route not ready',
  minimaxSource.ready('minimax-cn') === false && minimaxSource.ready('minimax') === true,
)
const minimaxSnapshot = await minimaxSource.get('minimax')
check(
  'minimax: keyed route fetches global host',
  minimaxSnapshot?.provider === 'minimax' &&
    minimaxCalls[0]?.auth === 'Bearer mm-key' &&
    String(minimaxCalls[0]?.url).startsWith('https://api.minimax.io/'),
)
check(
  'minimax: unkeyed route resolves undefined',
  (await minimaxSource.get('minimax-cn')) === undefined && minimaxCalls.length === 1,
)

const regionCalls = []
const regionSource = new MiniMaxSource({
  env: { MINIMAX_API_KEY: 'cn-key' },
  fetchImpl: async (url, _init) => {
    regionCalls.push(String(url))
    if (url.startsWith('https://api.minimax.io/')) {
      return new Response(
        JSON.stringify({ base_resp: { status_code: 2049, status_msg: 'invalid api key' } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }
    return new Response(JSON.stringify(minimaxLive), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  },
  logger: { warn() {} },
})
const flipped = await regionSource.get('minimax')
check(
  'minimax: wrong-region key flips to the other host',
  flipped?.fiveHour?.percent === 1 &&
    regionCalls.length === 2 &&
    regionCalls[0].includes('minimax.io') &&
    regionCalls[1].includes('minimaxi.com'),
)
const flippedAgain = await regionSource.get('minimax')
check(
  'minimax: region choice is remembered',
  flippedAgain !== undefined && regionCalls.length === 3 && regionCalls[2].includes('minimaxi.com'),
)

const opencodeLive = {
  usage: {
    rolling: { status: 'ok', percent: 0, resetsAt: '2026-10-13T11:32:35.000Z' },
    weekly: { status: 'ok', percent: 0, resetsAt: '2026-10-19T00:00:00.000Z' },
    monthly: { status: 'ok', percent: 0, resetsAt: '2026-11-13T06:06:43.000Z' },
  },
}
const opencode = parseOpenCodeGoUsage(opencodeLive)
check(
  'opencode: rolling→fiveHour with epoch-ms reset',
  opencode.fiveHour?.percent === 0 &&
    opencode.fiveHour?.resetAt === Date.parse('2026-10-13T11:32:35.000Z'),
)
check(
  'opencode: weekly reset epoch ms',
  opencode.weekly?.percent === 0 &&
    opencode.weekly?.resetAt === Date.parse('2026-10-19T00:00:00.000Z'),
)
check(
  'opencode: monthly window parsed',
  opencode.monthly?.percent === 0 &&
    opencode.monthly?.resetAt === Date.parse('2026-11-13T06:06:43.000Z'),
)
check(
  'opencode: percent clamps into 0-100',
  parseOpenCodeGoUsage({
    usage: { rolling: { status: 'ok', percent: 150, resetsAt: '2026-10-13T11:32:35.000Z' } },
  }).fiveHour?.percent === 100,
)
check(
  'opencode: rate-limited reports 100 even when the number lags',
  (() => {
    const parsed = parseOpenCodeGoUsage({
      usage: {
        rolling: { status: 'rate-limited', percent: 37, resetsAt: '2026-10-13T12:00:00.000Z' },
      },
    })
    return (
      parsed.fiveHour?.percent === 100 &&
      parsed.fiveHour?.resetAt === Date.parse('2026-10-13T12:00:00.000Z')
    )
  })(),
)
check('opencode: missing usage degrades to an error', 'error' in parseOpenCodeGoUsage({}))
check('opencode: non-object body degrades to an error', 'error' in parseOpenCodeGoUsage('nope'))
check(
  'opencode: bogus resetsAt dropped, percent kept',
  (() => {
    const parsed = parseOpenCodeGoUsage({
      usage: { weekly: { status: 'ok', percent: 12, resetsAt: 'not-a-date' } },
    })
    return (
      !('error' in parsed) && parsed.weekly?.percent === 12 && parsed.weekly?.resetAt === undefined
    )
  })(),
)
check(
  'opencode: absurd resetsAt dropped',
  parseOpenCodeGoUsage({
    usage: { rolling: { status: 'ok', percent: 5, resetsAt: '1970-01-01T00:00:00.000Z' } },
  }).fiveHour?.resetAt === undefined,
)

const opencodeCalls = []
const opencodeFetch = async (url, init) => {
  opencodeCalls.push({ url: String(url), auth: init?.headers?.authorization })
  return new Response(JSON.stringify(opencodeLive), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}
const opencodeUnkeyed = new OpenCodeGoSource({
  env: {},
  fetchImpl: opencodeFetch,
  logger: { warn() {} },
})
check(
  'opencode: no env key → not ready, undefined, no fetch',
  opencodeUnkeyed.ready('opencode-go') === false &&
    (await opencodeUnkeyed.get('opencode-go')) === undefined &&
    opencodeCalls.length === 0,
)
const opencodeSource = new OpenCodeGoSource({
  env: { OPENCODE_API_KEY: 'oc-key' },
  fetchImpl: opencodeFetch,
  logger: { warn() {} },
})
check(
  'opencode: env key → ready, unknown route never',
  opencodeSource.ready('opencode-go') === true && opencodeSource.ready('opencode') === false,
)
const opencodeSnapshot = await opencodeSource.get('opencode-go')
check(
  'opencode: 200 maps into a snapshot with monthly',
  opencodeSnapshot?.provider === 'opencode-go' &&
    opencodeSnapshot?.source === 'opencode-go:usage' &&
    opencodeSnapshot?.fiveHour?.resetAt === Date.parse('2026-10-13T11:32:35.000Z') &&
    opencodeSnapshot?.monthly?.resetAt === Date.parse('2026-11-13T06:06:43.000Z'),
)
check(
  'opencode: bearer key + zen/go endpoint',
  opencodeCalls[0]?.auth === 'Bearer oc-key' &&
    opencodeCalls[0]?.url === 'https://opencode.ai/zen/go/v1/usage',
)
const opencodeForbidden = new OpenCodeGoSource({
  env: { OPENCODE_API_KEY: 'oc-key' },
  fetchImpl: async () => new Response('{"error":"forbidden"}', { status: 403 }),
  logger: { warn() {} },
})
check(
  'opencode: 403 (no Go subscription) resolves undefined',
  (await opencodeForbidden.get('opencode-go')) === undefined,
)
const opencodeBadJson = new OpenCodeGoSource({
  env: { OPENCODE_API_KEY: 'oc-key' },
  fetchImpl: async () =>
    new Response('not json', { status: 200, headers: { 'content-type': 'application/json' } }),
  logger: { warn() {} },
})
check(
  'opencode: invalid JSON resolves undefined',
  (await opencodeBadJson.get('opencode-go')) === undefined,
)

const keyedCalls = []
const keyedSource = new OpenCodeGoSource({
  env: {},
  getKey: (route) => (route === 'opencode-go' ? 'service-key' : undefined),
  fetchImpl: async (url, init) => {
    keyedCalls.push({ url: String(url), auth: init?.headers?.authorization })
    return new Response(JSON.stringify(opencodeLive), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  },
  logger: { warn() {} },
})
check('opencode: providerKeys makes a keyless env ready', keyedSource.ready('opencode-go') === true)
const keyedSnapshot = await keyedSource.get('opencode-go')
check(
  'opencode: providerKeys key is used',
  keyedSnapshot !== undefined && keyedCalls[0]?.auth === 'Bearer service-key',
)

const kimiLive = {
  usage: {
    limit: '100',
    used: '34',
    remaining: '66',
    resetTime: '2026-12-16T07:10:37.474006Z',
  },
  limits: [
    {
      window: { duration: 300, timeUnit: 'TIME_UNIT_MINUTE' },
      detail: {
        limit: '100',
        remaining: '100',
        resetTime: '2026-12-12T17:10:37.474006Z',
      },
    },
  ],
  usages: {
    limit_5h: { used_ratio: 0, reset_time: '2026-12-12T17:10:36Z' },
    limit_7d: { used_ratio: 0.3375, reset_time: '2026-12-16T07:10:36Z' },
  },
}
const kimi = parseKimiUsage(kimiLive)
check(
  'kimi: limit_5h maps to a 5h window with an epoch-ms reset',
  kimi.fiveHour?.percent === 0 &&
    kimi.fiveHour?.windowMinutes === 300 &&
    kimi.fiveHour?.resetAt === Date.parse('2026-12-12T17:10:36Z'),
)
check(
  'kimi: limit_7d maps to the weekly window',
  kimi.weekly?.percent === 34 &&
    kimi.weekly?.windowMinutes === 10080 &&
    kimi.weekly?.resetAt === Date.parse('2026-12-16T07:10:36Z'),
)
check('kimi: a payload without a monthly key reports no monthly window', kimi.monthly === undefined)
const kimiCounters = parseKimiUsage({ usage: kimiLive.usage, limits: kimiLive.limits })
check(
  'kimi: the counter shape is used when the ratio map is absent',
  kimiCounters.fiveHour?.percent === 0 &&
    kimiCounters.weekly?.percent === 34 &&
    kimiCounters.weekly?.windowMinutes === 10080,
)
check(
  'kimi: out-of-range used_ratio is an error, never 0%',
  'error' in parseKimiUsage({ usages: { limit_5h: { used_ratio: 1.4 } } }),
)
check(
  'kimi: an empty body carries no windows',
  (() => {
    const parsed = parseKimiUsage({})
    return !('error' in parsed) && Object.keys(parsed).length === 0
  })(),
)
check('kimi: a non-object body degrades to an error', 'error' in parseKimiUsage('nope'))
check(
  'kimi: bogus reset dropped, ratio kept',
  (() => {
    const parsed = parseKimiUsage({
      usages: { limit_5h: { used_ratio: 0.2, reset_time: 'not-a-date' } },
    })
    return (
      !('error' in parsed) &&
      parsed.fiveHour?.percent === 20 &&
      parsed.fiveHour?.resetAt === undefined
    )
  })(),
)

const kimiCalls = []
const kimiFetch = async (url, init) => {
  kimiCalls.push({ url: String(url), auth: init?.headers?.authorization })
  return new Response(JSON.stringify(kimiLive), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}
const kimiUnkeyed = new KimiCodingSource({
  env: {},
  fetchImpl: kimiFetch,
  logger: { warn() {} },
})
check(
  'kimi: no key → not ready, undefined, no fetch',
  kimiUnkeyed.ready('kimi-coding') === false &&
    (await kimiUnkeyed.get('kimi-coding')) === undefined &&
    kimiCalls.length === 0,
)
const kimiSource = new KimiCodingSource({
  env: { KIMI_API_KEY: 'sk-kimi-test' },
  fetchImpl: kimiFetch,
  logger: { warn() {} },
})
check(
  'kimi: env key → ready, unknown route never',
  kimiSource.ready('kimi-coding') === true && kimiSource.ready('kimi') === false,
)
const kimiSnapshot = await kimiSource.get('kimi-coding')
check(
  'kimi: 200 maps into a snapshot',
  kimiSnapshot?.provider === 'kimi-coding' &&
    kimiSnapshot?.source === 'kimi-coding:usages' &&
    kimiSnapshot?.fiveHour?.percent === 0 &&
    kimiSnapshot?.weekly?.percent === 34,
)
check(
  'kimi: bearer key + coding/usages endpoint',
  kimiCalls[0]?.auth === 'Bearer sk-kimi-test' &&
    kimiCalls[0]?.url === 'https://api.kimi.com/coding/v1/usages',
)
const kimiForbidden = new KimiCodingSource({
  env: { KIMI_API_KEY: 'sk-kimi-test' },
  fetchImpl: async () => new Response('{"error":"forbidden"}', { status: 403 }),
  logger: { warn() {} },
})
check(
  'kimi: 403 (not a subscription key) resolves undefined',
  (await kimiForbidden.get('kimi-coding')) === undefined,
)
const kimiKeyedCalls = []
const kimiKeyed = new KimiCodingSource({
  env: {},
  getKey: (route) => (route === 'kimi-coding' ? 'service-key' : undefined),
  fetchImpl: async (url, init) => {
    kimiKeyedCalls.push({ url: String(url), auth: init?.headers?.authorization })
    return new Response(JSON.stringify(kimiLive), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  },
  logger: { warn() {} },
})
check('kimi: providerKeys makes a keyless env ready', kimiKeyed.ready('kimi-coding') === true)
const kimiKeyedSnapshot = await kimiKeyed.get('kimi-coding')
check(
  'kimi: providerKeys key is used',
  kimiKeyedSnapshot !== undefined && kimiKeyedCalls[0]?.auth === 'Bearer service-key',
)

const commandCodeCredits = {
  credits: { monthlyCredits: 57.6, monthlyCreditsGranted: 70 },
  windowLimits: {
    fiveHour: { cap: 100, used: 40, resetAt: '2026-11-14T20:00:00.000Z', exceeded: false },
    weekly: { cap: 500, used: 25, resetAt: 1795000000000, exceeded: false },
    limited: true,
  },
}
const commandCodeSubscription = {
  data: { planId: 'individual-goat', currentPeriodEnd: '2026-12-01T00:00:00.000Z' },
}
const cc = parseCommandCodeCredits(commandCodeCredits, commandCodeSubscription)
check(
  'command-code: fiveHour used/cap',
  cc.fiveHour?.percent === 40 && cc.fiveHour?.used === 40 && cc.fiveHour?.total === 100,
)
check(
  'command-code: ISO reset becomes epoch ms',
  cc.fiveHour?.resetAt === Date.parse('2026-11-14T20:00:00.000Z'),
)
check(
  'command-code: weekly stays epoch ms',
  cc.weekly?.percent === 5 && cc.weekly?.resetAt === 1795000000000,
)
check(
  'command-code: monthly credits use the reported grant',
  cc.monthly?.percent === 17.7 &&
    cc.monthly?.used === 12.4 &&
    cc.monthly?.total === 70 &&
    cc.monthly?.remaining === 57.6 &&
    cc.monthly?.unit === 'usd',
)
check(
  'command-code: period end resets the monthly window',
  cc.monthly?.resetAt === Date.parse('2026-12-01T00:00:00.000Z'),
)
check('command-code: plan id becomes level', cc.level === 'GOAT')
check(
  'command-code: limited:false hides rolling windows',
  (() => {
    const parsed = parseCommandCodeCredits({
      credits: { monthlyCredits: 50, monthlyCreditsGranted: 70 },
      windowLimits: { limited: false },
    })
    return (
      !('error' in parsed) &&
      parsed.fiveHour === undefined &&
      parsed.weekly === undefined &&
      parsed.monthly?.remaining === 50
    )
  })(),
)
check(
  'command-code: windowLimits nested inside credits',
  (() => {
    const parsed = parseCommandCodeCredits({
      data: {
        credits: {
          monthlyCredits: 60,
          monthlyCreditsGranted: 70,
          windowLimits: { fiveHour: { cap: 10, used: 10 } },
        },
      },
    })
    return !('error' in parsed) && parsed.fiveHour?.percent === 100
  })(),
)
check(
  'command-code: exceeded forces 100 even when used lags',
  parseCommandCodeCredits({ windowLimits: { fiveHour: { cap: 100, used: 1, exceeded: true } } })
    .fiveHour?.percent === 100,
)
check(
  'command-code: used above cap clamps to 100',
  parseCommandCodeCredits({ windowLimits: { weekly: { cap: 10, used: 50 } } }).weekly?.percent ===
    100,
)
check(
  'command-code: unknown grant keeps the balance',
  (() => {
    const parsed = parseCommandCodeCredits({ credits: { monthlyCredits: 12.34 } })
    return (
      !('error' in parsed) &&
      parsed.monthly?.remaining === 12.34 &&
      parsed.monthly?.percent === undefined &&
      parsed.monthly?.total === undefined &&
      parsed.monthly?.unit === 'usd'
    )
  })(),
)
check(
  'command-code: plan table sizes an unstated grant',
  (() => {
    const parsed = parseCommandCodeCredits({
      credits: { monthlyCredits: 8, planId: 'individual-go' },
    })
    return (
      !('error' in parsed) &&
      parsed.monthly?.total === 10 &&
      parsed.monthly?.percent === 20 &&
      parsed.level === 'Go'
    )
  })(),
)
check(
  'command-code: no usable window degrades to an error',
  'error' in parseCommandCodeCredits({ credits: {} }),
)
check(
  'command-code: non-object body degrades to an error',
  'error' in parseCommandCodeCredits('nope'),
)

const commandCodeCalls = []
const commandCodeFetch = async (url, init) => {
  const target = String(url)
  commandCodeCalls.push({ url: target, auth: init?.headers?.authorization })
  if (target.includes('/alpha/whoami')) {
    return new Response(JSON.stringify({ org: { id: 'org-1' } }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  if (target.includes('/alpha/billing/subscriptions')) {
    return new Response(JSON.stringify(commandCodeSubscription), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  }
  return new Response(JSON.stringify(commandCodeCredits), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  })
}
const commandCodeUnkeyed = new CommandCodeSource({
  env: {},
  fetchImpl: commandCodeFetch,
  logger: { warn() {} },
})
check(
  'command-code: no env key → not ready, undefined, no fetch',
  commandCodeUnkeyed.ready('command-code') === false &&
    (await commandCodeUnkeyed.get('command-code')) === undefined &&
    commandCodeCalls.length === 0,
)
const commandCodeSource = new CommandCodeSource({
  env: { CMD_API_KEY: 'cc-key' },
  fetchImpl: commandCodeFetch,
  logger: { warn() {} },
})
check(
  'command-code: env key → ready, unknown route never',
  commandCodeSource.ready('command-code') === true &&
    commandCodeSource.ready('commandcode') === false,
)
const commandCodeSnapshot = await commandCodeSource.get('command-code')
check(
  'command-code: snapshot carries all three windows',
  commandCodeSnapshot?.provider === 'command-code' &&
    commandCodeSnapshot?.source === 'command-code:credits' &&
    commandCodeSnapshot?.fiveHour?.percent === 40 &&
    commandCodeSnapshot?.weekly?.percent === 5 &&
    commandCodeSnapshot?.monthly?.remaining === 57.6 &&
    commandCodeSnapshot?.level === 'GOAT',
)
check(
  'command-code: whoami org scopes the billing calls',
  commandCodeCalls[1]?.url === 'https://api.commandcode.ai/alpha/billing/credits?orgId=org-1' &&
    commandCodeCalls[2]?.url ===
      'https://api.commandcode.ai/alpha/billing/subscriptions?orgId=org-1',
)
check(
  'command-code: bearer key on every call',
  commandCodeCalls.every((call) => call.auth === 'Bearer cc-key'),
)
const customCalls = []
const customSource = new CommandCodeSource({
  env: { CC_KEY: 'custom-key' },
  apiKeyEnv: 'CC_KEY',
  fetchImpl: async (url, init) => {
    customCalls.push(init?.headers?.authorization)
    return commandCodeFetch(url, init)
  },
  logger: { warn() {} },
})
check('command-code: custom apiKeyEnv is ready', customSource.ready('command-code') === true)
await customSource.get('command-code')
check('command-code: custom apiKeyEnv is tried first', customCalls[0] === 'Bearer custom-key')
const commandCodeUnauthorized = new CommandCodeSource({
  env: { CMD_API_KEY: 'cc-key' },
  fetchImpl: async () => new Response('unauthorized', { status: 401 }),
  logger: { warn() {} },
})
check(
  'command-code: 401 resolves undefined',
  (await commandCodeUnauthorized.get('command-code')) === undefined,
)
const commandCodeCreditsDown = new CommandCodeSource({
  env: { CMD_API_KEY: 'cc-key' },
  fetchImpl: async (url) =>
    String(url).includes('/alpha/whoami')
      ? new Response(JSON.stringify({ org: { id: 'o' } }), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        })
      : new Response('down', { status: 503 }),
  logger: { warn() {} },
})
check(
  'command-code: credits failure resolves undefined',
  (await commandCodeCreditsDown.get('command-code')) === undefined,
)

const bailianEnvelope = {
  code: '200',
  data: {
    DataV2: {
      ret: ['SUCCESS::ok'],
      data: {
        msg: 'Success.',
        code: 'SUCCESS',
        success: true,
        data: {
          per5HourPercentage: 0.4217,
          per5HourResetTime: 1789200000000,
          per1WeekPercentage: 0.7356,
          per1WeekResetTime: 1789600000000,
          per1MonthPercentage: 0.44,
          per1MonthResetTime: 1794067200000,
        },
      },
    },
  },
  httpStatusCode: '200',
  successResponse: true,
}
const bailian = parseBailianUsage(bailianEnvelope)
check(
  'bailian: double envelope yields all three windows',
  !('error' in bailian) &&
    bailian.fiveHour?.percent === 42 &&
    bailian.weekly?.percent === 74 &&
    bailian.monthly?.percent === 44,
)
check(
  'bailian: epoch-ms resets survive',
  !('error' in bailian) &&
    bailian.fiveHour?.resetAt === 1789200000000 &&
    bailian.monthly?.resetAt === 1794067200000,
)
check(
  'bailian: 5h and weekly advertise window length, monthly does not',
  !('error' in bailian) &&
    bailian.fiveHour?.windowMinutes === 300 &&
    bailian.weekly?.windowMinutes === 10080 &&
    bailian.monthly?.windowMinutes === undefined,
)
const monthlyOnly = parseBailianUsage({
  data: { per1MonthPercentage: 1, per1MonthResetTime: 1794067200000 },
})
check(
  'bailian: monthly-only payload is a monthly window, not zeros',
  !('error' in monthlyOnly) &&
    monthlyOnly.fiveHour === undefined &&
    hasWindows(monthlyOnly) &&
    monthlyOnly.monthly?.percent === 100,
)
check(
  'bailian: absent percentage is no window',
  (() => {
    const parsed = parseBailianUsage({ data: { per1WeekPercentage: 0.5 } })
    return !('error' in parsed) && parsed.fiveHour === undefined && parsed.weekly?.percent === 50
  })(),
)
check(
  'bailian: empty payload has no windows',
  (() => {
    const parsed = parseBailianUsage({ data: {} })
    return !('error' in parsed) && hasWindows(parsed) === false
  })(),
)
check(
  'bailian: NotLogined is an auth rejection',
  (() => {
    const parsed = parseBailianUsage({
      success: false,
      errorCode: 'BailianGateway.Login.NotLogined',
    })
    return 'error' in parsed && parsed.authRejected === true
  })(),
)
check(
  'bailian: other gateway errors are not auth rejections',
  (() => {
    const parsed = parseBailianUsage({ success: false, errorCode: 'SystemExeptionError' })
    return 'error' in parsed && parsed.authRejected === undefined
  })(),
)
check(
  'bailian: out-of-range ratio is an error, never 0%',
  'error' in parseBailianUsage({ data: { per5HourPercentage: 1.4 } }),
)
check(
  'bailian: bogus reset dropped, percent kept',
  (() => {
    const parsed = parseBailianUsage({ data: { per5HourPercentage: 0.2, per5HourResetTime: 12 } })
    return (
      !('error' in parsed) &&
      parsed.fiveHour?.percent === 20 &&
      parsed.fiveHour?.resetAt === undefined
    )
  })(),
)
check(
  'bailian: gateway matrix follows region x site',
  gatewayFor('cn-beijing', 'domestic').host === 'bailian-cs.console.aliyun.com' &&
    gatewayFor('cn-beijing', 'international').host === 'bailian-cs.console.alibabacloud.com' &&
    gatewayFor('ap-southeast-1', 'domestic').host === 'modelstudio-cs.console.aliyun.com' &&
    gatewayFor('ap-southeast-1', 'international').host === 'bailian-singapore-cs.alibabacloud.com',
)
check(
  'bailian: international cells carry the Intl action',
  gatewayFor('ap-southeast-1', 'international').action === 'IntlBroadScopeAspnGateway' &&
    gatewayFor('cn-beijing', 'domestic').action === 'BroadScopeAspnGateway',
)
check(
  'bailian: usage URL keeps every slash of the api param encoded',
  (() => {
    const url = usageUrl(gatewayFor('cn-beijing', 'domestic'))
    const api = new URL(url).searchParams.get('api') ?? ''
    return url.includes('%2Ftokenplan%2Fpersonal') && api.includes('/tokenplan/personal')
  })(),
)
check(
  'bailian: form body encodes the region and params fields',
  (() => {
    const body = usageRequestBody(gatewayFor('cn-beijing', 'domestic'))
    return (
      body.startsWith('region=cn-beijing&params=%7B') &&
      body.includes('%22productCode%22%3A%22p_efm%22')
    )
  })(),
)

const bailianDir = mkdtempSync(join(tmpdir(), 'bailian-plan-'))
const bailianLogin = join(bailianDir, 'config.json')
const bailianRef = '11111111-2222-3333-4444-555555555555'
const bailianGateway = 'https://bailian-cs.console.aliyun.com'
const bailianCellKey = JSON.stringify(['cn-beijing', 'domestic', null, bailianGateway])
mkdirSync(join(bailianDir, 'oauth'))
writeFileSync(
  bailianLogin,
  JSON.stringify({
    aliyun_oauth: {
      session_ref: bailianRef,
      console_region: 'cn-beijing',
      console_site: 'domestic',
      console_gateway: bailianGateway,
      console_enabled: true,
      openapi_enabled: true,
    },
    console_region: 'cn-beijing',
    console_site: 'domestic',
  }),
)
const writeBailianSession = (dir, ref, session) =>
  writeFileSync(join(dir, 'oauth', `${ref}.json`), JSON.stringify({ reference: ref, session }))
writeBailianSession(bailianDir, bailianRef, {
  accessToken: 'oauth-token',
  refreshToken: 'refresh-token',
  consoleTokens: { [bailianCellKey]: { token: 'tok-console' } },
})
const bailianSession = readConsoleSession(bailianLogin)
check(
  'bailian: console token comes from the oauth session file, not config.json',
  bailianSession?.token === 'tok-console' &&
    bailianSession?.gateway.host === 'bailian-cs.console.aliyun.com',
)

const bailianCellDir = mkdtempSync(join(tmpdir(), 'bailian-cell-'))
mkdirSync(join(bailianCellDir, 'oauth'))
writeFileSync(
  join(bailianCellDir, 'config.json'),
  JSON.stringify({ aliyun_oauth: { session_ref: bailianRef } }),
)
writeBailianSession(bailianCellDir, bailianRef, {
  consoleTokens: {
    [JSON.stringify(['cn-beijing', 'domestic', null, `${bailianGateway}/`])]: { token: 'tok-cell' },
  },
})
check(
  'bailian: a gateway spelling difference still matches the logged-in cell',
  readConsoleSession(join(bailianCellDir, 'config.json'))?.token === 'tok-cell',
)

const bailianPreDir = mkdtempSync(join(tmpdir(), 'bailian-pre-'))
mkdirSync(join(bailianPreDir, 'oauth'))
writeFileSync(
  join(bailianPreDir, 'config.json'),
  JSON.stringify({
    aliyun_oauth: {
      session_ref: bailianRef,
      console_gateway: 'https://pre-bailian-cs.console.aliyun.com',
    },
  }),
)
writeBailianSession(bailianPreDir, bailianRef, {
  consoleTokens: {
    [JSON.stringify(['cn-beijing', 'domestic', null, 'https://pre-bailian-cs.console.aliyun.com'])]:
      {
        token: 'tok-pre',
      },
  },
})
const bailianPre = readConsoleSession(join(bailianPreDir, 'config.json'))
check(
  'bailian: console_gateway overrides the region x site host',
  bailianPre?.token === 'tok-pre' &&
    usageUrl(bailianPre.gateway).startsWith('https://pre-bailian-cs.console.aliyun.com/'),
)

const bailianExpiredDir = mkdtempSync(join(tmpdir(), 'bailian-expired-'))
mkdirSync(join(bailianExpiredDir, 'oauth'))
writeFileSync(
  join(bailianExpiredDir, 'config.json'),
  JSON.stringify({ aliyun_oauth: { session_ref: bailianRef } }),
)
writeBailianSession(bailianExpiredDir, bailianRef, {
  consoleTokens: { [bailianCellKey]: { token: 'tok-old', expiresAt: 1_700_000_000_000 } },
})
const bailianExpired = readConsoleSession(join(bailianExpiredDir, 'config.json'))
check(
  'bailian: an expired console token leaves the session without a token',
  bailianExpired !== undefined && bailianExpired.token === undefined,
)

const bailianFlatDir = mkdtempSync(join(tmpdir(), 'bailian-flat-'))
writeFileSync(
  join(bailianFlatDir, 'config.json'),
  JSON.stringify({ access_token: 'oauth-only', console_site: 'domestic' }),
)
check(
  'bailian: a flat access_token config is not a console session',
  readConsoleSession(join(bailianFlatDir, 'config.json')) === undefined,
)

let staleFetch = 0
const staleBailian = new BailianTokenPlanSource({
  env: {},
  configPath: join(bailianExpiredDir, 'config.json'),
  fetchImpl: async () => {
    staleFetch += 1
    return new Response('{}', { status: 200 })
  },
  logger: { warn() {} },
})
check(
  'bailian: a session without a minted token is monitored but never fetches',
  staleBailian.ready('qwen-token-plan') === true &&
    (await staleBailian.get('qwen-token-plan')) === undefined &&
    staleFetch === 0,
)
const bailianCalls = []
const bailianSource = new BailianTokenPlanSource({
  env: {},
  configPath: bailianLogin,
  retryDelayMs: 0,
  sleep: async () => {},
  fetchImpl: async (url, init) => {
    bailianCalls.push({ url: String(url), auth: init?.headers?.authorization, body: init?.body })
    return new Response(JSON.stringify(bailianEnvelope), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  },
  logger: { warn() {} },
})
check(
  'bailian: login file makes the route ready',
  bailianSource.ready('qwen-token-plan-cn') && bailianSource.ready('qwen-token-plan-x') === false,
)
const bailianSnapshot = await bailianSource.get('qwen-token-plan-cn')
check(
  'bailian: snapshot comes from the console gateway',
  bailianSnapshot?.source === 'bailian-token-plan' &&
    bailianSnapshot.fiveHour?.percent === 42 &&
    bailianSnapshot.monthly?.resetAt === 1794067200000 &&
    bailianSnapshot.provider === 'qwen-token-plan-cn',
)
check(
  'bailian: request carries the bearer token and form body',
  bailianCalls[0]?.auth === 'Bearer tok-console' &&
    bailianCalls[0]?.url.includes('action=BroadScopeAspnGateway') &&
    String(bailianCalls[0]?.body).startsWith('region=cn-beijing&params='),
)

let emptyCalls = 0
const flakyBailian = new BailianTokenPlanSource({
  env: {},
  configPath: bailianLogin,
  retryDelayMs: 0,
  sleep: async () => {},
  fetchImpl: async () => {
    emptyCalls += 1
    const body = emptyCalls === 1 ? { success: true, data: {} } : bailianEnvelope
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })
  },
  logger: { warn() {} },
})
check(
  'bailian: empty envelope is retried before giving up',
  (await flakyBailian.get('qwen-token-plan'))?.weekly?.percent === 74 && emptyCalls === 2,
)

const missingBailian = new BailianTokenPlanSource({
  env: {},
  configPath: join(bailianDir, 'absent.json'),
  fetchImpl: async () => {
    throw new Error('should not fetch without a session')
  },
  logger: { warn() {} },
})
check(
  'bailian: missing login file → not ready, no fetch',
  missingBailian.ready('qwen-token-plan') === false &&
    (await missingBailian.get('qwen-token-plan')) === undefined,
)

const expiredBailian = new BailianTokenPlanSource({
  env: {},
  configPath: bailianLogin,
  fetchImpl: async () =>
    new Response(JSON.stringify({ success: false, errorCode: 'BailianGateway.Login.NotLogined' }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    }),
  logger: { warn() {} },
})
check(
  'bailian: expired session resolves undefined',
  (await expiredBailian.get('qwen-token-plan')) === undefined,
)

const serviceKeyCalls = []
const serviceMonitor = new QuotaMonitor({
  resolveKey: (provider) => (provider === 'zai-coding-cn' ? 'service-glm-key' : undefined),
  fetchImpl: async (url, init) => {
    serviceKeyCalls.push(init?.headers?.authorization)
    return new Response(
      JSON.stringify({
        success: true,
        data: {
          limits: [
            {
              type: 'TOKENS_LIMIT',
              unit: 3,
              number: 5,
              percentage: 9,
              nextResetTime: 1790003600000,
            },
          ],
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )
  },
  logger: { warn() {} },
})
const serviceGlm = await serviceMonitor.get(
  'zai-coding-cn',
  { monitorBaseUrl: 'https://open.bigmodel.cn', apiKeyEnv: ['MISSING_ENV'] },
  { force: true },
)
check(
  'glm: providerKeys resolver supplies the key',
  serviceGlm?.fiveHour?.percent === 9 && serviceKeyCalls[0] === 'Bearer service-glm-key',
)

let fetchCalls = 0
const stubFetch = async (url, init) => {
  fetchCalls += 1
  if (!String(url).includes('/api/monitor/usage/quota/limit'))
    return new Response('{}', { status: 404 })
  if (init?.headers?.authorization !== 'Bearer k-1') return new Response('{}', { status: 401 })
  return new Response(
    JSON.stringify({
      success: true,
      data: {
        limits: [
          { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 7, nextResetTime: 1790003600000 },
        ],
      },
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  )
}
process.env.SMOKE_QUOTA_KEY = 'k-1'
const mon = new QuotaMonitor({ fetchImpl: stubFetch, logger: { warn() {} } })
const cfg = { monitorBaseUrl: 'https://open.bigmodel.cn', apiKeyEnv: ['SMOKE_QUOTA_KEY'] }
const s1 = await mon.get('zai-coding-cn', cfg, { force: true })
check('glm monitor fetch parses', s1?.fiveHour?.percent === 7)
await mon.get('zai-coding-cn', cfg)
check('glm monitor caches within TTL', fetchCalls === 1)
const alias = await mon.get('glm', cfg)
check(
  'glm providers sharing a monitor share the upstream call',
  alias?.provider === 'glm' && fetchCalls === 1,
)

const root = new Context()
apply(root, config)
const service = root.get('planUsage')
check('apply registers the planUsage service', service instanceof PlanUsageService)

const unfiltered = service.providers()
check(
  'no llm service → all source routes listed',
  unfiltered.includes('zai-coding-cn') &&
    unfiltered.includes('chatgpt') &&
    unfiltered.includes('minimax-cn') &&
    unfiltered.includes('opencode-go') &&
    unfiltered.includes('kimi-coding') &&
    unfiltered.includes('command-code') &&
    unfiltered.includes('qwen-token-plan-cn') &&
    unfiltered.includes('qwen-token-plan-individual'),
)

class StubLlm extends Service {
  constructor(ctx) {
    super(ctx, 'llm')
  }
  listProviders() {
    return [
      { id: 'zai-coding-cn', name: 'Z.AI Coding CN' },
      { id: 'chatgpt', name: 'ChatGPT' },
      { id: 'opencode-go', name: 'OpenCode Go' },
    ]
  }
}
const stubLlm = new StubLlm(root)
root.emit('llm/adapters-updated')
const filtered = service.providers()
check(
  'live registry collapses the GLM alias family',
  JSON.stringify(filtered) === JSON.stringify(['chatgpt', 'opencode-go', 'zai-coding-cn']),
)
check(
  'unmonitored provider resolves undefined',
  (await service.get('unknown-provider')) === undefined,
)
check(
  'monitored() reflects key resolution',
  service.monitored('zai-coding-cn') ===
    (process.env.ZAI_CODING_CN_API_KEY !== undefined || process.env.GLM_API_KEY !== undefined),
)
check(
  'monitored() reflects opencode env key',
  service.monitored('opencode-go') ===
    (typeof process.env.OPENCODE_API_KEY === 'string' &&
      process.env.OPENCODE_API_KEY.trim() !== ''),
)
void stubLlm

if (failures > 0) {
  console.error(`${failures} check(s) failed`)
  process.exit(1)
}
console.log('smoke OK')
