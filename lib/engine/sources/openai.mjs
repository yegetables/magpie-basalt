// 来源 1/4：OpenAI 兼容的清单口 GET /v1/models（所有引擎的第一选择）。
//
// 它同时是事实来源：清单行里的上下文、模态、加载状态就是「引擎清单字段」这一级。
// llama.cpp 的 /v1/models 自己就报了这些（官方原文：返回的列表永远只有一个元素，
// 每个对象带 architecture.input_modalities / output_modalities），所以模态不需要额外口。
//
// LM Studio / Ollama 不单独占一个来源：前者底层就是 llama.cpp（/v1/models 是它的标准口），
// 后者不在本插件支持的四个口之内。

import { asText, firstNumber, inputModalities, loadedOf } from "../facts.mjs"

/** 列表口两处都报模型：data 与 models，两个都认。 */
export function listRows(body) {
  const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : []
  return rows.filter((row) => row && typeof row.id === "string" && row.id.trim())
}

/**
 * 清单行 → 事实（不含 id）。
 *
 * 注意：这里**不**从 architecture.input_modalities 里取 video —— 视频只有 /props 明写
 * `modalities.video === true` 才加（Basalt 0.7.2 报 false，以前踩过「凭空多出视频」）。
 */
export function rowFacts(row) {
  const modalities = inputModalities(row)
  return {
    // 清单里的上下文字段：Basalt 用 meta.n_ctx，vLLM 用 max_model_len，其它实现用 max_context_length。
    context: firstNumber(
      row?.meta?.n_ctx,
      row?.max_model_len,
      row?.max_context_length,
      row?.context_length,
    ),
    image: modalities.includes("image") ? true : undefined,
    loaded: loadedOf(row),
  }
}

export const source = {
  id: "openai",
  kind: "list",
  endpoints: [
    {
      id: "openai-models",
      path: "/v1/models",
      accept: "json",
      list: true,
      parse(body) {
        return {
          models: listRows(body).map((row) => ({ id: row.id.trim(), ...rowFacts(row) })),
        }
      },
    },
  ],
}

export const sources = [source]

/** 清单行的标识（登录真探用）。 */
export function modelIds(body) {
  return listRows(body)
    .map((row) => asText(row.id))
    .filter(Boolean)
}
