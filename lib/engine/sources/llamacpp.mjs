// llama.cpp 家族的两个能力口。两者描述的都是「当前加载的那个模型」，所以都报 model 名字，
// 由 index.mjs 按标识归属；匹配不上就不挂（不猜）。
//
//   GET /props   能力最全：上下文、输出上限、视觉/视频、工具、推理声明
//   GET /health  最老的兼容口：上下文、视觉、是否加载

import { asNumber, asText, firstBoolean, firstNumber } from "../facts.mjs"

const props = {
  id: "llamacpp-props",
  kind: "facts",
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
        image: firstBoolean(body?.modalities?.vision),
        video: typeof body?.modalities?.video === "boolean" ? body.modalities.video : undefined,
        tools: firstBoolean(caps?.supports_tool_calls),
        reasoning: firstBoolean(caps?.supports_reasoning_effort),
      },
      info: { totalSlots: firstNumber(body?.total_slots) },
    }
  },
}

const health = {
  id: "llamacpp-health",
  kind: "facts",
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

export const sources = [props, health]
