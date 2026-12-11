// 清单来源：OpenAI 兼容的 GET /v1/models（所有引擎的第一选择）。
//
// 它同时是事实来源：清单行里的上下文、模态、加载状态就是「引擎清单字段」这一级，
// 在优先级链里排在 /props、/v1/status、/health 之前。

import { firstNumber, inputModalities, loadedOf } from "../facts.mjs"

/** 列表口两处都报模型：data 与 models，两个都认。 */
export function listRows(body) {
  const rows = Array.isArray(body?.data) ? body.data : Array.isArray(body?.models) ? body.models : []
  return rows.filter((row) => row && typeof row.id === "string" && row.id.trim())
}

/** 清单行 → 事实（不含 id）。引擎在这一口里报的字段，形状见 fixtures/models.json。 */
export function rowFacts(row) {
  const modalities = inputModalities(row)
  return {
    // 清单里的上下文字段：Basalt/OpenAI 用 meta.n_ctx，vLLM 用 max_model_len，LM Studio 用 max_context_length。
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
  id: "openai-models",
  kind: "list",
  path: "/v1/models",
  accept: "json",
  parse(body) {
    return {
      models: listRows(body).map((row) => ({ id: row.id.trim(), ...rowFacts(row) })),
    }
  },
}

export const sources = [source]
