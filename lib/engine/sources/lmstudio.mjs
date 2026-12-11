// LM Studio 原生清单口（空壳：形状照官方 REST 抄，真机未验）。
//
//   GET /api/v0/models → { data: [{ id, type, state, max_context_length, quantization, capabilities[] }] }
//
// 只在 /v1/models 拿不到清单时才试；404 静默跳过，不计入 errors。

import { asText, firstNumber } from "../facts.mjs"

export const source = {
  id: "lmstudio-models",
  kind: "list",
  path: "/api/v0/models",
  accept: "json",
  optional: true,
  parse(body) {
    const rows = Array.isArray(body?.data) ? body.data : []
    return {
      models: rows
        .filter((row) => row && typeof row.id === "string" && row.id.trim())
        .map((row) => {
          const caps = Array.isArray(row.capabilities) ? row.capabilities : []
          return {
            id: row.id.trim(),
            context: firstNumber(row.max_context_length),
            quant: asText(row.quantization),
            // state: "loaded" | "not-loaded"：只说自己知道的那个，没报就不填。
            loaded: typeof row.state === "string" ? row.state.toLowerCase() === "loaded" : undefined,
            image: caps.includes("vision") ? true : undefined,
            tools: caps.includes("tool_use") ? true : undefined,
          }
        }),
    }
  },
}

export const sources = [source]
