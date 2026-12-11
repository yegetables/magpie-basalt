// 来源 4/4：GET /v1/status —— 只有 Basalt 有这一个口。
//
// 它给的东西别的口都没有：
//   dialects          引擎支持的三种协议（求交后决定本次注册哪几条）
//   concurrency       并发槽位（serving）
//   structured_output 约束解码的形状（json_object / json_schema）
//   last_timings      cache_n / prompt_n（用量卡的命中率）
//   context.native    原生上下文
//
// 模型别的引擎没有这一口 → 404，只有 /v1/status 相关的字段缺席，其余口照常工作。

import { asText, firstNumber } from "../facts.mjs"

export const source = {
  id: "basalt",
  kind: "facts",
  endpoints: [
    {
      id: "basalt-status",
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
    },
  ],
}

export const sources = [source]
