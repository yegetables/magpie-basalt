// 把探测结果拼成 magpie 的模型座位。
//
// 座位命名（key 就是 magpie 里看到的模型 id）：
//   <modelId>__chat       chat（@ai-sdk/openai-compatible → /chat/completions）
//   <modelId>__responses  Responses（@ai-sdk/openai → /responses）
//   <modelId>__messages   Messages（@ai-sdk/anthropic → /messages）
//
// 三个座位一视同仁地带后缀：magpie 会拿**模型 key** 去匹配云端目录的模型名，
// 不带后缀的 key（例如 qwen4-35b-a3b）会正好命中目录里的同名条目，
// 于是本地免费模型被按云端价格计价（实测只有 chat 座位被污染）。
// 发给引擎的 model 字段仍是 model.id，不带后缀。
//
// 名字一律来自引擎报的真实 model id（= Basalt 的 alias）；本文件里没有任何写死的模型名。
//
// 显示名（name）默认就是引擎 alias 本身，零修饰：
//   name = model.id            // qwen4-35b-a3b
// 三个座位同名，靠 id 区分（<modelId>__chat / __messages / __responses）。
// 想恢复「<alias> · Chat（本地 NVFP4）」的旧写法，把 options.nameStyle 设成 "seat"。

import { PROVIDER_ID, SEAT_LABELS, SEAT_NPM, apiBase } from "./options.mjs"

function seatKey(modelId, seat) {
  return `${modelId}__${seat}`
}

/** nameStyle=seat 时的括号：引擎报了量化就写（本地 NVFP4），没有就写（本地）。 */
function localTag(model) {
  const quant = typeof model.quant === "string" ? model.quant.trim() : ""
  const kv = typeof model.kv === "string" ? model.kv.trim() : ""
  const parts = []
  if (quant) parts.push(quant)
  // kv 类型常和量化同名（NVFP4 / nvfp4），只在确实不同时才并上去。
  if (kv && kv.toLowerCase() !== quant.toLowerCase()) parts.push(kv)
  return parts.length ? `本地 ${parts.join("/")}` : "本地"
}

/**
 * 显示名：默认原样复用引擎 alias（不做任何改写）；
 * options.nameStyle = "seat" 时才拼座位与量化，给「三个座位同名看着难受」的人用。
 */
function displayName(model, seat, options) {
  if (options?.nameStyle !== "seat") return model.id
  return `${model.id} · ${SEAT_LABELS[seat]}（${localTag(model)}）`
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
        name: displayName(model, seat, options),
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
      const quant = typeof model.quant === "string" && model.quant ? ` / ${model.quant}` : ""
      return `${model.id}（context ${context} / output ${output}${quant} / ${inputs.join("+")} / tools ${model.tools !== false} / reasoning ${model.reasoning === true}）`
    })
    .join("；")
}
