// 归一化事实 + 合并规则。
//
// 全插件只有三处「口径」，都在这一个文件里：
//   sameModel(a, b)   两个标识是不是同一个模型（能力归属，P0-2 的唯一判据）
//   mergeFacts(...)   字段级合并：先到先得，每个字段记下是谁给的（优先级，P0-3 的唯一判据）
//   pickContext(...)  上下文取所有来源里的最小值（唯一不按「先到先得」的字段，理由见该函数）
//
// 来源顺序写在 engine/index.mjs 的 SOURCES 里：改顺序 = 改优先级，任何一个 parse 都不用动。
//
// 事实的形状（每个来源只报自己知道的，不关心别人）：
//   { model: "<它描述的那个模型>", facts: { context, nPredict, image, video, tools,
//     reasoning, reasoningLevels, reasoningRejected, quant, kv, loaded } }
// 全局事实（整个引擎共用，不挂到某个模型上）放在 info 里：
//   { dialects, serving, totalSlots, engine, structuredOutput, metrics }

import { SEAT_DIALECT } from "../options.mjs"

/** 收成干净的字符串；非字符串一律当没有。 */
export function asText(value) {
  return typeof value === "string" ? value.trim() : ""
}

/** 第一个「有限且为正」的数：探测里的所有上限/槽位都用它（0 与负数等于没报）。 */
export function firstNumber(...values) {
  for (const value of values) {
    const n = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""))
    if (Number.isFinite(n) && n > 0) return n
  }
  return undefined
}

/** 允许 0 与负数（n_predict = -1 表示不限），只要求是有限数。 */
export function asNumber(value) {
  const n = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""))
  return Number.isFinite(n) ? n : undefined
}

export function firstBoolean(...values) {
  for (const value of values) if (typeof value === "boolean") return value
  return undefined
}

/** 清单行里的输入模态（OpenAI 形状的 architecture.input_modalities）。 */
export function inputModalities(row) {
  const list = row?.architecture?.input_modalities
  return Array.isArray(list) ? list.filter((item) => typeof item === "string") : []
}

/**
 * 清单行自报的「已加载」：status 优先，其次 asleep；两样都没报就返回 undefined，
 * 让 /health 的 loaded 接手（口径与旧实现一致）。
 */
export function loadedOf(row) {
  const state = row?.status
  if (state && typeof state === "object" && typeof state.value === "string") {
    return state.value.toLowerCase() === "loaded"
  }
  if (typeof state === "string") return state.toLowerCase() === "loaded"
  if (typeof row?.asleep === "boolean") return !row.asleep
  return undefined
}

/**
 * 标识的 basename：去掉路径（/ 与 \ 都切）和像扩展名的那一截。
 *   D:\models\x\Qwen4-35B.basalt → Qwen4-35B
 * 只剥「点后面是 1~8 位字母数字」的尾巴：`llama3.2:3b` 里的 `2:3b` 含冒号，不会被误收成 `llama3`。
 */
export function modelBasename(value) {
  const text = asText(value)
  if (!text) return ""
  const file = text.split(/[\\/]/).pop() || ""
  return file.replace(/\.[A-Za-z0-9]{1,8}$/, "")
}

/**
 * 两个标识是不是同一个模型。四层，从严到宽：
 *   1. 全等
 *   2. 忽略大小写全等
 *   3. 去掉路径与扩展名后的 basename 全等（D:\models\x\Qwen4-35B.basalt ↔ qwen4-35b）
 *   4. 都不中 → false（宁可不挂能力，也不猜）
 */
export function sameModel(a, b) {
  const left = asText(a)
  const right = asText(b)
  if (!left || !right) return false
  if (left === right) return true
  if (left.toLowerCase() === right.toLowerCase()) return true
  const l = modelBasename(left).toLowerCase()
  const r = modelBasename(right).toLowerCase()
  return Boolean(l) && l === r
}

/** 一个值算不算「一条事实」：null/undefined/空串/NaN 都不算（等于没说）。 */
function isScalarFact(value) {
  if (value === null || value === undefined) return false
  if (typeof value === "string") return value.trim() !== ""
  if (typeof value === "number") return Number.isFinite(value)
  if (typeof value === "boolean") return true
  return false
}

/**
 * 模型事实里唯一的非标量：引擎报的推理档位枚举（字符串数组）。
 * 模型事实默认只收标量；/props 的 reasoning_effort_levels 是数组，所以合并时要放宽这一档。
 */
export function isModelFact(value) {
  if (isScalarFact(value)) return true
  return Array.isArray(value) && value.some((item) => isScalarFact(item))
}

/**
 * 上下文：**取所有来源报的容量里最小的那个**（唯一不按「先到先得」的字段）。
 *
 * 每个口报的都是某种「容量」，但它们不是同一个口径：
 *   /v1/models meta.n_ctx            模型训练上限，或服务端配置
 *   /props default_generation_settings.n_ctx   llama.cpp --parallel N 下的**单槽**上限（一次请求真能用）
 *   /health max_context              常见是训练上限
 * 一次请求实际能用的 = 这些里最小的那个。取 min 不必吵「谁更权威」，而且对 magpie 更安全：
 * 它拿这个数字做压缩/裁剪决策，取大值会让请求越过引擎的上下文上限被 400。
 *
 * 打平时按「谁的口径最接近一次请求的实际容量」排：
 *   /props（单槽）> /v1/status（引擎自述）> /health > /v1/models（可能是训练上限）> /metrics > 缓存
 */
export const CONTEXT_TIE_ORDER = [
  "llamacpp-props",
  "basalt-status",
  "llamacpp-health",
  "openai-models",
  "metrics",
  "cache",
]

/**
 * @param {Array<{source: string, facts?: {context?: number}}>} entries
 * @returns {{value: number, from: string}|null} 最小值 + 它来自哪个来源
 */
export function pickContext(entries) {
  const candidates = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const value = Number(entry?.facts?.context)
    if (!Number.isFinite(value) || value <= 0) continue
    candidates.push({ value, from: asText(entry.source) })
  }
  if (!candidates.length) return null
  const min = Math.min(...candidates.map((item) => item.value))
  const rank = (id) => {
    const index = CONTEXT_TIE_ORDER.indexOf(id)
    return index === -1 ? CONTEXT_TIE_ORDER.length : index
  }
  const tied = candidates.filter((item) => item.value === min).sort((a, b) => rank(a.from) - rank(b.from))
  return tied[0]
}

/**
 * 字段级合并：entries 的顺序就是优先级，第一个非空值胜出，并记下来源。
 *
 *   mergeFacts([{ source: "basalt-status", facts: { context: 262144 } },
 *               { source: "llamacpp-props", facts: { context: 8192 } }])
 *   → { context: { value: 262144, from: "basalt-status" } }
 *
 * accept 决定「什么样的值算事实」：模型事实只收标量；全局 info 允许对象/数组（engine 块、dialects）。
 */
export function mergeFacts(entries, { accept = isScalarFact } = {}) {
  const merged = {}
  for (const entry of Array.isArray(entries) ? entries : []) {
    const source = asText(entry?.source)
    const facts = entry?.facts
    if (!source || !facts || typeof facts !== "object") continue
    for (const [field, value] of Object.entries(facts)) {
      if (Object.prototype.hasOwnProperty.call(merged, field)) continue
      if (!accept(value)) continue
      merged[field] = { value, from: source }
    }
  }
  return merged
}

/**
 * /v1/status 的 dialects → 三个协议座位。
 * 引擎一个 dialects 都不报（老引擎 / 该口没挂）→ 按「三种都支持」处理（旧行为）。
 */
export function readSeats(dialects) {
  const list = Array.isArray(dialects) ? dialects.filter((item) => typeof item === "string") : []
  const normalized = list.map((item) => item.replace(/\/+$/, ""))
  if (!normalized.length) return { chat: true, messages: true, responses: true }
  return {
    chat: normalized.includes(SEAT_DIALECT.chat),
    messages: normalized.includes(SEAT_DIALECT.messages),
    responses: normalized.includes(SEAT_DIALECT.responses),
  }
}

/** /v1/status 的 structured_output → 插件认识的形状；没报就是 null。 */
export function readStructuredOutput(block) {
  const formats = Array.isArray(block?.formats) ? block.formats : []
  if (!formats.length) return null
  return { formats, constrainedDecoding: block?.constrained_decoding === true }
}

/**
 * /metrics 的 engine 块 → 插件认识的字段（形状不同就整块当没有）。
 * 这些能力 magpie 的模型形状里没有对应字段，只进日志与 README 能力表。
 */
export function engineInfo(block) {
  if (!block || typeof block !== "object") return null
  const num = (value) => (Number.isFinite(Number(value)) ? Number(value) : null)
  return {
    model: asText(block.model),
    version: asText(block.version),
    quant: asText(block.quant),
    kv: asText(block.kv),
    maxContext: num(block.max_context),
    elasticKvCeiling: num(block.elastic_kv_ceiling),
    // 词表大小：报得出来就说明引擎能收 logit_bias。
    logitBias: num(block.logit_bias),
    spec: num(block.spec),
    mtpMax: num(block.mtp_max),
    batchSlots: num(block.batch_slots),
    expertSlots: num(block.expert_slots),
    expertTotal: num(block.expert_total),
    vramFreeMib: num(block.vram_free_mib),
  }
}
