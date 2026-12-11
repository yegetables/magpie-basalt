// 引擎探测的编排层：并行探测 → 逐字段合并 → 返回与旧版同形状的 discovery。
//
// 加一个引擎 = 在 sources/ 里加一个文件，再把它的 id 放进 SOURCE_ORDER（清单口再加进
// LIST_SOURCES 的 kind:"list" 里）；models.mjs / plugin.mjs 一行都不用改。
//
// 清单来源按顺序试（/v1/models → /api/v0/models → /api/tags），一个都拿不到才算失败：
// /v1/models 只是「之一」，不是硬依赖。
//
// 能力归属只按标识匹配（sameModel）：/props、/v1/status、/health 描述的都是「当前加载的那个」，
// 名字对得上才挂，对不上就不挂。

import { PROBE_BUDGET_MS, PROBE_TIMEOUT_MS, anySignal, fetchBody } from "./http.mjs"
import {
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

/**
 * 来源顺序 = 字段优先级（先到先得）。改这个数组就是改优先级，任何 parse 都不用动。
 * 上下文这条链就藏在这里。
 */
export const SOURCE_ORDER = [
  "llamacpp-props", //    /props：上下文、n_predict、视觉/视频、工具、推理声明
  "basalt-status", //     /v1/status：context.native、方言、并发
  "llamacpp-health", //   /health：max_context、图片、是否加载
  "openai-models", //     清单字段（meta.n_ctx / max_model_len / max_context_length）
  "lmstudio-models", //   清单字段（max_context_length / quantization）
  "ollama-tags", //       清单字段（details.quantization / parameter_size）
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
 * @param {object} opts apiKey / timeoutMs / budgetMs / logger / signal
 *
 * @returns {{
 *   ok: boolean,
 *   reason: null|"empty-base"|"unreachable"|"unauthorized"|"http-error"|"no-models",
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
    metrics: null,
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
    // —— 1. 清单来源：按顺序试，第一个列得出模型的胜出（/v1/models 不再是硬依赖）——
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
      // 404 / 200 但没有模型：静默试下一个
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

    const modelIds = list ? list.models.map((model) => model.id) : []

    // —— 3. 能力归属：只按标识匹配 ——
    const contributions = []
    for (const { source, res } of factResults) {
      if (!res.ok) {
        if (!source.optional) errors.push(`${source.path} 不可用（${why(res)}）`)
        continue
      }
      const parsed = parse(source, res, modelIds)
      if (!parsed) {
        if (!source.optional) errors.push(`${source.path} 返回的不是 JSON 对象`)
        continue
      }
      const facts = parsed.facts && typeof parsed.facts === "object" ? parsed.facts : null
      if (!facts) continue
      const reported = asText(parsed.model)
      // 只按标识匹配（P0-2）。唯一的宽松情形：清单里只有一个模型、而且这个口没报名字
      // —— 那时它描述「当前加载的那个」也只能是这一个，不敢再多给。
      if (!reported) {
        if (modelIds.length === 1) contributions.push({ source: source.id, model: modelIds[0], facts })
        continue
      }
      const hit = modelIds.filter((id) => sameModel(reported, id))
      if (!hit.length) {
        errors.push(`能力未归属：${source.path} 报的是 ${reported}，模型清单里没有对得上的`)
      }
      for (const id of hit) contributions.push({ source: source.id, model: id, facts })
    }

    // —— 4. 全局事实：方言 / 并发 / 结构化输出 / engine 块 / Prometheus 指标 ——
    const info = mergeFacts(
      factResults
        .filter(({ res }) => res.ok)
        .map(({ source, res }) => ({ source: source.id, facts: parse(source, res, modelIds)?.info })),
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
    const models = (list ? list.models : []).map((row) =>
      buildModel(
        row.id,
        [
          { source: list.source.id, facts: factsOfRow(row) },
          ...contributions.filter((entry) => entry.model === row.id),
        ],
      ),
    )

    if (!list) {
      const emptyList = attempts.find(({ res, models: rowsOf }) => res.ok && rowsOf.length === 0)
      if (emptyList) {
        errors.push(`${emptyList.source.path} 没有列出任何模型`)
        return { ...empty, reason: "no-models" }
      }
      const bad =
        [...attempts, ...factResults].find(({ res }) => res.status && res.status !== 404) ??
        attempts.find(({ res }) => res.status === 404)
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

/** 合并一个模型：entries 按 SOURCE_ORDER 排好 → 字段级先到先得。 */
function buildModel(id, entries) {
  const ordered = entries
    .filter((entry) => entry && entry.facts)
    .slice()
    .sort((a, b) => priority(a.source) - priority(b.source))
  const merged = mergeFacts(ordered)

  return {
    id,
    context: firstNumber(merged.context?.value),
    // 正数才认：-1 表示不限，交给 models.mjs 回落到 options.outputTokens。
    nPredict: firstNumber(merged.nPredict?.value),
    image: merged.image?.value === true,
    video: merged.video?.value === true,
    tools: typeof merged.tools?.value === "boolean" ? merged.tools.value : undefined,
    reasoning: merged.reasoning?.value === true,
    loaded: typeof merged.loaded?.value === "boolean" ? merged.loaded.value : true,
    // 量化与 kv 类型：量化进模型的 tag（`<quant> · <ctxK>`），kv 只进日志与 README 能力表。
    quant: asText(merged.quant?.value),
    kv: asText(merged.kv?.value),
  }
}
