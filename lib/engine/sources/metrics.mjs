// 来源 3/4：GET /metrics —— 同一个口，两种形状，自动判别。
//
//   JSON（Basalt）：{ engine: { quant, kv, max_context, expert_slots, expert_total, ... },
//                     hardware: { gpus: [...] }, requests: [...] }
//   Prometheus 文本（llama.cpp / vLLM）：`llamacpp:kv_cache_usage_ratio 0.31`
//
// 判别只看「响应体解析出来是不是对象」，不看 content-type（引擎常写错）。
// 这一口是纯补充口：404、两种形状都不是、或什么有用字段都没有 → 贡献空对象，静默跳过，不计入 errors。
//
// 文本形状里，量化/专家驻留这些「描述性字段」没有统一的序列名，所以**只认 label、不猜序列名**：
// 引擎自己在 label 里写了 quant / kv / expert_slots 就取，没写就没有（绝不编一个 NVFP4 出来）。

import { asNumber, asText, firstNumber } from "../facts.mjs"

/** Prometheus 文本白名单：只认这些 gauge，避免把几千行引擎指标全塞进日志。 */
export const WHITELIST = [
  "llamacpp:kv_cache_usage_ratio",
  "llamacpp:tokens_predicted_total",
  "vllm:gpu_cache_usage_perc",
  "vllm:num_requests_running",
  "process_resident_memory_bytes",
]

/** 文本形状里允许从 label 取的事实（名字照 facts.mjs 的标准名 / Basalt engine 块的名字）。 */
export const LABEL_FACTS = [
  "model",
  "quant",
  "kv",
  "max_context",
  "version",
  "expert_slots",
  "expert_total",
  "batch_slots",
]

const LINE = /^([A-Za-z_:][A-Za-z0-9_:]*)(?:\{[^}]*\})?\s+(\S+)(?:\s+\S+)?$/
const LABELS = /\{([^}]*)\}/
const LABEL_ITEM = /([A-Za-z_][A-Za-z0-9_]*)\s*=\s*"((?:[^"\\]|\\.)*)"/g

/**
 * 按行解析 `name{labels} value`，只留白名单里的名字。
 * 注释（#）、空行、格式错乱的行一律跳过；`NaN` / `+Inf` 这类值也跳过（不是可用数字）。
 */
export function parsePrometheus(text, names = WHITELIST) {
  const allow = new Set(names)
  const out = {}
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith("#")) continue
    const match = LINE.exec(line)
    if (!match) continue
    const [, name, rawValue] = match
    if (!allow.has(name)) continue
    const value = Number(rawValue)
    if (!Number.isFinite(value)) continue
    // 同名多标签序列时取最后一条：白名单里的都是 gauge，数值同源。
    out[name] = value
  }
  return out
}

/**
 * 从 label 里取描述性事实（quant / kv / expert_slots / …）：
 *   有的引擎把模型信息塞进一条 info 序列，例如
 *   `llamacpp:model_info{model="qwen4-35b-a3b",quant="NVFP4",kv="nvfp4",expert_slots="5682"} 1`
 * 序列名各家不一样，所以这里**只认 label 名**，同名字段取第一次出现的值。
 * 数字能转就转成数字（expert_slots 这种要参与计算）。
 */
export function parseLabels(text, names = LABEL_FACTS) {
  const allow = new Set(names)
  const out = {}
  for (const raw of String(text ?? "").split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith("#")) continue
    const block = LABELS.exec(line)
    if (!block) continue
    for (const [, key, rawValue] of block[1].matchAll(LABEL_ITEM)) {
      if (!allow.has(key) || key in out) continue
      const value = rawValue.replace(/\\(.)/g, "$1").trim()
      if (!value) continue
      const numeric = Number(value)
      out[key] = Number.isFinite(numeric) ? numeric : value
    }
  }
  return out
}

/** JSON 形状（Basalt）：engine 块 → 模型事实 + 全局 engine 块（日志用）。 */
function fromJson(body) {
  const block = body?.engine
  if (!block || typeof block !== "object") return {}
  return {
    model: asText(block.model),
    facts: {
      context: firstNumber(block.max_context),
      quant: asText(block.quant),
      kv: asText(block.kv),
    },
    info: { engine: block },
  }
}

/** 文本形状（Prometheus）：白名单 gauge 进 info.metrics，label 里的描述性字段进事实与 engine 块。 */
function fromText(text) {
  const gauges = parsePrometheus(text)
  const labels = parseLabels(text)
  const facts = {}
  if (labels.quant) facts.quant = labels.quant
  if (labels.kv) facts.kv = labels.kv
  if (firstNumber(labels.max_context)) facts.context = firstNumber(labels.max_context)

  const engine = {}
  for (const key of ["version", "quant", "kv", "max_context", "expert_slots", "expert_total", "batch_slots"]) {
    if (labels[key] !== undefined) engine[key] = labels[key]
  }
  const info = {}
  if (Object.keys(engine).length) info.engine = engine
  if (Object.keys(gauges).length) info.metrics = gauges
  const parsed = {}
  if (labels.model) parsed.model = String(labels.model)
  if (Object.keys(facts).length) parsed.facts = facts
  if (Object.keys(info).length) parsed.info = info
  return parsed
}

export const source = {
  id: "metrics",
  kind: "facts",
  endpoints: [
    {
      id: "metrics",
      path: "/metrics",
      // auto：JSON 与 Prometheus 文本都收，parse 自己看形状（见文件头）。
      accept: "auto",
      optional: true,
      parse(body, ctx) {
        return body && typeof body === "object" ? fromJson(body) : fromText(ctx?.text)
      },
    },
  ],
}

export const sources = [source]

/** 专家驻留 / 词表大小这类数字（日志与用量卡用）：从 engine 块里读，缺的给 null。 */
export function numbersOf(engine) {
  if (!engine || typeof engine !== "object") return {}
  return {
    expertSlots: asNumber(engine.expert_slots),
    expertTotal: asNumber(engine.expert_total),
    batchSlots: asNumber(engine.batch_slots),
  }
}
