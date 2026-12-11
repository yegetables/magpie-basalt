// 把探测结果拼成 magpie 的模型座位。
//
// 座位命名（key 就是 magpie 里看到的模型 id）：
//   <modelId>             chat（默认协议，最短，方便直接选）
//   <modelId>__responses  Responses（@ai-sdk/openai → /responses）
//   <modelId>__messages   Messages（@ai-sdk/anthropic → /messages）
//
// 名字一律来自引擎报的真实 model id；本文件里没有任何写死的模型名。

import { PROVIDER_ID, SEAT_LABELS, SEAT_NPM, apiBase } from "./options.mjs"

function seatKey(modelId, seat) {
  if (seat === "chat") return modelId
  return `${modelId}__${seat}`
}

function variantsOf(levels) {
  const variants = {}
  for (const level of levels) variants[level] = {}
  return variants
}

/**
 * @param discovery discover() 的返回值（或缓存里的同一形状）
 * @param options   resolveOptions() 的返回值
 * @param base      归一化后的引擎根地址
 */
export function buildSeatModels(discovery, options, base) {
  const url = apiBase(base)
  const seats = discovery?.seats || { chat: true, messages: true, responses: true }
  const models = {}

  for (const model of discovery?.models || []) {
    const context = model.context || options.contextTokens
    const output = model.nPredict || options.outputTokens
    const toolCall = model.tools !== false
    const reasoning = model.reasoning === true
    const inputs = ["text"]
    if (model.image) inputs.push("image")
    if (model.video) inputs.push("video")
    const variants = reasoning ? variantsOf(options.reasoningLevels) : {}

    for (const seat of ["chat", "messages", "responses"]) {
      if (!options.seats[seat] || !seats[seat]) continue
      const npm = SEAT_NPM[seat]
      const key = seatKey(model.id, seat)
      models[key] = {
        // —— magpie 侧看到的身份 ——
        id: key,
        providerID: PROVIDER_ID,
        name: `${model.id} · ${SEAT_LABELS[seat]}（本地）`,
        // —— 真正发给引擎的 model 字段 + 这个座位自己的协议 ——
        api: { id: model.id, url, npm },
        provider: { npm, api: url },
        // —— 能力，全部来自引擎 ——
        limit: { context, output },
        reasoning,
        tool_call: toolCall,
        attachment: model.image === true,
        modalities: { input: inputs, output: ["text"] },
        capabilities: {
          temperature: true,
          reasoning,
          attachment: model.image === true,
          toolcall: toolCall,
          input: { text: true, image: model.image === true, video: model.video === true },
          output: { text: true },
          interleaved: false,
        },
        // —— 本地跑，一律免费 ——
        cost: { input: 0, output: 0, cache_read: 0, cache_write: 0, cache: { read: 0, write: 0 } },
        free: true,
        // —— 推理档位 ——
        variants,
        status: "active",
        release_date: "",
        options: {},
        headers: {},
      }
    }
  }

  return models
}

/** 一行日志用的摘要：模型 → 座位数 / 上下文 / 输出 / 模态。 */
export function summarize(discovery, options) {
  if (!discovery?.models?.length) return "没有可用的模型"
  return discovery.models
    .map((model) => {
      const inputs = ["text"]
      if (model.image) inputs.push("image")
      if (model.video) inputs.push("video")
      const context = model.context || options.contextTokens
      const output = model.nPredict || options.outputTokens
      return `${model.id}（context ${context} / output ${output} / ${inputs.join("+")} / tools ${model.tools !== false} / reasoning ${model.reasoning === true}）`
    })
    .join("；")
}
