// Prometheus 文本 /metrics：vLLM、llama.cpp 都是这个格式（`vllm:gpu_cache_usage_perc 0.42`）。
//
// 只取白名单里的 gauge：解析不出任何白名单键 → 贡献空对象（等于没探到），不报错。
// 这些指标 magpie 的模型形状里没有对应字段，只进 discovery.metrics 与日志。

/** 白名单：只认这些名字，避免把几千行引擎指标全塞进日志。 */
export const WHITELIST = [
  "llamacpp:kv_cache_usage_ratio",
  "llamacpp:tokens_predicted_total",
  "vllm:gpu_cache_usage_perc",
  "vllm:num_requests_running",
  "process_resident_memory_bytes",
]

const LINE = /^([A-Za-z_:][A-Za-z0-9_:]*)(?:\{[^}]*\})?\s+(\S+)(?:\s+\S+)?$/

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

export const source = {
  id: "prometheus-metrics",
  kind: "facts",
  path: "/metrics",
  accept: "text",
  optional: true,
  parse(text) {
    const metrics = parsePrometheus(text)
    return Object.keys(metrics).length ? { info: { metrics } } : {}
  },
}

export const sources = [source]
