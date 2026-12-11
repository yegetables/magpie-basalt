// engine 适配器层的单测：合并规则、能力归属、来源解析、降级路径。
//
// 这些用例直接对着 lib/engine/（不经 magpie 的模型形状），
// 这样「哪个口贡献了什么」可以被精确断言；端到端行为仍在 plugin.test.mjs 里看着。
//
//   node --test test/

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { test } from "node:test"

import { discover, sourcePath, SOURCE_ORDER } from "../lib/engine/index.mjs"
import { mergeFacts, sameModel } from "../lib/engine/facts.mjs"
import { WHITELIST, parsePrometheus, source as prometheusSource } from "../lib/engine/sources/prometheus.mjs"
import { source as lmstudioSource } from "../lib/engine/sources/lmstudio.mjs"
import { sources as ollamaSources } from "../lib/engine/sources/ollama.mjs"
import { source as openaiSource } from "../lib/engine/sources/openai.mjs"

const fixture = (name) =>
  name.endsWith(".txt")
    ? readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8")
    : JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"))

const DEFAULTS = { contextTokens: 262144, outputTokens: 16384 }
const MODEL = "qwen4-35b-a3b"

/** 一个假引擎：routes 是 path → {status, body} / {raw}，与 plugin.test.mjs 同构。 */
async function fakeEngine(routes) {
  const server = createServer((req, res) => {
    const path = String(req.url || "").split("?")[0]
    const route = routes[path]
    if (!route) {
      res.writeHead(404, { "content-type": "application/json" })
      res.end(JSON.stringify({ error: { message: "not found" } }))
      return
    }
    const answer = typeof route === "function" ? route(req) : route
    if (typeof answer.raw === "string") {
      res.writeHead(answer.status ?? 200, { "content-type": "text/plain; charset=utf-8" })
      res.end(answer.raw)
      return
    }
    res.writeHead(answer.status ?? 200, { "content-type": "application/json" })
    res.end(JSON.stringify(answer.body ?? {}))
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  return { base, close: () => new Promise((resolve) => server.close(resolve)) }
}

const realRoutes = () => ({
  "/v1/models": { body: fixture("models") },
  "/props": { body: fixture("props") },
  "/v1/status": { body: fixture("status") },
  "/health": { body: fixture("health") },
  "/metrics": { body: fixture("metrics") },
})

/** /v1/models 不带 meta.n_ctx：让上下文往下一级（/props → status → health → metrics → 默认）走。 */
const modelsWithoutContext = () => {
  const rows = fixture("models")
  return { ...rows, data: [{ ...rows.data[0], meta: undefined }] }
}

const probe = async (routes, extra = {}) => {
  const engine = await fakeEngine(routes)
  try {
    return await discover(engine.base, { defaults: DEFAULTS, ...extra })
  } finally {
    await engine.close()
  }
}

// —— sameModel：能力归属的唯一口径（P0-2）——

test("sameModel：全等 / 忽略大小写 / 去路径与扩展名的 basename / 不匹配返回 false", () => {
  assert.equal(sameModel("qwen4-35b-a3b", "qwen4-35b-a3b"), true, "1. 全等")
  assert.equal(sameModel("Qwen4-35B-A3B", "qwen4-35b-a3b"), true, "2. 忽略大小写")
  assert.equal(
    sameModel("D:\\models\\basalt\\Qwen4-35B-A3B-abliterated-NVFP4.basalt", "qwen4-35b-a3b"),
    false,
    "3. basename 只去路径与扩展名，不猜中间那段",
  )
  assert.equal(sameModel("D:\\models\\x\\Qwen4-35B-A3B.basalt", "qwen4-35b-a3b"), true, "3. Windows 路径")
  assert.equal(sameModel("/models/x/Qwen4-35B-A3B.gguf", "qwen4-35b-a3b"), true, "3. POSIX 路径")
  assert.equal(sameModel("Qwen4-35B-A3B", "qwen4-35b-a3b"), true, "3. 无路径无扩展名时的 basename")

  assert.equal(sameModel("qwen4-35b-a3b", "llama-small"), false, "4. 不匹配")
  assert.equal(sameModel("llama-small", MODEL), false, "4. 反向也不匹配")
  assert.equal(sameModel("llama3.2:3b", "llama3"), false, "点后含冒号不算扩展名，别误伤 tag")
  assert.equal(sameModel("", MODEL), false)
  assert.equal(sameModel(undefined, undefined), false)
  assert.equal(sameModel("   ", MODEL), false)
})

// —— mergeFacts：字段级先到先得（P0-3）——

test("mergeFacts：先到先得，每个字段记来源；空值等于没说", () => {
  const merged = mergeFacts([
    { source: "basalt-status", facts: { context: 262144 } },
    { source: "llamacpp-props", facts: { context: 8192, tools: true } },
    { source: "basalt-metrics", facts: { quant: "NVFP4", tools: false } },
  ])
  assert.deepEqual(merged.context, { value: 262144, from: "basalt-status" })
  assert.deepEqual(merged.tools, { value: true, from: "llamacpp-props" }, "同一个字段后来的不许覆盖")
  assert.deepEqual(merged.quant, { value: "NVFP4", from: "basalt-metrics" })

  const skipped = mergeFacts([
    { source: "a", facts: { context: null, output: "", image: undefined, tools: Number.NaN } },
    { source: "b", facts: { context: 4096 } },
  ])
  assert.equal(skipped.context.value, 4096)
  assert.equal(skipped.context.from, "b")
  assert.equal("output" in skipped, false)
  assert.equal("image" in skipped, false)
  assert.equal("tools" in skipped, false)

  // false 是一条事实（「引擎说没有」），不是空值。
  assert.deepEqual(mergeFacts([{ source: "a", facts: { video: false } }]).video, { value: false, from: "a" })

  // 全局 info 允许对象/数组：换成宽松的 accept。
  const info = mergeFacts([{ source: "a", facts: { dialects: ["/v1/chat/completions"], engine: { quant: "NVFP4" } } }], {
    accept: (value) => value !== undefined && value !== null,
  })
  assert.deepEqual(info.dialects.value, ["/v1/chat/completions"])
  assert.equal(info.engine.from, "a")

  assert.deepEqual(mergeFacts([]), {})
  assert.deepEqual(mergeFacts(undefined), {})
})

// —— 清单来源：/v1/models 是「之一」，不是硬依赖（P0-1）——

test("SOURCE_ORDER 把清单来源排在事实来源前面；顺序就是优先级", () => {
  for (const id of ["openai-models", "lmstudio-models", "ollama-tags"]) {
    const index = SOURCE_ORDER.indexOf(id)
    assert.notEqual(index, -1, `${id} 必须在 SOURCE_ORDER 里`)
    assert.ok(index < SOURCE_ORDER.indexOf("llamacpp-props"), `${id} 的清单字段要比 /props 优先`)
  }
  assert.equal(sourcePath("basalt-status"), "/v1/status")
  assert.equal(sourcePath("openai-models"), "/v1/models")
})

test("/v1/models 404 时试 /api/v0/models（LM Studio 原生清单）", async () => {
  const result = await probe({
    "/v1/models": { status: 404, body: { error: "not found" } },
    "/api/v0/models": { body: fixture("lmstudio-models") },
  })
  assert.equal(result.ok, true)
  assert.equal(result.reason, null)
  assert.deepEqual(
    result.models.map((model) => model.id),
    ["qwen/qwen3-8b", "llama-3.2-3b-instruct"],
  )
  const [first, second] = result.models
  assert.equal(first.context, 40960, "max_context_length → context")
  assert.equal(first.quant, "Q4_K_M", "quantization → quant")
  assert.equal(first.loaded, true, "state=loaded → loaded")
  assert.equal(first.tools, true, "capabilities 里的 tool_use")
  assert.equal(first._provenance.context, "lmstudio-models")
  assert.equal(second.loaded, false, "state=not-loaded → loaded=false")
  assert.equal(second.image, true, "capabilities 里的 vision")
})

test("/v1/models 与 /api/v0/models 都 404 时才试 /api/tags，并顺手探 /api/ps", async () => {
  const result = await probe({
    "/v1/models": { status: 404, body: {} },
    "/api/v0/models": { status: 404, body: {} },
    "/api/tags": { body: fixture("ollama-tags") },
    "/api/ps": { body: fixture("ollama-ps") },
  })
  assert.equal(result.ok, true)
  assert.deepEqual(
    result.models.map((model) => model.id),
    ["qwen4:35b", "llama3.2:3b"],
  )
  const loaded = result.models[0]
  assert.equal(loaded.context, 32768, "/api/ps 的 context_length")
  assert.equal(loaded._provenance.context, "ollama-ps")
  assert.equal(loaded.loaded, true)
  assert.equal(loaded.quant, "Q4_K_M", "details.quantization_level → quant")
  assert.equal(result.models[1].loaded, true, "清单里没有加载状态时默认列出")
})

test("清单口一个都拿不到但 /health 200：reason=no-list，用缓存清单 + 新事实拼（模型不消失）", async () => {
  const cachedModels = [{ id: MODEL, context: 4096, output: 111, image: true, tools: true, reasoning: false }]
  const result = await probe(
    {
      "/v1/models": { status: 404, body: {} },
      "/health": { body: fixture("health") },
    },
    { cachedModels },
  )
  assert.equal(result.ok, true)
  assert.equal(result.reason, "no-list")
  assert.equal(result.models.length, 1)
  // /health 报了名字且对得上 → 新探到的上下文优先于缓存（缓存排最后）
  assert.equal(result.models[0].id, MODEL)
  assert.equal(result.models[0].context, 262144)
  assert.equal(result.models[0]._provenance.context, "llamacpp-health")
  // 输出上限这次没探到（/props 不在）→ 默认值 + default
  assert.equal(result.models[0].output, 16384)
  assert.equal(result.models[0]._provenance.output, "default")
  assert.ok(result.errors.some((line) => line.includes("模型清单口都不可用")))
})

test("no-list 且没有缓存：不给假模型，ok=false、reason=no-list", async () => {
  const result = await probe({
    "/v1/models": { status: 404, body: {} },
    "/health": { body: fixture("health") },
  })
  assert.equal(result.ok, false)
  assert.equal(result.reason, "no-list")
  assert.deepEqual(result.models, [])
})

test("全口 404：这才是 unreachable（不是 no-list）", async () => {
  const result = await probe({})
  assert.equal(result.ok, false)
  assert.equal(result.reason, "unreachable")
  assert.deepEqual(result.models, [])
  assert.ok(result.errors.some((line) => line.includes("404")))
})

test("连不上（连接层失败）：立即 unreachable，不把预算烧在同一台主机上", async () => {
  const started = Date.now()
  const result = await discover("http://127.0.0.1:9", { defaults: DEFAULTS })
  assert.equal(result.reason, "unreachable")
  assert.equal(result.status, 0)
  assert.ok(Date.now() - started < 1500, `连不上就该立刻放弃，实际 ${Date.now() - started}ms`)
})

// 能力归属的用例在 test/engine-attribution.test.mjs（P0-2），这里只看上下文/输出与降级。

// —— 上下文 / 输出：每一级都验一次（P0-3）——

test("context 优先级：清单字段 > /props > /v1/status > /health > /metrics > 默认", async () => {
  const cases = [
    {
      name: "1. 清单字段（meta.n_ctx）",
      routes: realRoutes(),
      want: 262144,
      from: "openai-models",
    },
    {
      name: "2. /props default_generation_settings.n_ctx",
      routes: { ...realRoutes(), "/v1/models": { body: modelsWithoutContext() } },
      want: 262144,
      from: "llamacpp-props",
    },
    {
      name: "3. /v1/status context.native",
      routes: {
        ...realRoutes(),
        "/v1/models": { body: modelsWithoutContext() },
        "/props": { status: 404, body: {} },
      },
      want: 262144,
      from: "basalt-status",
    },
    {
      name: "4. /health max_context",
      routes: {
        ...realRoutes(),
        "/v1/models": { body: modelsWithoutContext() },
        "/props": { status: 404, body: {} },
        "/v1/status": { body: { ...fixture("status"), context: undefined } },
      },
      want: 262144,
      from: "llamacpp-health",
    },
    {
      name: "5. /metrics engine.max_context",
      routes: {
        ...realRoutes(),
        "/v1/models": { body: modelsWithoutContext() },
        "/props": { status: 404, body: {} },
        "/v1/status": { body: { ...fixture("status"), context: undefined } },
        "/health": { body: { ...fixture("health"), max_context: undefined } },
        "/metrics": {
          body: { ...fixture("metrics"), engine: { ...fixture("metrics").engine, max_context: 131072 } },
        },
      },
      want: 131072,
      from: "basalt-metrics",
    },
    {
      name: "6. options.contextTokens（默认值）",
      routes: {
        ...realRoutes(),
        "/v1/models": { body: modelsWithoutContext() },
        "/props": { status: 404, body: {} },
        "/v1/status": { body: { ...fixture("status"), context: undefined } },
        "/health": { body: { ...fixture("health"), max_context: undefined } },
        "/metrics": { status: 404, body: {} },
      },
      want: 200000,
      from: "default",
      defaults: { contextTokens: 200000, outputTokens: 16384 },
    },
  ]

  for (const item of cases) {
    const engine = await fakeEngine(item.routes)
    try {
      const result = await discover(engine.base, { defaults: item.defaults ?? DEFAULTS })
      const model = result.models[0]
      assert.equal(model.context, item.want, item.name)
      assert.equal(model._provenance.context, item.from, `${item.name} 的来源`)
    } finally {
      await engine.close()
    }
  }
})

test("n_predict 是正数就用它；超过 16384 按 16384 收", async () => {
  const result = await probe({
    ...realRoutes(),
    "/props": {
      body: { ...fixture("props"), default_generation_settings: { n_ctx: 65536, params: { n_predict: 65536 } } },
    },
  })
  assert.equal(result.models[0].output, 16384, "上限 16384")
  assert.equal(result.models[0]._provenance.output, "llamacpp-props", "值是引擎报的（被上限截断）")
  assert.equal(result.models[0].nPredict, 65536, "引擎原话保留在 nPredict 里")
})

test("n_predict = -1（不限）→ 用默认输出上限，provenance 标 default", async () => {
  const result = await probe(realRoutes())
  assert.equal(result.models[0].nPredict, -1, "引擎原话是 -1")
  assert.equal(result.models[0].output, 16384)
  assert.equal(result.models[0]._provenance.output, "default")
})

test("limit.output 永远 ≤ limit.context", async () => {
  const result = await probe({
    ...realRoutes(),
    "/v1/models": { body: { ...fixture("models"), data: [{ ...fixture("models").data[0], meta: { n_ctx: 4096 } }] } },
    "/props": {
      body: { ...fixture("props"), default_generation_settings: { n_ctx: 4096, params: { n_predict: 8192 } } },
    },
  })
  const model = result.models[0]
  assert.equal(model.context, 4096)
  assert.equal(model.output, 4096, "输出被上下文夹住")
  assert.ok(model.output <= model.context)
})

test("引擎没报 reasoning 声明 → reasoning=false 且没有 provenance.reasoning", async () => {
  const result = await probe({ ...realRoutes(), "/props": { status: 404, body: {} } })
  assert.equal(result.models[0].reasoning, false)
  assert.equal("reasoning" in result.models[0]._provenance, false)
})

test("引擎明确声明不支持 reasoning → reasoning=false，但 provenance 记得是引擎说的", async () => {
  const result = await probe({
    ...realRoutes(),
    "/props": {
      body: {
        ...fixture("props"),
        chat_template_caps: { ...fixture("props").chat_template_caps, supports_reasoning_effort: false },
      },
    },
  })
  assert.equal(result.models[0].reasoning, false)
  assert.equal(result.models[0]._provenance.reasoning, "llamacpp-props")
})

// —— Prometheus 文本（P1-2）——

test("Prometheus 文本：只取白名单，值是数字", () => {
  const parsed = parsePrometheus(fixture("prometheus.txt"))
  assert.deepEqual(parsed, {
    "llamacpp:kv_cache_usage_ratio": 0.31,
    "llamacpp:tokens_predicted_total": 12345,
    "vllm:gpu_cache_usage_perc": 0.42,
    "vllm:num_requests_running": 3,
    process_resident_memory_bytes: 1234500000,
  })
  // 不在白名单里的（llamacpp:requests_processing / some_other_metric）一个都不许进来
  assert.equal("llamacpp:requests_processing" in parsed, false)
  assert.equal(Object.keys(parsed).length, WHITELIST.length)

  const contribution = prometheusSource.parse(fixture("prometheus.txt"), {})
  assert.deepEqual(contribution.info.metrics, parsed)
})

test("Prometheus 文本：没有白名单键 → 贡献空对象（等于没探到），不报错", () => {
  const text = "# HELP foo bar\nfoo_metric 1\nbar_metric{a=\"b\"} 2\n"
  assert.deepEqual(parsePrometheus(text), {})
  assert.deepEqual(prometheusSource.parse(text, {}), {})
})

test("Prometheus 文本：格式错乱不抛，坏行跳过", () => {
  const text = [
    "这不是指标",
    ":::",
    "llamacpp:kv_cache_usage_ratio",
    "llamacpp:kv_cache_usage_ratio{broken 1",
    "llamacpp:tokens_predicted_total NaN",
    "process_resident_memory_bytes +Inf",
    "  ",
    "vllm:num_requests_running 3",
  ].join("\n")
  assert.deepEqual(parsePrometheus(text), { "vllm:num_requests_running": 3 })
  assert.deepEqual(parsePrometheus(""), {})
  assert.deepEqual(parsePrometheus(undefined), {})
})

test("/metrics 是 Prometheus 文本时，能力口不会误判、指标进 discovery.metrics", async () => {
  const result = await probe({
    ...realRoutes(),
    "/metrics": { raw: fixture("prometheus.txt") },
  })
  assert.equal(result.ok, true)
  assert.equal(result.models[0].context, 262144, "上下文仍来自清单/其它口")
  assert.equal(result.models[0].quant, "", "文本口不报量化，不许编")
  assert.equal(result.metrics["llamacpp:kv_cache_usage_ratio"], 0.31)
  // /metrics 是纯补充口：文本形状不产生 errors
  assert.equal(result.errors.some((line) => line.includes("/metrics")), false)
})

// —— 空壳来源的 parse（固定夹具，不连真机）——

test("lmstudio 清单口 parse：id / 上下文 / 量化 / 状态 / capabilities", () => {
  const parsed = lmstudioSource.parse(fixture("lmstudio-models"), {})
  assert.equal(parsed.models.length, 2)
  const [loaded, idle] = parsed.models
  assert.equal(loaded.id, "qwen/qwen3-8b")
  assert.equal(loaded.context, 40960)
  assert.equal(loaded.quant, "Q4_K_M")
  assert.equal(loaded.loaded, true)
  assert.equal(loaded.tools, true)
  assert.equal(loaded.image, undefined)
  assert.equal(idle.loaded, false)
  assert.equal(idle.image, true)
  assert.equal(idle.context, 131072)
  // 空响应 / 坏形状都不抛
  assert.deepEqual(lmstudioSource.parse({}, {}).models, [])
  assert.deepEqual(lmstudioSource.parse({ data: [{ nope: 1 }] }, {}).models, [])
})

test("ollama 清单口 parse：name / parameter_size / quantization_level", () => {
  const tags = ollamaSources.find((source) => source.id === "ollama-tags")
  const parsed = tags.parse(fixture("ollama-tags"), {})
  assert.deepEqual(
    parsed.models.map((model) => model.id),
    ["qwen4:35b", "llama3.2:3b"],
  )
  assert.equal(parsed.models[0].quant, "Q4_K_M")
  assert.equal(parsed.models[0].parameters, "35B")
  assert.deepEqual(tags.parse({}, {}).models, [])
})

test("ollama /api/ps：只有一个驻留模型才报，多个就当没探到", () => {
  const ps = ollamaSources.find((source) => source.id === "ollama-ps")
  const single = ps.parse(fixture("ollama-ps"), {})
  assert.equal(single.model, "qwen4:35b")
  assert.equal(single.facts.loaded, true)
  assert.equal(single.facts.context, 32768)

  const two = { models: [fixture("ollama-ps").models[0], { ...fixture("ollama-ps").models[0], name: "other:1b" }] }
  assert.deepEqual(ps.parse(two, {}), {}, "多模型驻留时无从对应，不挂能力")
  assert.deepEqual(ps.parse({ models: [] }, {}), {})
})

test("openai 清单口 parse：meta.n_ctx / max_model_len / max_context_length 都认", () => {
  assert.equal(openaiSource.parse(fixture("models"), {}).models[0].context, 262144)
  const vllm = { data: [{ id: "qwen-vllm", max_model_len: 32768 }] }
  assert.equal(openaiSource.parse(vllm, {}).models[0].context, 32768)
  const lms = { data: [{ id: "qwen-lms", max_context_length: 8192 }] }
  assert.equal(openaiSource.parse(lms, {}).models[0].context, 8192)
  assert.deepEqual(openaiSource.parse({}, {}).models, [])
})
