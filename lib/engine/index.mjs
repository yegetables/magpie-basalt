// 引擎探测的编排层：并行探测 → 逐字段合并 → 返回与旧版同形状的 discovery。
//
// 加一个引擎 = 在 sources/ 里加一个文件，再把它的 id 放进 SOURCE_ORDER（清单口再加进
// LIST_SOURCES 的 kind:"list" 里）；models.mjs / plugin.mjs 一行都不用改。
//
// 三件事都在这里，且只在这里：
//   1. 清单来源按顺序试（/v1/models → /api/v0/models → /api/tags），一个都拿不到但能力口通了
//      → reason:"no-list"，拿缓存清单 + 新事实拼（模型不会因为引擎少挂一个口就消失）
//   2. 能力归属：只按标识匹配（sameModel），匹配不上就不挂，并记一条 errors
//   3. 逐字段合并（mergeFacts）：SOURCE_ORDER 决定优先级，每个字段记下来源

import { PROBE_BUDGET_MS, PROBE_TIMEOUT_MS, anySignal, fetchBody } from "./http.mjs"
import {
  asNumber,
  asText,
  engineInfo,
  firstNumber,
  mergeFacts,
  readSeats,
  readStructuredOutput,
  sameModel,
} from "./facts.mjs"
import { sources as openaiSources } from "./sources/openai.mjs"
import { sources as llamacppSources } from "./sources/llamacpp.mjs"
import { sources as basaltSources } from "./sources/basalt.mjs"
import { sources as prometheusSources } from "./sources/prometheus.mjs"
import { sources as lmstudioSources } from "./sources/lmstudio.mjs"
import { sources as ollamaSources } from "./sources/ollama.mjs"

/** 输出上限：引擎报的 n_predict 超过它就按它收（-1 = 不限也按默认值）。 */
export const OUTPUT_CAP = 16384

/**
 * 来源顺序 = 字段优先级（先到先得）。改这个数组就是改优先级，任何 parse 都不用动。
 *
 * 上下文这条链就藏在这里：清单字段 → /props → /v1/status → /health → /metrics → 默认。
 * 清单来源排在最前，所以「清单里自己报的 max_model_len / meta.n_ctx」永远最可信。
 */
export const SOURCE_ORDER = [
  "openai-models", //     清单字段（meta.n_ctx / max_model_len / max_context_length）
  "lmstudio-models", //   清单字段（max_context_length / quantization）
  "ollama-tags", //       清单字段（details.quantization / parameter_size）
  "llamacpp-props", //    /props：上下文、n_predict、视觉/视频、工具、推理声明
  "basalt-status", //     /v1/status：context.native、方言、并发
  "llamacpp-health", //   /health：max_context、图片、是否加载
  "ollama-ps", //         /api/ps：驻留模型
  "basalt-metrics", //    /metrics（JSON）：max_context、quant、kv
  "prometheus-metrics", // /metrics（文本）：白名单 gauge
]

const REGISTRY = [
  ...openaiSources,
  ...lmstudioSources,
  ...llamacppSources,
  ...basaltSources,
  ...ollamaSources,
  ...prometheusSources,
]

const BY_ID = new Map(REGISTRY.map((source) => [source.id, source]))
const PRIORITY = new Map(SOURCE_ORDER.map((id, index) => [id, index]))

export const LIST_SOURCES = SOURCE_ORDER.map((id) => BY_ID.get(id)).filter(
  (source) => source && source.kind === "list",
)
export const FACT_SOURCES = SOURCE_ORDER.map((id) => BY_ID.get(id)).filter(
  (source) => source && source.kind === "facts",
)

const noop = () => {}

/** 来源 id → 人看的路径（日志里说「来源 /v1/status」比说 id 清楚）。 */
export function sourcePath(id) {
  const source = BY_ID.get(id)
  return source ? source.path : id
}

const priority = (id) => (PRIORITY.has(id) ? PRIORITY.get(id) : SOURCE_ORDER.length + 1)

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
  const outputDefault = firstNumber(defaults.outputTokens) ?? OUTPUT_CAP

  // 总预算：到点把还没回来的口全部 abort，剩下的按失败算（列模型不会因此卡住）。
  const deadline = Date.now() + Math.max(200, budgetMs)
  const budget = new AbortController()
  const budgetTimer = setTimeout(() => budget.abort(), Math.max(200, budgetMs))
  budgetTimer.unref?.()
  const combined = anySignal([signal, budget.signal])
  const left = () => Math.max(200, deadline - Date.now())

  // 同一个 path 只请求一次：/metrics 既是 Basalt 的 JSON 口也是 Prometheus 文本口，两个来源共用一份响应。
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
  const parse = (source, res, listRows = []) => {
    try {
      const input = source.accept === "text" ? res.text : res.body
      if (source.accept === "text") {
        if (typeof input !== "string") return null
      } else if (!input || typeof input !== "object") {
        return null
      }
      const parsed = source.parse(input, { base, apiKey, listRows })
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
    for (const source of LIST_SOURCES) {
      const res = await call(source.path)
      const parsed = res.ok ? parse(source, res) : null
      const models = parsed && Array.isArray(parsed.models) ? parsed.models : []
      attempts.push({ source, res, models })
      if (models.length) {
        list = { source, models }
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
      errors.push(`${base}${denied.source.path} 返回 HTTP ${denied.res.status}：引擎需要 API key（options.apiKey）`)
      return { ...empty, reason: "unauthorized", status: denied.res.status }
    }

    // 连不上（超时/拒绝）就是连不上：第一口就是连接层失败时立刻判 unreachable，
    // 不再把剩下的预算花在同一台主机上的其它口（「获取模型」不能被卡住，与旧行为一致）。
    const firstTry = attempts[0]
    if (!list && firstTry && firstTry.res.status === 0) {
      errors.push(`连不上 ${base}${firstTry.source.path}：${firstTry.res.error}`)
      return { ...empty, reason: "unreachable", status: 0 }
    }

    // —— 2. 事实来源并行（/metrics 只请求一次）——
    const factResults = await Promise.all(
      factSourcesFor(list).map(async (source) => ({ source, res: await call(source.path) })),
    )

    const cached = list ? [] : cachedRows(cachedModels)
    const modelIds = list ? list.models.map((model) => model.id) : cached.map((row) => row.id)

    // 每个口只解析一次：能力事实与全局 info 都从这一份结果里取。
    const parsedResults = factResults.map(({ source, res }) => {
      const parsed = res.ok ? parse(source, res, modelIds) : null
      if (!res.ok) {
        if (!source.optional) errors.push(`${source.path} 不可用（${why(res)}）`)
      } else if (!parsed && !source.optional) {
        errors.push(`${source.path} 返回的不是 JSON 对象`)
      }
      return { source, res, parsed }
    })

    // —— 3. 能力归属：只按标识匹配（P0-2）——
    const contributions = []
    for (const { source, parsed } of parsedResults) {
      const facts = parsed?.facts && typeof parsed.facts === "object" ? parsed.facts : null
      if (!facts) continue
      const reported = asText(parsed.model)
      if (!reported) {
        // 这个口没报名字：它只描述「当前加载的那个」。清单里只有一个模型时才敢挂
        // （多模型引擎时无从对应，宁可不挂也不张冠李戴）。
        if (modelIds.length === 1) contributions.push({ source: source.id, model: modelIds[0], facts })
      } else {
        const hit = modelIds.filter((id) => sameModel(reported, id))
        if (!hit.length) {
          errors.push(`能力未归属：${source.path} 报的是 ${reported}，模型清单里没有对得上的`)
        }
        for (const id of hit) contributions.push({ source: source.id, model: id, facts })
      }
    }

    // —— 4. 全局事实：方言 / 并发 / 结构化输出 / engine 块 / Prometheus 指标 ——
    const info = mergeFacts(
      parsedResults
        .filter(({ parsed }) => parsed?.info && typeof parsed.info === "object")
        .map(({ source, parsed }) => ({ source: source.id, facts: parsed.info })),
      { accept: (value) => value !== undefined && value !== null && value !== "" },
    )
    const seats = readSeats(info.dialects?.value)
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
      ? list.models.map((model) => ({ id: model.id, source: list.source.id, facts: factsOfRow(model) }))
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
        const tried = attempts.map(({ source, res }) => `${source.path} ${res.status || res.error || "失败"}`).join("、")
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
          maxConcurrency,
          structuredOutput,
          engine,
          metrics,
          errors,
        }
      }

      const emptyList = attempts.find(({ res, models: rowsOf }) => res.ok && rowsOf.length === 0)
      if (emptyList) {
        errors.push(`${emptyList.source.path} 没有列出任何模型`)
        return { ...empty, reason: "no-models" }
      }

      // 一个口都不通：连不上或根本没挂这些口，这才是 unreachable。
      const all = [...attempts, ...factResults]
      const dead = all.every(({ res }) => res.status === 0 || res.status === 404)
      if (dead) {
        const down = all.find(({ res }) => res.status === 0)
        errors.push(
          down
            ? `连不上 ${base}${down.source.path}：${down.res.error}`
            : `所有探测口都返回 404（${base} 在，但一个口都没挂）`,
        )
        return { ...empty, reason: "unreachable", status: 0 }
      }
      const bad = all.find(({ res }) => res.status && res.status !== 404)
      const status = bad?.res.status ?? 0
      errors.push(`${base}${bad?.source.path ?? ""} 返回 HTTP ${status || "失败"}`)
      return { ...empty, reason: "http-error", status }
    }

    return {
      ok: true,
      reason: null,
      status: 200,
      models,
      seats,
      maxConcurrency,
      structuredOutput,
      engine,
      metrics,
      errors,
    }
  }
}

/**
 * 这次要探哪些事实口。
 * /api/ps 只在清单来自 Ollama 时才探：别的引擎上打这一口纯属噪声。
 */
function factSourcesFor(list) {
  const ollama = list?.source?.id === "ollama-tags"
  return FACT_SOURCES.filter((source) => ollama || source.id !== "ollama-ps")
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
        loaded: typeof model.loaded === "boolean" ? model.loaded : undefined,
      },
    }))
}

/**
 * 合并一个模型：entries 按 SOURCE_ORDER 排好 → 字段级先到先得 → 收敛 context/output → 记 _provenance。
 *
 * output 的规则（P0-3）：
 *   - 引擎报正数 n_predict → 用它，但不超过 16384（OUTPUT_CAP）
 *   - n_predict = -1（不限）或没报 → 用默认值，provenance 标 default
 *   - 最后再夹一道：output ≤ context
 */
function buildModel(id, entries, { contextDefault, outputDefault }) {
  const ordered = entries
    .filter((entry) => entry && entry.facts)
    .slice()
    .sort((a, b) => priority(a.source) - priority(b.source))
  const merged = mergeFacts(ordered)

  const context = firstNumber(merged.context?.value) ?? contextDefault
  const nPredict = asNumber(merged.nPredict?.value)
  const reported = typeof nPredict === "number" && nPredict > 0 ? Math.min(nPredict, OUTPUT_CAP) : undefined
  let output = reported ?? outputDefault
  if (firstNumber(output) && firstNumber(context)) output = Math.min(output, context)

  const provenance = {
    // 每个字段都能回答「这个数是哪来的」；探不到的一律 default。
    context: merged.context ? merged.context.from : "default",
    output: reported ? merged.nPredict.from : "default",
  }
  for (const field of ["quant", "kv", "image", "video", "tools", "reasoning", "loaded"]) {
    if (merged[field]) provenance[field] = merged[field].from
  }

  return {
    id,
    context,
    nPredict,
    output,
    image: merged.image?.value === true,
    video: merged.video?.value === true,
    tools: typeof merged.tools?.value === "boolean" ? merged.tools.value : undefined,
    reasoning: merged.reasoning?.value === true,
    loaded: typeof merged.loaded?.value === "boolean" ? merged.loaded.value : true,
    // 量化与 kv 类型：量化进模型的 tag（`<quant> · <ctxK>`），kv 只进日志与 README 能力表。
    quant: asText(merged.quant?.value),
    kv: asText(merged.kv?.value),
    // 下划线开头：magpie 会当噪声忽略，但日志与测试能读。
    _provenance: provenance,
  }
}
