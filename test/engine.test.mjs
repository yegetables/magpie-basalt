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

import { discover, sourcePath, SOURCES, SOURCE_ORDER } from "../lib/engine/index.mjs"
import { CONTEXT_TIE_ORDER, mergeFacts, pickContext, sameModel } from "../lib/engine/facts.mjs"
import { WHITELIST, parseLabels, parsePrometheus, source as metricsSource } from "../lib/engine/sources/metrics.mjs"
import { source as openaiSource } from "../lib/engine/sources/openai.mjs"
import { buildSeatModels, reasoningLevelsOf } from "../lib/models.mjs"
import { resolveOptions } from "../lib/options.mjs"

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

/** /v1/models 不带 meta.n_ctx：让上下文只剩其它口报的值。 */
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

/** discovery → 一个 chat 条目（看 variants / modalities 用）。 */
const seatsOf = (discovery, options = {}) => {
  const resolved = resolveOptions({}, { baseUrl: "http://127.0.0.1:1", ...options })
  return buildSeatModels(discovery, resolved, "http://127.0.0.1:1", ["chat"])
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
    { source: "metrics", facts: { quant: "NVFP4", tools: false } },
  ])
  assert.deepEqual(merged.context, { value: 262144, from: "basalt-status" })
  assert.deepEqual(merged.tools, { value: true, from: "llamacpp-props" }, "同一个字段后来的不许覆盖")
  assert.deepEqual(merged.quant, { value: "NVFP4", from: "metrics" })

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

// —— 上下文：min 胜（不是「谁更权威」）——

test("pickContext：取所有来源里最小的那个，打平时按 tie-break 顺序", () => {
  const picked = pickContext([
    { source: "openai-models", facts: { context: 262144 } },
    { source: "llamacpp-props", facts: { context: 8192 } },
    { source: "basalt-status", facts: { context: 262144 } },
  ])
  assert.deepEqual(picked, { value: 8192, from: "llamacpp-props" }, "min 胜")

  const tie = pickContext([
    { source: "openai-models", facts: { context: 8192 } },
    { source: "llamacpp-props", facts: { context: 8192 } },
  ])
  assert.deepEqual(tie, { value: 8192, from: "llamacpp-props" }, "相同值记 /props（最接近一次请求）")

  const tieWithoutProps = pickContext([
    { source: "metrics", facts: { context: 4096 } },
    { source: "llamacpp-health", facts: { context: 4096 } },
  ])
  assert.equal(tieWithoutProps.from, "llamacpp-health", "tie-break 顺序：props > status > health > models > metrics > cache")

  // 空值 / 0 / 负数都不算来源
  assert.equal(
    pickContext([
      { source: "a", facts: { context: 0 } },
      { source: "b", facts: { context: -1 } },
      { source: "c", facts: {} },
    ]),
    null,
  )
  assert.equal(pickContext([]), null)
  assert.equal(CONTEXT_TIE_ORDER[0], "llamacpp-props")
})

// —— 来源表：恰好四个（不能再多一个空壳）——

test("SOURCES 恰好四项：openai / llamacpp / metrics / basalt，顺序就是优先级", () => {
  assert.deepEqual(
    SOURCES.map((source) => source.id),
    ["openai", "llamacpp", "metrics", "basalt"],
  )
  assert.equal(SOURCES.length, 4)
  // 每个来源的端点：openai 是清单口，别的都是事实口
  const endpoints = SOURCES.flatMap((source) => source.endpoints)
  assert.deepEqual(
    endpoints.map((endpoint) => endpoint.path),
    ["/v1/models", "/props", "/health", "/metrics", "/v1/status"],
  )
  assert.deepEqual(SOURCE_ORDER, ["openai-models", "llamacpp-props", "llamacpp-health", "metrics", "basalt-status"])
  assert.equal(sourcePath("basalt-status"), "/v1/status")
  assert.equal(sourcePath("openai-models"), "/v1/models")
  assert.equal(sourcePath("metrics"), "/metrics")
})

// —— 清单来源：/v1/models 是唯一清单口（llama.cpp 自己也报模态）——

test("清单口一个都拿不到但能力口通了：reason=no-list，用缓存清单 + 新事实拼", async () => {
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
  assert.equal(result.models[0].id, MODEL)
  // 新探到的 /health 262144 与缓存 4096 取 min → 4096（缓存也是来源，标「缓存」）
  assert.equal(result.models[0].context, 4096)
  assert.equal(result.models[0]._provenance.context, "cache")
  // 输出：n_predict 没探到 → 默认 16384，再被上下文 4096 夹住
  assert.equal(result.models[0].output, 4096)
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

// —— 上下文 / 输出：min 规则，每一级都验一次——

test("context 打架时取最小：清单 262144 vs /props 8192 → 8192（provenance 记 props）", async () => {
  const result = await probe({
    ...realRoutes(),
    "/props": {
      body: { ...fixture("props"), default_generation_settings: { n_ctx: 8192, params: { n_predict: -1 } } },
    },
  })
  assert.equal(result.models[0].context, 8192)
  assert.equal(result.models[0]._provenance.context, "llamacpp-props")
})

test("context 相同时 provenance 记 /props", async () => {
  const result = await probe({
    ...realRoutes(),
    "/v1/models": { body: { ...fixture("models"), data: [{ ...fixture("models").data[0], meta: { n_ctx: 16384 } }] } },
    "/props": {
      body: { ...fixture("props"), default_generation_settings: { n_ctx: 16384, params: { n_predict: -1 } } },
    },
  })
  assert.equal(result.models[0].context, 16384)
  assert.equal(result.models[0]._provenance.context, "llamacpp-props")
})

test("context 的每一级来源（源缺席时才轮到下一级，取到的都是最小非空值）", async () => {
  const cases = [
    {
      name: "1. 全都报同一个值 → 记 /props",
      routes: realRoutes(),
      want: 262144,
      from: "llamacpp-props",
    },
    {
      name: "2. /v1/models 不报上下文 → 仍取其它口的最小值（/props）",
      routes: { ...realRoutes(), "/v1/models": { body: modelsWithoutContext() } },
      want: 262144,
      from: "llamacpp-props",
    },
    {
      name: "3. /props 404 → /v1/status 的 context.native",
      routes: {
        ...realRoutes(),
        "/v1/models": { body: modelsWithoutContext() },
        "/props": { status: 404, body: {} },
      },
      want: 262144,
      from: "basalt-status",
    },
    {
      name: "4. /props 与 /v1/status 都 404 → /health max_context",
      routes: {
        "/v1/models": { body: modelsWithoutContext() },
        "/props": { status: 404, body: {} },
        "/v1/status": { status: 404, body: {} },
        "/health": { body: fixture("health") },
        "/metrics": { status: 404, body: {} },
      },
      want: 262144,
      from: "llamacpp-health",
    },
    {
      name: "5. 只有清单报 → openai-models",
      routes: { "/v1/models": { body: fixture("models") }, "/metrics": { status: 404, body: {} } },
      want: 262144,
      from: "openai-models",
    },
    {
      name: "6. 只剩 /metrics → metrics",
      routes: {
        "/v1/models": { body: modelsWithoutContext() },
        "/metrics": { body: { ...fixture("metrics"), engine: { ...fixture("metrics").engine, max_context: 131072 } } },
      },
      want: 131072,
      from: "metrics",
    },
    {
      name: "7. 一个口都不报 → 默认值",
      routes: {
        "/v1/models": { body: modelsWithoutContext() },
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

test("n_predict = -1（不限）→ min(默认输出上限, context)，provenance 标 default", async () => {
  const result = await probe(realRoutes())
  const model = result.models[0]
  assert.equal(model.nPredict, -1, "引擎原话是 -1")
  assert.equal(model.output, 16384)
  assert.equal(model._provenance.output, "default")
  // 上下文比它小的时候，夹到上下文
  const tight = await probe({
    ...realRoutes(),
    "/v1/models": { body: { ...fixture("models"), data: [{ ...fixture("models").data[0], meta: { n_ctx: 4096 } }] } },
    "/props": { status: 404, body: {} },
    "/v1/status": { body: { ...fixture("status"), context: undefined } },
    "/health": { body: { ...fixture("health"), max_context: undefined } },
    "/metrics": { status: 404, body: {} },
  })
  assert.equal(tight.models[0].context, 4096, "-1 时上下文取清单的 4096")
  assert.equal(tight.models[0].output, 4096, "输出被上下文夹住")
  assert.equal(tight.models[0]._provenance.output, "default")
})

test("n_predict = 8192 且 context 4096 → 夹到 4096，provenance 记 props + 被夹原因", async () => {
  const result = await probe({
    ...realRoutes(),
    "/v1/models": { body: { ...fixture("models"), data: [{ ...fixture("models").data[0], meta: { n_ctx: 4096 } }] } },
    "/props": {
      body: { ...fixture("props"), default_generation_settings: { n_ctx: 4096, params: { n_predict: 8192 } } },
    },
  })
  const model = result.models[0]
  assert.equal(model.context, 4096)
  assert.equal(model.output, 4096)
  assert.ok(model.output <= model.context)
  assert.equal(model.nPredict, 8192, "引擎原话保留")
  assert.equal(model._provenance.output, "llamacpp-props")
  assert.match(model._provenance.outputCapped, /≤context:4096/)
})

test("output = min(n_predict, options.outputTokens, context)：outputTokens 也是上界", async () => {
  const result = await probe(
    {
      ...realRoutes(),
      "/props": {
        body: { ...fixture("props"), default_generation_settings: { n_ctx: 65536, params: { n_predict: 65536 } } },
      },
    },
    { defaults: { contextTokens: 262144, outputTokens: 4096 } },
  )
  const model = result.models[0]
  assert.equal(model.output, 4096, "被 options.outputTokens 夹住")
  assert.equal(model.nPredict, 65536, "引擎原话保留")
  assert.equal(model._provenance.output, "llamacpp-props")
  assert.match(model._provenance.outputCapped, /≤outputTokens:4096/)
})

// —— reasoning：先读引擎的枚举 ——

test("reasoning_effort_levels 存在时 variants 恰好是引擎列的那几个", async () => {
  const discovery = await probe({
    ...realRoutes(),
    "/props": {
      body: {
        ...fixture("props"),
        chat_template_caps: {
          ...fixture("props").chat_template_caps,
          reasoning_effort_levels: ["low", "high"],
        },
      },
    },
  })
  assert.deepEqual(discovery.models[0].reasoningLevels, ["low", "high"])
  assert.deepEqual(discovery.models[0]._provenance.reasoningLevels, "llamacpp-props")
  const models = seatsOf(discovery)
  assert.deepEqual(Object.keys(models[`${MODEL}__chat`].variants), ["low", "high"])
  assert.equal(models[`${MODEL}__chat`].reasoning, true)
})

test("reasoning_effort_rejected 里的档位被剔除", async () => {
  const discovery = await probe({
    ...realRoutes(),
    "/props": {
      body: {
        ...fixture("props"),
        chat_template_caps: {
          ...fixture("props").chat_template_caps,
          reasoning_effort_levels: ["none", "low", "high", "ultra"],
          reasoning_effort_rejected: ["ultra"],
        },
      },
    },
  })
  const { levels, from } = reasoningLevelsOf(discovery.models[0], resolveOptions({}, {}))
  assert.equal(from, "props")
  assert.deepEqual(levels, ["none", "low", "high"])
  const models = seatsOf(discovery)
  assert.deepEqual(Object.keys(models[`${MODEL}__chat`].variants), ["none", "low", "high"])
})

test("引擎只声明 supports_reasoning_effort、没给枚举 → 用 options 的五档（Basalt 0.7.2 现状）", async () => {
  const discovery = await probe(realRoutes())
  const model = discovery.models[0]
  assert.equal(model.reasoning, true)
  assert.equal(model.reasoningLevels, undefined, "Basalt 0.7.2 的 /props 没有 reasoning_effort_levels")
  const { levels, from } = reasoningLevelsOf(model, resolveOptions({}, {}))
  assert.equal(from, "options")
  assert.deepEqual(levels, ["none", "low", "medium", "high", "max"])
  assert.deepEqual(Object.keys(seatsOf(discovery)[`${MODEL}__chat`].variants), [
    "none",
    "low",
    "medium",
    "high",
    "max",
  ])
})

test("引擎既不声明 supports_reasoning_effort 也不给枚举 → 不给 variants、reasoning=false", async () => {
  const discovery = await probe({
    ...realRoutes(),
    "/props": {
      body: {
        ...fixture("props"),
        chat_template_caps: { ...fixture("props").chat_template_caps, supports_reasoning_effort: undefined },
      },
    },
  })
  assert.equal(discovery.models[0].reasoning, false)
  assert.equal(discovery.models[0].reasoningLevels, undefined)
  const models = seatsOf(discovery)
  assert.deepEqual(models[`${MODEL}__chat`].variants, {})
  assert.equal(models[`${MODEL}__chat`].reasoning, false)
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

// —— 视觉与视频 ——

test("modalities.video=false → 输入不含 video；video=true 才加", async () => {
  const off = seatsOf(await probe(realRoutes()))
  assert.deepEqual(off[`${MODEL}__chat`].modalities.input, ["text", "image"])
  assert.equal(off[`${MODEL}__chat`].capabilities.input.video, false)

  const on = seatsOf(
    await probe({
      ...realRoutes(),
      "/props": { body: { ...fixture("props"), modalities: { vision: true, video: true } } },
    }),
  )
  assert.deepEqual(on[`${MODEL}__chat`].modalities.input, ["text", "image", "video"])
})

test("清单里的 architecture 只贡献 image，不贡献 video", () => {
  const parsed = openaiSource.endpoints[0].parse({
    data: [{ id: "x", architecture: { input_modalities: ["text", "image", "video"] } }],
  })
  assert.equal(parsed.models[0].image, true)
  assert.equal("video" in parsed.models[0], false, "视频只认 /props 明写 true")
})

// —— /metrics：JSON 与 Prometheus 文本两种形状 ——

test("/metrics 文本：白名单 gauge + label 里的 quant/kv/expert 都能解析", () => {
  const parsed = parsePrometheus(fixture("prometheus.txt"))
  assert.deepEqual(parsed, {
    "llamacpp:kv_cache_usage_ratio": 0.31,
    "llamacpp:tokens_predicted_total": 12345,
    "vllm:gpu_cache_usage_perc": 0.42,
    "vllm:num_requests_running": 3,
    process_resident_memory_bytes: 1234500000,
  })
  assert.equal("llamacpp:requests_processing" in parsed, false, "不在白名单里的一个都不许进来")
  assert.equal(Object.keys(parsed).length, WHITELIST.length)

  const labels = parseLabels(fixture("prometheus.txt"))
  assert.equal(labels.quant, "NVFP4")
  assert.equal(labels.kv, "nvfp4")
  assert.equal(labels.expert_slots, 5682)
  assert.equal(labels.expert_total, 10240)
  assert.equal(labels.batch_slots, 1)
})

test("/metrics 文本：没有可解析的东西 → 贡献空对象（等于没探到），不报错", () => {
  const text = "# HELP foo bar\nfoo_metric 1\nbar_metric{a=\"b\"} 2\n"
  assert.deepEqual(parsePrometheus(text), {})
  assert.deepEqual(parseLabels(text), {})
  assert.deepEqual(metricsSource.endpoints[0].parse(text, { text }), {})
})

test("/metrics 文本：格式错乱不抛，坏行跳过", () => {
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
  assert.deepEqual(parseLabels(text), {})
  assert.deepEqual(parsePrometheus(""), {})
  assert.deepEqual(parsePrometheus(undefined), {})
})

test("/metrics 文本：discovery 里也能拿到 quant / kv / expert（label 是唯一来源）", async () => {
  const result = await probe({
    ...realRoutes(),
    "/metrics": { raw: fixture("prometheus.txt") },
  })
  const model = result.models[0]
  assert.equal(model.context, 262144, "文本口没报上下文，上下文仍来自清单/其它口")
  assert.equal(model.quant, "NVFP4")
  assert.equal(model.kv, "nvfp4")
  assert.equal(model._provenance.quant, "metrics")
  assert.equal(result.engine.quant, "NVFP4")
  assert.equal(result.engine.expertSlots, 5682)
  assert.equal(result.engine.expertTotal, 10240)
  assert.equal(result.metrics["llamacpp:kv_cache_usage_ratio"], 0.31)
  assert.equal(result.errors.some((line) => line.includes("/metrics")), false, "/metrics 是纯补充口")
})

test("/metrics JSON：quant / kv / expert / 上下文都能解析", async () => {
  const result = await probe(realRoutes())
  const model = result.models[0]
  assert.equal(model.quant, "NVFP4")
  assert.equal(model.kv, "nvfp4")
  assert.equal(model._provenance.quant, "metrics")
  assert.equal(result.engine.quant, "NVFP4")
  assert.equal(result.engine.expertSlots, 5682)
  assert.equal(result.engine.expertTotal, 10240)
  assert.equal(result.engine.logitBias, 248320)
  assert.equal(result.engine.batchSlots, 1)
  assert.equal(result.engine.spec, 8)
  assert.equal(result.engine.mtpMax, 8)
  assert.equal(result.engine.elasticKvCeiling, 262144)
  assert.equal(result.engine.vramFreeMib, 864)
})

test("/metrics 是 JSON 但没有 engine 块 → 贡献空对象，不报错", async () => {
  const result = await probe({
    ...realRoutes(),
    "/metrics": { body: { live: { state: "idle" } } },
  })
  assert.equal(result.ok, true)
  assert.equal(result.engine, null)
  assert.equal(result.models[0].quant, "")
  assert.equal(result.errors.some((line) => line.includes("/metrics")), false)
})

// —— 全局事实：方言 / 并发 / 结构化输出 ——

test("/v1/status：dialects / 并发 / 结构化输出 / last_timings 都进 discovery", async () => {
  const result = await probe(realRoutes())
  assert.deepEqual(result.dialects, ["/v1/chat/completions", "/v1/messages", "/v1/responses"])
  assert.equal(result.maxConcurrency, 1)
  assert.deepEqual(result.structuredOutput, { formats: ["json_object", "json_schema"], constrainedDecoding: true })
  assert.deepEqual(result.seats, { chat: true, messages: true, responses: true })
})

test("没有 /v1/status（llama.cpp）：其余口照常出模型，只是没有方言/结构化输出", async () => {
  const result = await probe({
    "/v1/models": { body: fixture("models") },
    "/props": { body: fixture("props") },
    "/health": { body: fixture("health") },
  })
  assert.equal(result.ok, true)
  assert.equal(result.dialects, null)
  assert.equal(result.structuredOutput, null)
  assert.deepEqual(result.seats, { chat: true, messages: true, responses: true }, "引擎不说就按三种都支持")
  assert.equal(result.maxConcurrency, 1, "/props total_slots 顶上")
  assert.equal(result.models[0].context, 262144)
  assert.equal(result.models[0].tools, true)
})

// —— openai 清单口 parse ——

test("openai 清单口 parse：meta.n_ctx / max_model_len / max_context_length 都认", () => {
  const parse = openaiSource.endpoints[0].parse
  assert.equal(parse(fixture("models")).models[0].context, 262144)
  assert.equal(parse({ data: [{ id: "qwen-vllm", max_model_len: 32768 }] }).models[0].context, 32768)
  assert.equal(parse({ data: [{ id: "qwen-lms", max_context_length: 8192 }] }).models[0].context, 8192)
  assert.deepEqual(parse({}).models, [])
  // 加载态：status.value / asleep 两处都认
  assert.equal(parse({ data: [{ id: "a", status: { value: "loaded" } }] }).models[0].loaded, true)
  assert.equal(parse({ data: [{ id: "a", asleep: true }] }).models[0].loaded, false)
})
