// 引擎探测的编排层：并行探测 → 逐字段合并 → 返回与旧版同形状的 discovery。
//
// 加一个引擎只需三步：
//   1) 在 sources/ 新建 xxx.mjs，导出 { id, kind, endpoints: [{ id, path, accept, parse(body, ctx) }] }
//   2) parse 只返回 { models?, model?, facts?, info? }，字段名照 facts.mjs 的标准名
//   3) 在下面的 SOURCES 数组里按优先级插入（顺序 = 优先级）
// 不需要改 models.mjs / plugin.mjs / options.mjs。还没用上的引擎**不要**写空壳文件，
// 真要用时再按上面三步加（README 里抄了同一段）。
//
// 三件事都在这里，且只在这里：
//   1. 清单来源按顺序试（/v1/models），一个都拿不到但能力口通了 → reason:"no-list"，
//      拿缓存清单 + 新事实拼（模型不会因为引擎少挂一个口就消失）
//   2. 能力归属：只按标识匹配（sameModel），匹配不上就不挂，并记一条 errors
//   3. 逐字段合并（mergeFacts）：SOURCES 顺序决定优先级；**上下文例外，取所有来源的最小值**

import { PROBE_BUDGET_MS, PROBE_TIMEOUT_MS, anySignal, fetchBody } from "./http.mjs"
import {
  asNumber,
  asText,
  engineInfo,
  firstNumber,
  isModelFact,
  mergeFacts,
  pickContext,
  readSeats,
  readStructuredOutput,
  sameModel,
} from "./facts.mjs"
import { source as openaiSource } from "./sources/openai.mjs"
import { source as llamacppSource } from "./sources/llamacpp.mjs"
import { source as metricsSource } from "./sources/metrics.mjs"
import { source as basaltSource } from "./sources/basalt.mjs"

/**
 * 四个来源，顺序 = 字段优先级（先到先得）。改这个数组就是改优先级，任何 parse 都不用动。
 *
 *   openai    GET /v1/models    所有引擎的清单口（含 meta.n_ctx / architecture.*_modalities）
 *   llamacpp  GET /props /health llama.cpp 方言（llama.cpp / Basalt / LM Studio 底层）
 *   metrics   GET /metrics      Prometheus 文本或 JSON，自动判别
 *   basalt    GET /v1/status    只有 Basalt 有：方言 / 并发 / 结构化输出 / last_timings
 *
 * 上下文不按这个顺序取，而是取所有来源报的容量里最小的那个（见 facts.mjs 的 pickContext）。
 */
export const SOURCES = [openaiSource, llamacppSource, metricsSource, basaltSource]

/** 把一个来源摊平成「一个口一条」的端点表（单口引擎只写一项 endpoints）。 */
function endpointsOf(source) {
  const list = Array.isArray(source.endpoints)
    ? source.endpoints
    : [{ path: source.path, accept: source.accept, parse: source.parse, optional: source.optional }]
  return list.map((endpoint) => ({
    id: endpoint.id || source.id,
    sourceId: source.id,
    kind: endpoint.kind || source.kind,
    path: endpoint.path,
    accept: endpoint.accept || "json",
    list: endpoint.list === true || (source.kind === "list" && list.length === 1),
    optional: endpoint.optional === true || source.optional === true,
    parse: endpoint.parse,
  }))
}

const ENDPOINTS = SOURCES.flatMap(endpointsOf)
const BY_ID = new Map(ENDPOINTS.map((endpoint) => [endpoint.id, endpoint]))
const PRIORITY = new Map(ENDPOINTS.map((endpoint, index) => [endpoint.id, index]))

/** 端点 id 的顺序 = 字段优先级（给文档与测试看的视图）。 */
export const SOURCE_ORDER = ENDPOINTS.map((endpoint) => endpoint.id)

export const LIST_SOURCES = ENDPOINTS.filter((endpoint) => endpoint.list)
export const FACT_SOURCES = ENDPOINTS.filter((endpoint) => !endpoint.list)

const noop = () => {}

/** 端点 id → 人看的路径（日志里说「来源 /v1/status」比说 id 清楚）。 */
export function sourcePath(id) {
  const endpoint = BY_ID.get(id)
  return endpoint ? endpoint.path : id
}

const priority = (id) => (PRIORITY.has(id) ? PRIORITY.get(id) : ENDPOINTS.length + 1)

/** 清单行里的字段（去掉 id）就是「清单字段」这一级事实。 */
function factsOfRow(model) {
  const { id, ...facts } = model || {}
  return facts
}

/**
 * 探测一台引擎。
 *
 * @param {string} base 归一化后的引擎根地址
 * @param {object} opts
 *   apiKey / timeoutMs / budgetMs / logger / signal  与旧版一致
 *   cachedModels  上一次成功的结果里的 models：清单口全挂时用它兜住（P0-1）
 *   defaults      { contextTokens, outputTokens }：引擎没报时用的默认值（provenance 标 default）
 *
 * @returns {{
 *   ok: boolean,
 *   reason: null|"empty-base"|"unreachable"|"unauthorized"|"http-error"|"no-models"|"no-list",
 *   status?: number,
 *   models: Array<object>,
 *   seats: {chat:boolean, messages:boolean, responses:boolean},
 *   dialects: Array<string>|null,
 *   maxConcurrency: number|null,
 *   structuredOutput: object|null,
 *   engine: object|null,
 *   metrics: object|null,
 *   errors: string[],
 * }}
 */
export async function discover(
  base,
  {
    apiKey = "",
    timeoutMs = PROBE_TIMEOUT_MS,
    budgetMs = PROBE_BUDGET_MS,
    logger = noop,
    signal,
    cachedModels = [],
    defaults = {},
  } = {},
) {
  const errors = []
  const empty = {
    ok: false,
    reason: null,
    models: [],
    seats: null,
    dialects: null,
    maxConcurrency: null,
    structuredOutput: null,
    engine: null,
    metrics: null,
    errors,
  }

  if (!base) {
    errors.push("没有配置 baseUrl（options.baseUrl 为空或不是 http/https 地址）")
    return { ...empty, reason: "empty-base" }
  }

  const contextDefault = firstNumber(defaults.contextTokens)
  const outputDefault = firstNumber(defaults.outputTokens) ?? 16384

  // 总预算：到点把还没回来的口全部 abort，剩下的按失败算（列模型不会因此卡住）。
  const deadline = Date.now() + Math.max(200, budgetMs)
  const budget = new AbortController()
  const budgetTimer = setTimeout(() => budget.abort(), Math.max(200, budgetMs))
  budgetTimer.unref?.()
  const combined = anySignal([signal, budget.signal])
  const left = () => Math.max(200, deadline - Date.now())

  // 同一个 path 只请求一次：一个口可能被多个来源/端点引用，共用一份响应。
  const calls = new Map()
  const call = (path) => {
    if (!calls.has(path)) {
      calls.set(
        path,
        fetchBody(`${base}${path}`, {
          timeoutMs: Math.min(Math.max(200, timeoutMs), left()),
          apiKey,
          signal: combined,
        }),
      )
    }
    return calls.get(path)
  }

  const why = (res) => (res.ok ? "返回的不是 JSON 对象" : res.status ? `HTTP ${res.status}` : res.error)

  /** 只做「把响应交给来源」这一件事；parse 炸了也只是少一个来源。 */
  const parse = (endpoint, res, listRows = []) => {
    try {
      const ctx = { base, apiKey, listRows, body: res.body, text: res.text, path: endpoint.path }
      if (endpoint.accept === "text") {
        if (typeof res.text !== "string") return null
        const parsed = endpoint.parse(res.text, ctx)
        return parsed && typeof parsed === "object" ? parsed : null
      }
      if (endpoint.accept === "auto") {
        const hasJson = Boolean(res.body) && typeof res.body === "object"
        const hasText = typeof res.text === "string" && res.text.trim() !== ""
        if (!hasJson && !hasText) return null
        const parsed = endpoint.parse(hasJson ? res.body : res.text, ctx)
        return parsed && typeof parsed === "object" ? parsed : null
      }
      if (!res.body || typeof res.body !== "object") return null
      const parsed = endpoint.parse(res.body, ctx)
      return parsed && typeof parsed === "object" ? parsed : null
    } catch {
      return null
    }
  }

  try {
    return await run()
  } finally {
    clearTimeout(budgetTimer)
  }

  async function run() {
    // —— 1. 清单来源：按顺序试，第一个列得出模型的胜出（P0-1）——
    const attempts = []
    let list = null
    for (const endpoint of LIST_SOURCES) {
      const res = await call(endpoint.path)
      const parsed = res.ok ? parse(endpoint, res) : null
      const models = parsed && Array.isArray(parsed.models) ? parsed.models : []
      attempts.push({ endpoint, res, models })
      if (models.length) {
        list = { endpoint, models }
        break
      }
      // 要 key 的引擎：后面的清单口只会更没戏，直接停（错误信息说人话）。
      if (res.status === 401 || res.status === 403) break
      // 连接层失败（超时/拒绝）：同一台主机上的其它路径也不会有戏，别再烧预算。
      if (res.status === 0) break
      // 404 / 200 但没有模型：静默试下一个（P0-1）
    }

    const denied = attempts.find(({ res }) => res.status === 401 || res.status === 403)
    if (denied && !list) {
      errors.push(`${base}${denied.endpoint.path} 返回 HTTP ${denied.res.status}：引擎需要 API key（options.apiKey）`)
      return { ...empty, reason: "unauthorized", status: denied.res.status }
    }

    // 连不上（超时/拒绝）就是连不上：第一口就是连接层失败时立刻判 unreachable，
    // 不再把剩下的预算花在同一台主机上的其它口（「获取模型」不能被卡住，与旧行为一致）。
    const firstTry = attempts[0]
    if (!list && firstTry && firstTry.res.status === 0) {
      errors.push(`连不上 ${base}${firstTry.endpoint.path}：${firstTry.res.error}`)
      return { ...empty, reason: "unreachable", status: 0 }
    }

    // —— 2. 事实来源并行（同一个 path 只请求一次）——
    const factResults = await Promise.all(
      FACT_SOURCES.map(async (endpoint) => ({ endpoint, res: await call(endpoint.path) })),
    )

    const cached = list ? [] : cachedRows(cachedModels)
    const modelIds = list ? list.models.map((model) => model.id) : cached.map((row) => row.id)

    // 每个口只解析一次：能力事实与全局 info 都从这一份结果里取。
    const parsedResults = factResults.map(({ endpoint, res }) => {
      const parsed = res.ok ? parse(endpoint, res, modelIds) : null
      if (!res.ok) {
        if (!endpoint.optional) errors.push(`${endpoint.path} 不可用（${why(res)}）`)
      } else if (!parsed && !endpoint.optional) {
        errors.push(`${endpoint.path} 返回的不是 JSON 对象`)
      }
      return { endpoint, res, parsed }
    })

    // —— 3. 能力归属：只按标识匹配（P0-2）——
    const contributions = []
    for (const { endpoint, parsed } of parsedResults) {
      const facts = parsed?.facts && typeof parsed.facts === "object" ? parsed.facts : null
      if (!facts) continue
      const reported = asText(parsed.model)
      if (!reported) {
        // 这个口没报名字：它只描述「当前加载的那个」。清单里只有一个模型时才敢挂
        // （多模型引擎时无从对应，宁可不挂也不张冠李戴）。
        if (modelIds.length === 1) contributions.push({ source: endpoint.id, model: modelIds[0], facts })
      } else {
        const hit = modelIds.filter((id) => sameModel(reported, id))
        if (!hit.length) {
          errors.push(`能力未归属：${endpoint.path} 报的是 ${reported}，模型清单里没有对得上的`)
        }
        for (const id of hit) contributions.push({ source: endpoint.id, model: id, facts })
      }
    }

    // —— 4. 全局事实：方言 / 并发 / 结构化输出 / engine 块 / Prometheus 指标 ——
    const info = mergeFacts(
      parsedResults
        .filter(({ parsed }) => parsed?.info && typeof parsed.info === "object")
        .map(({ endpoint, parsed }) => ({ source: endpoint.id, facts: parsed.info })),
      { accept: (value) => value !== undefined && value !== null && value !== "" },
    )
    const dialects = Array.isArray(info.dialects?.value) ? info.dialects.value : null
    const seats = readSeats(dialects)
    const engine = engineInfo(info.engine?.value)
    const maxConcurrency =
      firstNumber(info.serving?.value) ??
      firstNumber(engine?.batchSlots) ??
      firstNumber(info.totalSlots?.value) ??
      null
    const structuredOutput = readStructuredOutput(info.structuredOutput?.value)
    const metrics = info.metrics?.value ?? null

    // —— 5. 逐字段合并成模型条目 ——
    const rows = list
      ? list.models.map((model) => ({ id: model.id, source: list.endpoint.id, facts: factsOfRow(model) }))
      : cached
    const models = rows.map((row) =>
      buildModel(
        row.id,
        [
          { source: row.source, facts: row.facts },
          ...contributions.filter((entry) => entry.model === row.id),
        ],
        { contextDefault, outputDefault },
      ),
    )

    // —— 6. 清单一个都没拿到：能给出能力就降级，不能才算死 ——
    if (!list) {
      const factsWorked = factResults.some(({ res }) => res.ok)
      if (factsWorked) {
        const tried = attempts
          .map(({ endpoint, res }) => `${endpoint.path} ${res.status || res.error || "失败"}`)
          .join("、")
        errors.push(
          `模型清单口都不可用（${tried}），` +
            (rows.length ? "用缓存里的模型清单 + 新探到的事实" : "也没有缓存，模型表暂时为空"),
        )
        return {
          ok: rows.length > 0,
          reason: "no-list",
          status: 200,
          models,
          seats,
          dialects,
          maxConcurrency,
          structuredOutput,
          engine,
          metrics,
          errors,
        }
      }

      const emptyList = attempts.find(({ res, models: rowsOf }) => res.ok && rowsOf.length === 0)
      if (emptyList) {
        errors.push(`${emptyList.endpoint.path} 没有列出任何模型`)
        return { ...empty, reason: "no-models" }
      }

      // 一个口都不通：连不上或根本没挂这些口，这才是 unreachable。
      const all = [...attempts, ...factResults]
      const dead = all.every(({ res }) => res.status === 0 || res.status === 404)
      if (dead) {
        const down = all.find(({ res }) => res.status === 0)
        errors.push(
          down
            ? `连不上 ${base}${down.endpoint.path}：${down.res.error}`
            : `所有探测口都返回 404（${base} 在，但一个口都没挂）`,
        )
        return { ...empty, reason: "unreachable", status: 0 }
      }
      const bad = all.find(({ res }) => res.status && res.status !== 404)
      const status = bad?.res.status ?? 0
      errors.push(`${base}${bad?.endpoint.path ?? ""} 返回 HTTP ${status || "失败"}`)
      return { ...empty, reason: "http-error", status }
    }

    return {
      ok: true,
      reason: null,
      status: 200,
      models,
      seats,
      dialects,
      maxConcurrency,
      structuredOutput,
      engine,
      metrics,
      errors,
    }
  }
}

/** 上一次成功的结果 → 清单行（清单口全挂时用）：记成 cache 来源，日志里说「缓存」。 */
function cachedRows(cachedModels) {
  const rows = Array.isArray(cachedModels) ? cachedModels : []
  return rows
    .filter((model) => model && typeof model.id === "string" && model.id.trim())
    .map((model) => ({
      id: model.id.trim(),
      source: "cache",
      facts: {
        context: firstNumber(model.context),
        nPredict: asNumber(model.nPredict),
        quant: asText(model.quant) || undefined,
        kv: asText(model.kv) || undefined,
        image: typeof model.image === "boolean" ? model.image : undefined,
        video: typeof model.video === "boolean" ? model.video : undefined,
        tools: typeof model.tools === "boolean" ? model.tools : undefined,
        reasoning: typeof model.reasoning === "boolean" ? model.reasoning : undefined,
        reasoningLevels: Array.isArray(model.reasoningLevels) ? model.reasoningLevels : undefined,
        reasoningRejected: Array.isArray(model.reasoningRejected) ? model.reasoningRejected : undefined,
        loaded: typeof model.loaded === "boolean" ? model.loaded : undefined,
      },
    }))
}

/**
 * 合并一个模型：entries 按 SOURCES 顺序排好 → 字段级先到先得 → 收敛 context/output → 记 _provenance。
 *
 * 两个收敛规则（只有这两个字段不是「先到先得」）：
 *   context = **所有来源里最小的那个**（理由见 facts.mjs 的 pickContext），provenance 记最小值来自谁
 *   output   = min(引擎报的正数 n_predict, options.outputTokens, context)
 *              n_predict 是 -1（不限）或没报 → 用 options.outputTokens（provenance 标 default）
 */
function buildModel(id, entries, { contextDefault, outputDefault }) {
  const ordered = entries
    .filter((entry) => entry && entry.facts)
    .slice()
    .sort((a, b) => priority(a.source) - priority(b.source))
  const merged = mergeFacts(ordered, { accept: isModelFact })

  const picked = pickContext(ordered)
  const context = picked?.value ?? contextDefault

  const nPredict = asNumber(merged.nPredict?.value)
  const reported = typeof nPredict === "number" && nPredict > 0 ? nPredict : undefined

  // 输出上限：三个数取最小。先记下是被谁夹住的，日志里说得清。
  const caps = []
  let output = reported ?? outputDefault
  if (output > outputDefault) {
    output = outputDefault
    caps.push(`≤outputTokens:${outputDefault}`)
  }
  if (context && output > context) {
    output = context
    caps.push(`≤context:${context}`)
  }

  const provenance = {
    // 每个字段都能回答「这个数是哪来的」；探不到的一律 default。
    context: picked?.from ?? "default",
    output: reported ? merged.nPredict.from : "default",
  }
  if (caps.length) provenance.outputCapped = caps.join(" ")
  for (const field of ["quant", "kv", "image", "video", "tools", "reasoning", "reasoningLevels", "loaded"]) {
    if (merged[field]) provenance[field] = merged[field].from
  }

  return {
    id,
    context,
    nPredict,
    output,
    image: merged.image?.value === true,
    // 视频只有 /props 明写 true 才算（openai.mjs 与 /health 都不报视频）。
    video: merged.video?.value === true,
    tools: typeof merged.tools?.value === "boolean" ? merged.tools.value : undefined,
    reasoning: merged.reasoning?.value === true,
    // 推理档位：引擎报的枚举（第 1 优先级，见 models.mjs 的 reasoningLevelsOf）。
    reasoningLevels: Array.isArray(merged.reasoningLevels?.value) ? merged.reasoningLevels.value : undefined,
    reasoningRejected: Array.isArray(merged.reasoningRejected?.value) ? merged.reasoningRejected.value : undefined,
    loaded: typeof merged.loaded?.value === "boolean" ? merged.loaded.value : true,
    // 量化与 kv 类型：量化进模型的 tag（`<quant> · <ctxK>`），kv 只进日志。
    quant: asText(merged.quant?.value),
    kv: asText(merged.kv?.value),
    // 下划线开头：magpie 会当噪声忽略，但日志与测试能读。
    _provenance: provenance,
  }
}
