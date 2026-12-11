// Ollama 的两个原生口（空壳：形状照官方 API 抄，真机未验）。
//
//   GET /api/tags → { models: [{ name, model, details: { parameter_size, quantization } }] }
//   GET /api/ps   → { models: [{ name, model, size, expires_at, ... }] }（真机新版还有 context_length）
//
// /api/tags 只在 /v1/models 拿不到清单时才试；/api/ps 只在清单来自 Ollama 时才探
// （别的引擎上打这一口纯属噪声）。404 一律静默跳过。

import { asText, firstNumber } from "../facts.mjs"

const tags = {
  id: "ollama-tags",
  kind: "list",
  path: "/api/tags",
  accept: "json",
  optional: true,
  parse(body) {
    const rows = Array.isArray(body?.models) ? body.models : []
    return {
      models: rows
        .map((row) => {
          const id = asText(row?.name) || asText(row?.model)
          if (!id) return null
          return {
            id,
            // 真实 Ollama 的字段名是 quantization_level，旧文档/第三方实现写 quantization，两个都认。
            quant: asText(row?.details?.quantization) || asText(row?.details?.quantization_level),
            parameters: asText(row?.details?.parameter_size),
          }
        })
        .filter(Boolean),
    }
  },
}

const ps = {
  id: "ollama-ps",
  kind: "facts",
  path: "/api/ps",
  accept: "json",
  optional: true,
  parse(body) {
    const rows = (Array.isArray(body?.models) ? body.models : []).filter(
      (row) => row && (asText(row.model) || asText(row.name)),
    )
    // 只有刚好一个模型驻留时才敢说「我描述的是它」；多模型驻留就不挂能力。
    if (rows.length !== 1) return {}
    const row = rows[0]
    return {
      model: asText(row.model) || asText(row.name),
      facts: {
        loaded: true,
        context: firstNumber(row.context_length, row.context),
      },
    }
  },
}

export const sources = [tags, ps]
