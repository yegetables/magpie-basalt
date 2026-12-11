// 来源 2/4：llama.cpp 方言的两个能力口（llama.cpp / Basalt / LM Studio 底层都是这一套）。
//
//   GET /props   能力最全：单槽上下文、输出上限、视觉/视频、工具、推理声明 + 档位枚举
//   GET /health  最老的兼容口：上下文、视觉、是否加载
//
// 两者描述的都是「当前加载的那个模型」，所以都报 model 名字，由 index.mjs 按标识归属；
// 匹配不上就不挂（不猜）。
//
// 推理档位：llama.cpp README 对 /props 的 chat_template_caps 原文说
//   reasoning_effort_levels 从低到高列出模板能渲染的档位，
//   reasoning_effort_rejected 列出会 400 的档位。
// 所以「引擎报枚举」是第 1 优先级，options.reasoningLevels 只是枚举缺席时的兜底（见 models.mjs）。

import { asNumber, asText, firstBoolean, firstNumber } from "../facts.mjs"

/** 只收字符串数组；空数组等于没报。 */
function stringList(value) {
  if (!Array.isArray(value)) return undefined
  const list = value.map((item) => asText(item)).filter(Boolean)
  return list.length ? list : undefined
}

const props = {
  id: "llamacpp-props",
  path: "/props",
  accept: "json",
  parse(body) {
    const settings = body?.default_generation_settings
    const caps = body?.chat_template_caps
    return {
      // /props 描述的是「当前加载的那个模型」，用 model_alias 报名字。
      model: asText(body?.model_alias),
      facts: {
        context: firstNumber(settings?.n_ctx),
        // 引擎原话：-1 表示不限，交给 index 按「默认值」处理，别在这里编成 16384。
        nPredict: asNumber(settings?.params?.n_predict),
        // 视觉靠 modalities.vision；视频只有引擎明写 true 才算（Basalt 报 false）。
        image: firstBoolean(body?.modalities?.vision),
        video: typeof body?.modalities?.video === "boolean" ? body.modalities.video : undefined,
        tools: firstBoolean(caps?.supports_tool_calls),
        reasoning: firstBoolean(caps?.supports_reasoning_effort),
        // 第 1 优先级的档位来源：引擎自己列的枚举（老引擎没有这两项 → undefined）。
        reasoningLevels: stringList(caps?.reasoning_effort_levels),
        reasoningRejected: stringList(caps?.reasoning_effort_rejected),
      },
      info: { totalSlots: firstNumber(body?.total_slots) },
    }
  },
}

const health = {
  id: "llamacpp-health",
  path: "/health",
  accept: "json",
  parse(body) {
    return {
      model: asText(body?.model),
      facts: {
        context: firstNumber(body?.max_context),
        image: firstBoolean(body?.images),
        loaded: firstBoolean(body?.loaded),
      },
    }
  },
}

export const source = {
  id: "llamacpp",
  kind: "facts",
  endpoints: [props, health],
}

export const sources = [source]
