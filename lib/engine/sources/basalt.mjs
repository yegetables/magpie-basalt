// Basalt 的两个口：/v1/status（状态 + 方言 + 并发）与 /metrics（JSON，量化 / kv / 上下文）。
//
// /metrics 是纯补充口：404、返回 Prometheus 文本或别的形状都静默跳过，不计入 errors。

import { asText, firstNumber } from "../facts.mjs"

const status = {
  id: "basalt-status",
  kind: "facts",
  path: "/v1/status",
  accept: "json",
  parse(body) {
    return {
      model: asText(body?.model),
      facts: { context: firstNumber(body?.context?.native) },
      // 全局事实：方言（决定座位）、并发槽位、结构化输出。
      info: {
        dialects: Array.isArray(body?.dialects)
          ? body.dialects.filter((item) => typeof item === "string")
          : undefined,
        serving: firstNumber(body?.concurrency?.serving),
        structuredOutput:
          body?.structured_output && typeof body.structured_output === "object"
            ? body.structured_output
            : undefined,
      },
    }
  },
}

const metrics = {
  id: "basalt-metrics",
  kind: "facts",
  path: "/metrics",
  accept: "json",
  optional: true,
  parse(body) {
    const block = body?.engine
    if (!block || typeof block !== "object") return {}
    return {
      model: asText(block.model),
      facts: {
        context: firstNumber(block.max_context),
        quant: asText(block.quant),
        kv: asText(block.kv),
      },
      // engine 块原样交给 index：日志能力表与 batch_slots 都从这里来。
      info: { engine: block },
    }
  },
}

export const sources = [status, metrics]
