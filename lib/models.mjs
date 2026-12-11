// 把探测结果拼成 magpie 的模型条目。
//
// 条目的 key（就是 magpie 里看到的模型 id）：
//   <modelId>__chat       chat（@ai-sdk/openai-compatible → /chat/completions）
//   <modelId>__responses  Responses（@ai-sdk/openai → /responses）
//   <modelId>__messages   Messages（@ai-sdk/anthropic → /messages）
//
// **默认只注册主协议那一条**（protocol 默认 chat）：一个模型一个条目。
// 每个条目只能声明一种 npm（= 一种上游协议），而 magpie 的 gateway 会把 agent 发来的任意协议
// 翻译成该条目声明的那一种，所以多开协议对同一个模型是重复注册。
// 只有需要直连引擎原生端点时才用 options.alsoExpose 额外暴露（默认空）。
//
// key 一律带协议后缀：magpie 会拿**模型 key** 去匹配云端目录的模型名，
// 不带后缀的 key（例如 qwen4-35b-a3b）会正好命中目录里的同名条目，
// 于是本地免费模型被按云端价格计价（实测只有 chat 条目被污染）。
// 发给引擎的 model 字段仍是 model.id，不带后缀。
//
// 名字一律来自引擎报的真实 model id（= Basalt 的 alias）；本文件里没有任何写死的模型名。
//
// 显示名（name）默认就是引擎 alias 本身，零修饰：
//   name = model.id            // qwen4-35b-a3b
// 默认只有一个条目，不存在同名困扰；多协议时它们同名，靠 key 后缀区分。
// 想恢复「<alias> · Chat（本地 NVFP4）」的旧写法，把 options.nameStyle 设成 "seat"。

import { sourcePath } from "./engine/index.mjs"
import { PROTOCOLS, PROTOCOL_LABELS, PROTOCOL_NPM, PROVIDER_ID, apiBase } from "./options.mjs"

/**
 * 一个模型的 limit：context 用引擎报的（探不到才回落 option），output 同样，
 * 并且**永远 ≤ context**（P0-3：输出上限不能超过上下文）。
 *
 * engine/index.mjs 已经把这两个数收敛好并带了 _provenance；这里只是对旧缓存
 * （只有 nPredict 字段）再兜一层：nPredict 为 -1 / 非正数都当没报。
 */
function resolvedLimits(model, options) {
  const context = model?.context || options.contextTokens
  const nPredict = Number(model?.nPredict)
  const reported = Number.isFinite(nPredict) && nPredict > 0 ? nPredict : undefined
  const output = Math.min(model?.output || reported || options.outputTokens, context)
  return { context, output }
}

function seatKey(modelId, protocol) {
  return `${modelId}__${protocol}`
}

/**
 * 主协议 + alsoExpose 与引擎 dialects 求交，得出这次要产出哪几条。
 *
 * - 主协议引擎不支持 → 按 chat → responses → messages 找第一个支持的，并留一条日志；
 * - alsoExpose 里引擎不支持的 → 跳过，并留一条日志；
 * - 引擎一个 dialects 都不报（探测失败/老引擎）→ 按「三种都支持」处理。
 */
export function planProtocols(discovery, options, primary) {
  const want = PROTOCOLS.includes(primary) ? primary : options.protocol || "chat"
  const supported = discovery?.seats || { chat: true, messages: true, responses: true }
  const notes = []
  let chosen = want
  if (!supported[want]) {
    const fallback = PROTOCOLS.find((protocol) => supported[protocol])
    if (fallback) {
      notes.push(`引擎不支持 ${PROTOCOL_LABELS[want]}（/v1/status dialects 里没有），改用 ${PROTOCOL_LABELS[fallback]}`)
      chosen = fallback
    } else {
      notes.push(`引擎没报任何受支持的协议，仍按 ${PROTOCOL_LABELS[want]} 注册`)
    }
  }
  const wanted = (options.alsoExpose || []).filter((protocol) => protocol !== chosen)
  const extra = wanted.filter((protocol) => supported[protocol])
  const dropped = wanted.filter((protocol) => !supported[protocol])
  if (dropped.length) {
    notes.push(
      `alsoExpose 里的 ${dropped.map((protocol) => PROTOCOL_LABELS[protocol]).join("/")} 引擎不支持，已跳过`,
    )
  }
  return { protocols: [chosen, ...extra], notes }
}

/** 默认的协议列表：options 里写的那几个（不做 dialects 求交，给不探测的调用方用）。 */
function protocolsOf(options) {
  const primary = PROTOCOLS.includes(options?.protocol) ? options.protocol : "chat"
  const extra = (options?.alsoExpose || []).filter((protocol) => protocol !== primary)
  return [primary, ...extra]
}

/** nameStyle=seat 时的括号：引擎报了量化就写（本地 NVFP4），没有就写（本地）。 */
function localTag(model) {
  const quant = typeof model.quant === "string" ? model.quant.trim() : ""
  const kv = typeof model.kv === "string" ? model.kv.trim() : ""
  const parts = []
  if (quant) parts.push(quant)
  // kv 类型常和量化同名（NVFP4 / nvfp4），只在确实不同时才并上去。
  if (kv && kv.toLowerCase() !== quant.toLowerCase()) parts.push(kv)
  return parts.length ? `本地 ${parts.join("/")}` : ""
}

// —— 模型 tag（magpie 的 models 钩子字段 `tag`）——
// 宿主（host.js 的 tagOf）只收字符串：把连续空白折成一个空格、去掉控制与格式字符（双向覆盖、零宽空格）、
// 去掉首尾空白，再按码点保留前 16 个（TAG_CHARS）。超了宿主会自己截，但我们不把截断的活留给宿主。
export const TAG_CHARS = 16

/** n_ctx → "256K" / "512K"：非整数 K 时四舍五入到最近的 K。 */
export function contextK(context) {
  const n = Number(context)
  if (!Number.isFinite(n) || n <= 0) return ""
  return `${Math.round(n / 1024)}K`
}

/**
 * 模型的 tag：`<quant> · <ctxK>`，例 "NVFP4 · 256K"。
 * - quant 来自 /metrics 的 engine.quant（引擎没报就整段省略）
 * - ctxK 由上下文换算（262144 → "256K"，524288 → "512K"）
 * - options.tag === false 时不输出；总长按码点截到 16
 */
export function modelTag(model, options) {
  if (options?.tag === false) return ""
  const parts = []
  const quant = typeof model?.quant === "string" ? model.quant.trim() : ""
  if (quant) parts.push(quant)
  const k = contextK(model?.context || options?.contextTokens)
  if (k) parts.push(k)
  const text = parts
    .join(" · ")
    .replace(/\s+/g, " ")
    .replace(/[\p{Cc}\p{Cf}]/gu, "")
    .trim()
  return [...text].slice(0, TAG_CHARS).join("").trim()
}

/**
 * 显示名：默认原样复用引擎 alias（不做任何改写）；
 * options.nameStyle = "seat" 时才拼协议名与量化，给「多协议同名看着难受」的人用。
 */
function displayName(model, protocol, options) {
  if (options?.nameStyle !== "seat") return model.id
  return `${model.id} · ${PROTOCOL_LABELS[protocol]}（${localTag(model) || "本地"}）`
}

function variantsOf(levels) {
  const variants = {}
  for (const level of levels) variants[level] = {}
  return variants
}

/**
 * 推理档位：**先读引擎的枚举**，options.reasoningLevels 只是兜底。
 *
 *   1. /props 的 chat_template_caps.reasoning_effort_levels（引擎自己列的，从低到高）
 *      → 直接用，剔掉 reasoning_effort_rejected 里会 400 的那几个
 *   2. 引擎只声明了 supports_reasoning_effort === true、没给枚举 → options.reasoningLevels
 *      （Basalt 0.7.2 就是这一档：它只报 true，没报 levels）
 *   3. 连声明都没有 → 不给档位（由 buildSeatModels 的 reasoning=false 处理）
 *
 * @returns {{levels: string[], from: "props"|"options"|"none"}}
 */
export function reasoningLevelsOf(model, options) {
  const rejected = new Set(
    (Array.isArray(model?.reasoningRejected) ? model.reasoningRejected : [])
      .map((level) => String(level).trim().toLowerCase())
      .filter(Boolean),
  )
  const reported = (Array.isArray(model?.reasoningLevels) ? model.reasoningLevels : [])
    .map((level) => String(level).trim())
    .filter(Boolean)
  if (reported.length) {
    return { levels: reported.filter((level) => !rejected.has(level.toLowerCase())), from: "props" }
  }
  if (model?.reasoning === true) {
    const levels = Array.isArray(options?.reasoningLevels) ? options.reasoningLevels : []
    return { levels, from: levels.length ? "options" : "none" }
  }
  return { levels: [], from: "none" }
}

/**
 * @param discovery discover() 的返回值（或缓存里的同一形状）
 * @param options   resolveOptions() 的返回值
 * @param base      归一化后的引擎根地址
 * @param protocols 已经和 dialects 求交过的协议列表（planProtocols）；不给就按 options 直取
 */
export function buildSeatModels(discovery, options, base, protocols) {
  const url = apiBase(base)
  const list = Array.isArray(protocols) && protocols.length ? protocols : protocolsOf(options)
  const models = {}

  for (const model of discovery?.models || []) {
    const { context, output } = resolvedLimits(model, options)
    const toolCall = model.tools !== false
    const reasoning = model.reasoning === true
    const inputs = ["text"]
    if (model.image) inputs.push("image")
    if (model.video) inputs.push("video")
    // 档位：引擎报的枚举优先，options.reasoningLevels 只在引擎没给枚举时兜底。
    const levels = reasoning ? reasoningLevelsOf(model, options) : { levels: [], from: "none" }
    const variants = variantsOf(levels.levels)
    // tag 只描述引擎事实（量化 + 上下文），名字（name）保持是引擎 alias。
    const tag = modelTag(model, options)

    for (const protocol of list) {
      const npm = PROTOCOL_NPM[protocol]
      if (!npm) continue
      const key = seatKey(model.id, protocol)
      models[key] = {
        // —— magpie 侧看到的身份 ——
        id: key,
        providerID: PROVIDER_ID,
        name: displayName(model, protocol, options),
        // —— 引擎事实的短标签（宿主最多留 16 字符；tag:false 时整段不出现）——
        ...(tag ? { tag } : {}),
        // —— 真正发给引擎的 model 字段 + 这个条目自己的协议 ——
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
        // 下划线开头：magpie 会当噪声忽略，但日志与测试能读「这个数是哪来的」。
        _provenance: provenanceOf(model, {
          context,
          output,
          levels: levels.from,
          // 结构化输出是「整个引擎」的能力（/v1/status 报的），magpie 模型形状里没字段，
          // 所以只记来源与形状，供日志与排查。
          structuredOutput: discovery?.structuredOutput ?? null,
        }),
      }
    }
  }

  return models
}

/**
 * 一行日志用的摘要：模型 → 座位数 / 上下文 / 输出 / 模态。
 */
export function summarize(discovery, options) {
  if (!discovery?.models?.length) return "没有可用的模型"
  return discovery.models
    .map((model) => {
      const inputs = ["text"]
      if (model.image) inputs.push("image")
      if (model.video) inputs.push("video")
      const { context, output } = resolvedLimits(model, options)
      const quant = typeof model.quant === "string" && model.quant ? ` / ${model.quant}` : ""
      return `${model.id}（context ${context} / output ${output}${quant} / ${inputs.join("+")} / tools ${model.tools !== false} / reasoning ${model.reasoning === true}）`
    })
    .join("；")
}

/**
 * 一个模型条目的 _provenance：每个数字/能力来自哪个来源。
 * engine/index.mjs 合并时已经记好；旧缓存（没有 _provenance）按「引擎/默认」兜底。
 */
function provenanceOf(model, { context, output, levels, structuredOutput } = {}) {
  const known = model?._provenance && typeof model._provenance === "object" ? model._provenance : {}
  const provenance = { ...known }
  if (!provenance.context) provenance.context = model?.context ? "engine" : "default"
  if (!provenance.output) provenance.output = model?.output || model?.nPredict > 0 ? "engine" : "default"
  // 档位枚举是谁给的：props（引擎自己列）/ options（引擎只声明支持）/ none（没档位）。
  if (levels) provenance.reasoningLevels = levels
  // 结构化输出只进日志与 _provenance（模型形状里没有对应字段）。
  if (structuredOutput && Array.isArray(structuredOutput.formats) && structuredOutput.formats.length) {
    provenance.structuredOutput = {
      formats: structuredOutput.formats,
      constrainedDecoding: structuredOutput.constrainedDecoding === true,
      from: "basalt-status",
    }
  }
  // 输出被夹到上限时，说清是被谁夹的。
  if (Number.isFinite(output) && Number.isFinite(context) && output < (model?.output || output)) {
    provenance.outputCapped = `≤context:${context}`
  }
  return provenance
}

/**
 * 「这个数是哪来的」那一行日志，格式：
 *   qwen4-35b-a3b context=262144(来源 /props) output=16384(默认) quant=NVFP4(来源 /metrics)
 * 被上界夹过时在末尾补一句（output 的值来自引擎、但被 outputTokens / context 压小了）。
 */
export function provenanceLine(model) {
  const provenance = model?._provenance && typeof model._provenance === "object" ? model._provenance : {}
  const label = (from) => (from === "default" ? "默认" : from === "cache" ? "缓存" : `来源 ${sourcePath(from)}`)
  const parts = []
  const add = (field, value) => {
    if (value === undefined || value === null || value === "") return
    const from = provenance[field]
    parts.push(`${field}=${value}${from ? `(${label(from)})` : ""}`)
  }
  add("context", model?.context)
  add("output", model?.output)
  add("quant", model?.quant)
  add("kv", model?.kv)
  const capped = typeof provenance.outputCapped === "string" ? provenance.outputCapped : ""
  return `${model?.id ?? "?"} ${parts.join(" ")}${capped ? ` [output 被夹：${capped}]` : ""}`.trim()
}
