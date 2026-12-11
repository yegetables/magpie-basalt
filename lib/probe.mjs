// 引擎探测：只发 HTTP，不启动任何进程。
//
// 五个口按可信度排：
//   /props       llama.cpp 兼容口，能力最全（视觉/视频/工具/推理/上下文/输出上限）
//   /v1/status   Basalt 的状态口（上下文、方言、并发、结构化输出）
//   /health      最老的兼容口（上下文、视觉、是否加载）
//   /v1/models   模型清单（id、meta.n_ctx、architecture.input_modalities）
//   /metrics     引擎自报的运行时能力（量化/kv 类型、batch_slots、logit_bias、投机窗口）
//
// 任何一口拿不到都只是少一个来源，不抛异常；全部拿不到才判定「不可达」。
// /metrics 是纯补充口：404、返回 Prometheus 文本或别的形状都静默跳过，不计入 errors。

import { SEAT_DIALECT } from "./options.mjs"

// 探测的时间预算：引擎不在线时不能让 magpie 的「获取模型」按钮卡住。
// 单口 1.5 秒，整套探测总预算 3 秒（到点就 abort，剩下的口按失败算，走缓存回落）。
export const PROBE_TIMEOUT_MS = 1500
export const PROBE_BUDGET_MS = 3000

/** 旧名字：外部调用方与 live 脚本仍按 DEFAULT_TIMEOUT_MS 引。 */
export const DEFAULT_TIMEOUT_MS = PROBE_TIMEOUT_MS

const noop = () => {}

/** 多个 signal 合成一个（旧 Node 没有 AbortSignal.any 时只用自己的）。 */
function anySignal(signals) {
  const list = signals.filter(Boolean)
  if (!list.length) return undefined
  if (list.length === 1) return list[0]
  if (typeof AbortSignal.any === "function") return AbortSignal.any(list)
  return list[0]
}

/** 带超时的 JSON GET；失败一律返回结构化的失败对象，不抛。 */
export async function fetchJson(url, { timeoutMs = PROBE_TIMEOUT_MS, apiKey = "", signal } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(200, timeoutMs))
  timer.unref?.()
  // 宿主取消（magpie 退出、用户刷新）或总预算到点时一起收掉。
  const combined = anySignal([controller.signal, signal])
  const headers = { accept: "application/json", "cache-control": "no-store" }
  if (apiKey) headers.authorization = `Bearer ${apiKey}`
  try {
    const response = await fetch(url, { signal: combined, headers })
    let body = null
    try {
      body = await response.json()
    } catch {
      body = null
    }
    return { ok: response.ok, status: response.status, body }
  } catch (error) {
    const aborted = error?.name === "AbortError" || error?.name === "TimeoutError"
    return {
      ok: false,
      status: 0,
      body: null,
      error: aborted ? `请求超时（${Math.round(timeoutMs)}ms）` : String(error?.message || error),
    }
  } finally {
    clearTimeout(timer)
  }
}

/** 列表口两处都报模型：data 与 models，两个都认。 */
function listRows(body) {
  const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : []
  return rows.filter((row) => row && typeof row.id === "string" && row.id.trim())
}

function firstNumber(...values) {
  for (const value of values) {
    const n = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""))
    if (Number.isFinite(n) && n > 0) return n
  }
  return undefined
}

function firstBoolean(...values) {
  for (const value of values) {
    if (typeof value === "boolean") return value
  }
  return undefined
}

function inputModalities(row) {
  const list = row?.architecture?.input_modalities
  return Array.isArray(list) ? list.filter((item) => typeof item === "string") : []
}

function isLoaded(row, health) {
  const state = row?.status
  if (state && typeof state === "object" && typeof state.value === "string") {
    return state.value.toLowerCase() === "loaded"
  }
  if (typeof state === "string") return state.toLowerCase() === "loaded"
  if (typeof row?.asleep === "boolean" && row.asleep) return false
  if (health && typeof health.loaded === "boolean" && (health.model === row?.id || !health.model)) {
    return health.loaded
  }
  return true
}

/**
 * 探测一台引擎。
 *
 * @returns {{
 *   ok: boolean,
 *   reason: null|"empty-base"|"unreachable"|"unauthorized"|"http-error"|"no-models",
 *   status?: number,
 *   models: Array<object>,
 *   seats: {chat:boolean, messages:boolean, responses:boolean},
 *   maxConcurrency: number|null,
 *   errors: string[],
 * }}
 */
export async function discover(
  base,
  { apiKey = "", timeoutMs = PROBE_TIMEOUT_MS, budgetMs = PROBE_BUDGET_MS, logger = noop, signal } = {},
) {
  const errors = []
  const empty = {
    ok: false,
    reason: null,
    models: [],
    seats: null,
    maxConcurrency: null,
    structuredOutput: null,
    engine: null,
    errors,
  }

  if (!base) {
    errors.push("没有配置 baseUrl（options.baseUrl 为空或不是 http/https 地址）")
    return { ...empty, reason: "empty-base" }
  }

  // 总预算：到点把还没回来的口全部 abort，剩下的按失败算（列模型不会因此卡住）。
  const deadline = Date.now() + Math.max(200, budgetMs)
  const budget = new AbortController()
  const budgetTimer = setTimeout(() => budget.abort(), Math.max(200, budgetMs))
  budgetTimer.unref?.()
  const combined = anySignal([signal, budget.signal])
  const left = () => Math.max(200, deadline - Date.now())
  const call = (path) =>
    fetchJson(`${base}${path}`, { timeoutMs: Math.min(Math.max(200, timeoutMs), left()), apiKey, signal: combined })
  try {
    return await probeAll()
  } finally {
    clearTimeout(budgetTimer)
  }

  async function probeAll() {
    const listRes = await call("/v1/models")
    if (!listRes.ok) {
      if (listRes.status === 401 || listRes.status === 403) {
        errors.push(`${base}/v1/models 返回 HTTP ${listRes.status}：引擎需要 API key（options.apiKey）`)
        return { ...empty, reason: "unauthorized", status: listRes.status }
      }
      if (listRes.status === 0) {
        errors.push(`连不上 ${base}/v1/models：${listRes.error}`)
        return { ...empty, reason: "unreachable", status: 0 }
      }
      errors.push(`${base}/v1/models 返回 HTTP ${listRes.status}`)
      return { ...empty, reason: "http-error", status: listRes.status }
    }

    const rows = listRows(listRes.body)
    if (!rows.length) {
      errors.push(`${base}/v1/models 没有列出任何模型`)
      return { ...empty, reason: "no-models" }
    }

    // 三个能力口并行；谁失败都不影响其它。/metrics 是纯补充，404/文本一律静默跳过。
    const [propsRes, statusRes, healthRes, metricsRes] = await Promise.all([
      call("/props"),
      call("/v1/status"),
      call("/health"),
      call("/metrics"),
    ])

    const props = propsRes.ok && propsRes.body && typeof propsRes.body === "object" ? propsRes.body : null
    const status = statusRes.ok && statusRes.body && typeof statusRes.body === "object" ? statusRes.body : null
    const health = healthRes.ok && healthRes.body && typeof healthRes.body === "object" ? healthRes.body : null
    const metrics = metricsRes.ok && metricsRes.body && typeof metricsRes.body === "object" ? metricsRes.body : null
    const engine = readEngine(metrics)

    const propsAlias = typeof props?.model_alias === "string" ? props.model_alias : ""
    const healthModel = typeof health?.model === "string" ? health.model : ""
    const statusModel = typeof status?.model === "string" ? status.model : ""
    const engineModel = typeof engine?.model === "string" ? engine.model : ""

    const seats = readSeats(status)
    const models = rows.map((row) => {
      const id = row.id.trim()
      // /props、/v1/status、/health 描述的都是「当前加载的那个模型」：只有模型名对得上、
      // 或者引擎只报了一个模型时，才把它们的能力安到这个 id 上，免得张冠李戴。
      const propsFits = Boolean(props) && (propsAlias === id || rows.length === 1)
      const healthFits = Boolean(health) && (healthModel === id || rows.length === 1)
      const statusFits = Boolean(status) && (!statusModel || statusModel === id || rows.length === 1)
      const engineFits = Boolean(engine) && (engineModel === id || rows.length === 1)

      const arch = inputModalities(row)
      const context = firstNumber(
        propsFits ? props?.default_generation_settings?.n_ctx : undefined,
        statusFits ? status?.context?.native : undefined,
        healthFits ? health?.max_context : undefined,
        row?.meta?.n_ctx,
        engineFits ? engine?.max_context : undefined,
      )
      const nPredict = firstNumber(propsFits ? props?.default_generation_settings?.params?.n_predict : undefined)

      const image = firstBoolean(
        propsFits ? props?.modalities?.vision : undefined,
        healthFits ? health?.images : undefined,
        arch.includes("image") ? true : undefined,
      )
      // 视频只有 /props 会报，其它口没有这项：默认 false，别凭空加上。
      const video = propsFits ? props?.modalities?.video === true : false

      const caps = propsFits ? props?.chat_template_caps || {} : {}
      const tools = firstBoolean(caps.supports_tool_calls)
      const reasoning = firstBoolean(caps.supports_reasoning_effort)

      return {
        id,
        context,
        nPredict,
        image: image === true,
        video,
        tools,
        reasoning,
        loaded: isLoaded(row, healthFits ? health : null),
        // 量化与 kv 类型：量化进模型的 tag（`<quant> · <ctxK>`），kv 只进日志与 README 能力表。
        quant: engineFits && typeof engine?.quant === "string" ? engine.quant.trim() : "",
        kv: engineFits && typeof engine?.kv === "string" ? engine.kv.trim() : "",
      }
    })

    const why = (res) => {
      if (!res.ok) return res.status ? `HTTP ${res.status}` : res.error
      return "返回的不是 JSON 对象"
    }

    if (!props) {
      errors.push(`/props 不可用（${why(propsRes)}），能力回落到 /v1/status → /health → /v1/models`)
    }
    if (!status) {
      errors.push(`/v1/status 不可用（${why(statusRes)}）`)
    }
    if (!health) {
      errors.push(`/health 不可用（${why(healthRes)}）`)
    }

    return {
      ok: true,
      reason: null,
      status: 200,
      models,
      seats,
      // 并发兜底顺序：/v1/status concurrency.serving → /metrics engine.batch_slots → /props total_slots → options.maxConcurrency → 1
      maxConcurrency:
        firstNumber(status?.concurrency?.serving) ??
        firstNumber(engine?.batch_slots) ??
        firstNumber(props?.total_slots) ??
        null,
      structuredOutput: readStructuredOutput(status),
      engine: engineInfo(engine),
      errors,
    }
  }
}

/** /metrics 的 engine 块 → 插件认识的字段（形状不同就整块当没有）。 */
function readEngine(metrics) {
  const block = metrics?.engine
  if (!block || typeof block !== "object") return null
  return block
}

/**
 * 引擎自报、但 magpie 的模型形状里没有对应字段的能力。
 * 这些只进日志与 README，不影响模型条目：多出来的键 magpie 会当噪声。
 */
function engineInfo(engine) {
  if (!engine) return null
  const text = (value) => (typeof value === "string" && value.trim() ? value.trim() : "")
  const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : null)
  return {
    model: text(engine.model),
    version: text(engine.version),
    quant: text(engine.quant),
    kv: text(engine.kv),
    maxContext: num(engine.max_context),
    elasticKvCeiling: num(engine.elastic_kv_ceiling),
    // 词表大小：报得出来就说明引擎能收 logit_bias。
    logitBias: num(engine.logit_bias),
    spec: num(engine.spec),
    mtpMax: num(engine.mtp_max),
    batchSlots: num(engine.batch_slots),
    expertSlots: num(engine.expert_slots),
    expertTotal: num(engine.expert_total),
    vramFreeMib: num(engine.vram_free_mib),
  }
}

function readSeats(status) {
  const dialects = Array.isArray(status?.dialects)
    ? status.dialects.filter((item) => typeof item === "string").map((item) => item.replace(/\/+$/, ""))
    : []
  if (!dialects.length) return { chat: true, messages: true, responses: true }
  return {
    chat: dialects.includes(SEAT_DIALECT.chat),
    messages: dialects.includes(SEAT_DIALECT.messages),
    responses: dialects.includes(SEAT_DIALECT.responses),
  }
}

function readStructuredOutput(status) {
  const formats = Array.isArray(status?.structured_output?.formats) ? status.structured_output.formats : []
  if (!formats.length) return null
  return { formats, constrainedDecoding: status?.structured_output?.constrained_decoding === true }
}

/** loader 里请求失败时，补一次 /health 让错误信息说人话。 */
export async function probeHealth(base, { apiKey = "", timeoutMs = 1200 } = {}) {
  if (!base) return { up: false, error: "没有配置 baseUrl" }
  const res = await fetchJson(`${base}/health`, { timeoutMs, apiKey })
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) return { up: false, needsKey: true, error: `HTTP ${res.status}` }
    return { up: false, error: res.status ? `HTTP ${res.status}` : res.error }
  }
  return { up: true, body: res.body }
}

/**
 * 登录（auth.methods[].authorize）里的那一次真探：先 /v1/models，不通再 /health。
 * 探不通就别让用户签一台死引擎，所以这里的失败一定带一句能看懂的 why。
 *
 * @returns {{ ok: boolean, models?: string[], status?: number, error?: string, needsKey?: boolean }}
 */
export async function probeEngine(base, { apiKey = "", timeoutMs = PROBE_TIMEOUT_MS, signal } = {}) {
  if (!base) return { ok: false, error: "没有填引擎地址" }
  const list = await fetchJson(`${base}/v1/models`, { timeoutMs, apiKey, signal })
  if (list.ok) {
    const rows = listRows(list.body)
    if (!rows.length) return { ok: false, status: list.status, error: `${base}/v1/models 没有列出任何模型` }
    return { ok: true, status: list.status, models: rows.map((row) => row.id.trim()) }
  }
  if (list.status === 401 || list.status === 403) {
    return { ok: false, status: list.status, needsKey: true, error: `引擎要求 API key（HTTP ${list.status}）` }
  }
  const health = await probeHealth(base, { apiKey, timeoutMs })
  if (health.up) return { ok: true, models: [] }
  return { ok: false, status: list.status, error: health.error || list.error || `HTTP ${list.status}` }
}
