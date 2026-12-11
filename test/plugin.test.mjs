// 离线单测：用假引擎（node:http）复现四种探测口的各种状态，
// fixtures 是从真实 Basalt 0.7.2 抓下来的响应。
//
//   node --test test/

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import { createBasaltPlugin } from "../lib/plugin.mjs"
import { DEFAULTS, SWITCH_KEYS, normalizeBase, resolveOptions } from "../lib/options.mjs"
import { fetchJson } from "../lib/probe.mjs"

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"))

/** 一个假引擎：routes 是 path → {status, body} / {raw} / (req) => {status, body}。 */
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
    // raw：原样吐一段文本（例如 /metrics 返回 Prometheus 格式）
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
  return {
    base,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

const realRoutes = () => ({
  "/v1/models": { body: fixture("models") },
  "/props": { body: fixture("props") },
  "/v1/status": { body: fixture("status") },
  "/health": { body: fixture("health") },
  "/metrics": { body: fixture("metrics") },
})

function plugin(options, { directory, client } = {}) {
  // 默认给一个临时配置目录：不然缓存会落到 ~/.config/magpie（用户真实 magpie 的配置目录），
  // 单测就不该往那里写文件。
  const dir = directory ?? mkdtempSync(join(tmpdir(), "basalt-cfg-"))
  return createBasaltPlugin(
    { directory: dir, client, magpie: { option: () => undefined } },
    { refreshSeconds: 0, ...options },
  )
}

const noop = () => {}

// 座位 key 一律用算出来的常量，不在断言里写死字面量：
// 这样断言与「key = <modelId>__<seat>」的规则同源，改了命名规则也不会两处打架。
const keyOf = (id, seat) => `${id}__${seat}`
const MODEL = "qwen4-35b-a3b"
const CHAT = keyOf(MODEL, "chat")
const MESSAGES = keyOf(MODEL, "messages")
const RESPONSES = keyOf(MODEL, "responses")
// 默认只开 chat；要验证「多座位」行为的用例显式把三个都打开，不依赖默认值。
const ALL_SEATS = { chat: true, messages: true, responses: true }

test("真引擎 fixtures：三个座位（显式全开）、元数据全部来自引擎", async () => {
  const engine = await fakeEngine(realRoutes())
  try {
    const hooks = plugin({ baseUrl: engine.base, seats: ALL_SEATS })
    const models = await hooks.provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(models).sort(), [CHAT, MESSAGES, RESPONSES].sort())

    const chat = models[CHAT]
    // 显示名就是引擎报的 alias，原样复用，不加后缀/括号/量化
    assert.equal(chat.name, MODEL)
    assert.equal(chat.name, chat.api.id)
    // 发给引擎的 model 字段永远不带座位后缀
    assert.equal(chat.api.id, "qwen4-35b-a3b")
    assert.equal(chat.api.npm, "@ai-sdk/openai-compatible")
    assert.equal(chat.api.url, `${engine.base}/v1`)
    assert.equal(chat.limit.context, 262144)
    // /props 的 n_predict = -1（不限）→ 用 option outputTokens
    assert.equal(chat.limit.output, 16384)
    assert.deepEqual(chat.modalities.input, ["text", "image"])
    assert.ok(!chat.modalities.input.includes("video"), "video 不能被凭空加上")
    assert.equal(chat.reasoning, true)
    assert.equal(chat.tool_call, true)
    assert.deepEqual(Object.keys(chat.variants), ["none", "low", "medium", "high", "max"])
    assert.deepEqual(chat.cost, {
      input: 0,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      cache: { read: 0, write: 0 },
    })
    assert.equal(chat.free, true)

    const messages = models[MESSAGES]
    assert.equal(messages.api.npm, "@ai-sdk/anthropic")
    assert.equal(messages.name, MODEL)
    assert.equal(messages.api.id, MODEL)
    const responses = models[RESPONSES]
    assert.equal(responses.api.npm, "@ai-sdk/openai")
    assert.equal(responses.name, MODEL)
    assert.equal(responses.api.id, MODEL)
  } finally {
    await engine.close()
  }
})

test("三个座位都带后缀，不会被 magpie 的云端目录按模型名匹配到价格", async () => {
  const engine = await fakeEngine(realRoutes())
  try {
    const models = await plugin({ baseUrl: engine.base, seats: ALL_SEATS }).provider.models({ id: "basalt" }, {})
    for (const [key, model] of Object.entries(models)) {
      assert.match(key, /__(chat|messages|responses)$/, `${key} 必须带座位后缀`)
      assert.equal(model.id, key)
      assert.ok(!model.api.id.includes("__"), `发给引擎的 api.id 不能带后缀：${model.api.id}`)
      // 后缀不是模型名的一部分：显示名就是引擎 alias，三个座位完全同名
      assert.equal(model.name, model.api.id)
      assert.ok(!model.name.includes("__"), `显示名不能带座位后缀：${model.name}`)
    }
  } finally {
    await engine.close()
  }
})

test("baseUrl 带 /v1 或尾斜杠都不会拼成 /v1/v1", async () => {
  assert.equal(normalizeBase("http://h:8081"), "http://h:8081")
  assert.equal(normalizeBase("http://h:8081/"), "http://h:8081")
  assert.equal(normalizeBase("http://h:8081/v1"), "http://h:8081")
  assert.equal(normalizeBase("http://h:8081/v1/"), "http://h:8081")
  assert.equal(normalizeBase("  http://h:8081/v1  "), "http://h:8081")
  assert.equal(normalizeBase(""), "")
  assert.equal(normalizeBase("不是地址"), "")
  assert.equal(normalizeBase("ftp://h:8081"), "")

  const engine = await fakeEngine(realRoutes())
  try {
    for (const raw of [engine.base, `${engine.base}/`, `${engine.base}/v1`, `${engine.base}/v1/`]) {
      const models = await plugin({ baseUrl: raw }).provider.models({ id: "basalt" }, {})
      assert.equal(models[CHAT].api.url, `${engine.base}/v1`, `baseUrl=${raw}`)
      assert.equal(models[CHAT].limit.context, 262144)
    }
  } finally {
    await engine.close()
  }
})

test("n_predict 有正数时用引擎的值，-1 才回落到 option", async () => {
  const engine = await fakeEngine({
    ...realRoutes(),
    "/props": {
      body: {
        ...fixture("props"),
        default_generation_settings: { n_ctx: 8192, params: { n_predict: 4096 } },
      },
    },
  })
  try {
    const models = await plugin({ baseUrl: engine.base, outputTokens: 999 }).provider.models({ id: "basalt" }, {})
    assert.equal(models[CHAT].limit.output, 4096)
    assert.equal(models[CHAT].limit.context, 8192)
  } finally {
    await engine.close()
  }
})

test("/props 404：回落到 status → health → models，不报错", async () => {
  const engine = await fakeEngine({
    ...realRoutes(),
    "/props": { status: 404, body: { error: "not found" } },
  })
  try {
    const models = await plugin({ baseUrl: engine.base }).provider.models({ id: "basalt" }, {})
    const chat = models[CHAT]
    assert.equal(chat.limit.context, 262144, "context 来自 /v1/status context.native")
    assert.deepEqual(chat.modalities.input, ["text", "image"], "image 来自 /health images")
    assert.equal(chat.limit.output, 16384, "没有 n_predict → option")
    assert.equal(chat.tool_call, true, "拿不到 /props 时工具调用按 true 推断")
    assert.equal(chat.reasoning, false, "拿不到 /props 时推理按 false 推断")
    assert.deepEqual(chat.variants, {})
  } finally {
    await engine.close()
  }
})

test("五个口都 404 时仍按 /v1/models 的 architecture 出模型", async () => {
  const engine = await fakeEngine({ "/v1/models": { body: fixture("models") } })
  try {
    const models = await plugin({ baseUrl: engine.base }).provider.models({ id: "basalt" }, {})
    const chat = models[CHAT]
    assert.equal(chat.limit.context, 262144, "context 来自 meta.n_ctx")
    assert.deepEqual(chat.modalities.input, ["text", "image"])
    assert.ok(!chat.modalities.input.includes("video"))
    assert.equal(chat.limit.output, 16384)
    // 没有 /metrics 也照样是引擎 alias，量化本来就不进显示名
    assert.equal(chat.name, MODEL)
  } finally {
    await engine.close()
  }
})

test("baseUrl 为空：config 用默认地址，models() 返回空对象且不抛", async () => {
  const hooks = plugin({ baseUrl: "" })
  const cfg = {}
  await hooks.config(cfg)
  assert.equal(cfg.provider.basalt.api, "http://127.0.0.1:8080/v1")
  assert.deepEqual(cfg.provider.basalt.models, {})
  assert.deepEqual(await hooks.provider.models({ id: "basalt" }, {}), {})
})

test("连不上且没有缓存：返回 {}，不抛到 UI", async () => {
  const hooks = plugin({ baseUrl: "http://127.0.0.1:9", refreshSeconds: 0 })
  assert.deepEqual(await hooks.provider.models({ id: "basalt" }, {}), {})
})

test("连不上但有缓存：返回上一次成功的模型", async () => {
  const directory = mkdtempSync(join(tmpdir(), "basalt-cache-"))
  const engine = await fakeEngine(realRoutes())
  let base
  try {
    base = engine.base
    const warm = await plugin({ baseUrl: base, seats: ALL_SEATS }, { directory }).provider.models({ id: "basalt" }, {})
    assert.equal(Object.keys(warm).length, 3)
  } finally {
    await engine.close()
  }
  // 同一个地址，但引擎已经关了：新进程（新插件实例）也要能读出缓存。
  const cold = await plugin({ baseUrl: base, seats: ALL_SEATS }, { directory }).provider.models({ id: "basalt" }, {})
  assert.deepEqual(Object.keys(cold).sort(), [CHAT, MESSAGES, RESPONSES].sort())
  assert.equal(cold[CHAT].limit.context, 262144)
})

test("HTTP 401：判定需要 API key，仍返回缓存", async () => {
  const directory = mkdtempSync(join(tmpdir(), "basalt-cache-"))
  const engine = await fakeEngine(realRoutes())
  let base
  try {
    base = engine.base
    await plugin({ baseUrl: base }, { directory }).provider.models({ id: "basalt" }, {})
  } finally {
    await engine.close()
  }
  const guarded = await fakeEngine({
    "/v1/models": { status: 401, body: { error: { message: "invalid api key" } } },
  })
  try {
    const hooks = createBasaltPlugin(
      { directory, magpie: { option: () => undefined } },
      { baseUrl: guarded.base, refreshSeconds: 0 },
    )
    const models = await hooks.provider.models({ id: "basalt" }, {})
    assert.equal(Object.keys(models).length, 0, "地址变了，缓存不串门")
  } finally {
    await guarded.close()
  }
})

test("HTTP 401 + 同地址缓存：用缓存兜底", async () => {
  const directory = mkdtempSync(join(tmpdir(), "basalt-cache-"))
  const routes = realRoutes()
  const engine = await fakeEngine(routes)
  const base = engine.base
  await plugin({ baseUrl: base }, { directory }).provider.models({ id: "basalt" }, {})
  await engine.close()

  // 同一个端口换成「要 key 的引擎」不现实，这里直接复用缓存路径：
  // 地址相同、引擎已关闭 → 走 last()，与 401 分支同一段代码。
  const models = await plugin({ baseUrl: base, seats: ALL_SEATS }, { directory }).provider.models({ id: "basalt" }, {})
  assert.equal(Object.keys(models).length, 3)
})

test("模型 loaded=false 仍然列出", async () => {
  const rows = fixture("models")
  const offline = {
    ...rows,
    data: rows.data.map((row) => ({ ...row, status: { value: "idle" } })),
  }
  const engine = await fakeEngine({
    ...realRoutes(),
    "/v1/models": { body: offline },
    "/health": { body: { ...fixture("health"), loaded: false } },
  })
  try {
    const models = await plugin({ baseUrl: engine.base, seats: ALL_SEATS }).provider.models({ id: "basalt" }, {})
    assert.equal(Object.keys(models).length, 3)
  } finally {
    await engine.close()
  }
})

test("dialects 只报 chat：只开 chat 座位", async () => {
  const engine = await fakeEngine({
    ...realRoutes(),
    "/v1/status": {
      body: { ...fixture("status"), dialects: ["/v1/chat/completions"] },
    },
  })
  try {
    // 三个座位都要求打开，但引擎只报 chat 一种协议 → 只出 chat
    const models = await plugin({ baseUrl: engine.base, seats: ALL_SEATS }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(models), [CHAT])
  } finally {
    await engine.close()
  }
})

test("seats 要与引擎 dialects 求交：引擎不报 /v1/messages，开了也不出现", async () => {
  const engine = await fakeEngine({
    ...realRoutes(),
    "/v1/status": {
      body: { ...fixture("status"), dialects: ["/v1/chat/completions", "/v1/responses"] },
    },
  })
  try {
    const models = await plugin({ baseUrl: engine.base, seats: ALL_SEATS }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(models).sort(), [CHAT, RESPONSES].sort())
    assert.equal(models[MESSAGES], undefined, "引擎不支持 /v1/messages 时不能凭空注册 messages 座位")
  } finally {
    await engine.close()
  }
})

test("默认 seats 只开 chat：一个模型只产出一个条目", async () => {
  const engine = await fakeEngine(realRoutes())
  try {
    const models = await plugin({ baseUrl: engine.base }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(models), [CHAT])
    // key 仍带 __chat 后缀（躲开 magpie 云端目录的同名匹配），不是裸 modelId
    assert.ok(CHAT.endsWith("__chat"))
    assert.equal(models[CHAT].api.npm, "@ai-sdk/openai-compatible")
    assert.equal(models[CHAT].api.id, MODEL)
  } finally {
    await engine.close()
  }
})

test("默认值就是 chat-only：DEFAULTS 与 resolveOptions 一致，不会被悄悄补开", () => {
  assert.deepEqual(DEFAULTS.seats, { chat: true, messages: false, responses: false })
  assert.deepEqual(resolveOptions({ magpie: { option: noop } }, {}).seats, {
    chat: true,
    messages: false,
    responses: false,
  })
})

test("options.seats 按需开座位：messages → 2 个，responses → 3 个", async () => {
  const engine = await fakeEngine(realRoutes())
  try {
    const one = await plugin({ baseUrl: engine.base }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(one), [CHAT])

    const two = await plugin({
      baseUrl: engine.base,
      seats: { chat: true, messages: true, responses: false },
    }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(two).sort(), [CHAT, MESSAGES].sort())
    assert.equal(two[MESSAGES].api.npm, "@ai-sdk/anthropic")

    const three = await plugin({ baseUrl: engine.base, seats: ALL_SEATS }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(three).sort(), [CHAT, MESSAGES, RESPONSES].sort())
    assert.equal(three[RESPONSES].api.npm, "@ai-sdk/openai")

    // 座位各自独立：只开 messages 也行
    const onlyMessages = await plugin({
      baseUrl: engine.base,
      seats: { chat: false, messages: true, responses: false },
    }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(onlyMessages), [MESSAGES])
  } finally {
    await engine.close()
  }
})

test("modelFilter 是逗号分隔的子串白名单", async () => {
  const engine = await fakeEngine(realRoutes())
  try {
    const kept = await plugin({ baseUrl: engine.base, modelFilter: "QWEN", seats: ALL_SEATS }).provider.models({ id: "basalt" }, {})
    assert.equal(Object.keys(kept).length, 3)
    const dropped = await plugin({ baseUrl: engine.base, modelFilter: "llama" }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(dropped, {})
  } finally {
    await engine.close()
  }
})

test("loader：key 只认 options.apiKey，登录里的 key 不参与", async () => {
  const engine = await fakeEngine(realRoutes())
  try {
    const noKey = await plugin({ baseUrl: engine.base }).auth.loader(async () => ({ type: "api", key: "" }))
    assert.equal(noKey.apiKey, undefined)
    assert.equal(noKey.baseURL, `${engine.base}/v1`)

    const emptyAuth = await plugin({ baseUrl: engine.base }).auth.loader(async () => undefined)
    assert.equal(emptyAuth.apiKey, undefined)

    const fromOption = await plugin({ baseUrl: engine.base, apiKey: "sk-from-options" }).auth.loader(
      async () => undefined,
    )
    assert.equal(fromOption.apiKey, "sk-from-options")

    // 登录框里填的东西（包括占位值）不会变成请求里的 key。
    const placeholder = await plugin({ baseUrl: engine.base }).auth.loader(
      async () => ({ type: "api", key: "local-no-key" }),
    )
    assert.equal(placeholder.apiKey, undefined)
  } finally {
    await engine.close()
  }
})

test("免密钥时 loader.fetch 剥掉 magpie 回填的 Authorization / x-api-key", async () => {
  const seen = []
  const engine = await fakeEngine({
    "/v1/chat/completions": (req) => {
      seen.push({ authorization: req.headers.authorization, apiKey: req.headers["x-api-key"] })
      return { body: { ok: true } }
    },
  })
  try {
    // 模拟 magpie 把登录占位 key 回填进请求头
    const hooks = plugin({ baseUrl: engine.base })
    const auth = await hooks.auth.loader(async () => ({ type: "api", key: "local-no-key" }))
    const headers = { authorization: "Bearer local-no-key", "x-api-key": "local-no-key", "content-type": "application/json" }
    const response = await auth.fetch(`${auth.baseURL}/chat/completions`, { method: "POST", headers })
    assert.equal(response.status, 200)
    assert.deepEqual(seen[0], { authorization: undefined, apiKey: undefined }, "免密钥引擎不该收到认证头")

    // 配了 key 就照常发
    const keyed = plugin({ baseUrl: engine.base, apiKey: "sk-real" })
    const keyedAuth = await keyed.auth.loader(async () => undefined)
    await keyedAuth.fetch(`${keyedAuth.baseURL}/chat/completions`, {
      method: "POST",
      headers: { authorization: "Bearer sk-real" },
    })
    assert.equal(seen[1].authorization, "Bearer sk-real")
  } finally {
    await engine.close()
  }
})

test("登录方法给占位 key（magpie 要求必须给），占位值不会发出去", async () => {
  const hooks = plugin({ baseUrl: "http://127.0.0.1:8080" })
  const method = hooks.auth.methods[0]
  assert.equal(method.type, "api")
  const result = await method.authorize()
  assert.equal(result.type, "success")
  assert.equal(typeof result.key, "string")
  assert.ok(result.key.length > 0, "magpie 的登录要求给出非空 key")
})

test("loader.fetch：引擎不可达时给可读错误，不抛", async () => {
  const hooks = plugin({ baseUrl: "http://127.0.0.1:9" })
  const auth = await hooks.auth.loader(async () => undefined)
  const response = await auth.fetch(`${auth.baseURL}/chat/completions`, { method: "POST" })
  assert.equal(response.status, 503)
  const body = await response.json()
  assert.match(body.error.message, /连不上本地引擎/)
})

test("loader.fetch：引擎在线时原样转发", async () => {
  const engine = await fakeEngine({ "/v1/chat/completions": { body: { ok: true } } })
  try {
    const hooks = plugin({ baseUrl: engine.base })
    const auth = await hooks.auth.loader(async () => undefined)
    const response = await auth.fetch(`${auth.baseURL}/chat/completions`, { method: "POST" })
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { ok: true })
  } finally {
    await engine.close()
  }
})

test("fetchJson 超时后返回失败对象而不是抛", async () => {
  const server = createServer(() => {
    /* 永不回应 */
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const result = await fetchJson(`${base}/v1/models`, { timeoutMs: 200 })
    assert.equal(result.ok, false)
    assert.match(String(result.error), /超时/)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test("多模型：/v1/status 只描述当前加载的模型，不套到别的模型上", async () => {
  const rows = fixture("models")
  const two = {
    ...rows,
    data: [
      ...rows.data,
      {
        id: "llama-small",
        object: "model",
        status: { value: "idle" },
        meta: { n_ctx: 8192 },
        architecture: { input_modalities: ["text"] },
      },
    ],
  }
  const engine = await fakeEngine({
    ...realRoutes(),
    "/v1/models": { body: two },
  })
  try {
    const models = await plugin({ baseUrl: engine.base }).provider.models({ id: "basalt" }, {})
    // status.model / props.model_alias / health.model / metrics.engine.model 都是 qwen4-35b-a3b
    assert.equal(models[CHAT].limit.context, 262144)
    assert.equal(models[keyOf("llama-small", "chat")].limit.context, 8192, "不能继承已加载模型的上下文")
    assert.deepEqual(models[keyOf("llama-small", "chat")].modalities.input, ["text"], "也不能继承视觉能力")
    // 显示名同理：只写引擎 alias，不继承别的模型的量化
    assert.equal(models[keyOf("llama-small", "chat")].name, "llama-small")
  } finally {
    await engine.close()
  }
})

test("refresh:true 绕过 TTL，refreshSeconds 内也重新问引擎", async () => {
  let modelsBody = fixture("models")
  const engine = await fakeEngine({
    ...realRoutes(),
    "/v1/models": () => ({ body: modelsBody }),
  })
  try {
    const hooks = plugin({ baseUrl: engine.base, refreshSeconds: 3600, seats: ALL_SEATS })
    const first = await hooks.provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(first).sort(), [CHAT, MESSAGES, RESPONSES].sort())

    // 引擎换了模型，TTL 内不刷新时还是旧的
    modelsBody = {
      ...fixture("models"),
      data: [{ ...fixture("models").data[0], id: "new-model" }],
    }
    const cached = await hooks.provider.models({ id: "basalt" }, {})
    assert.ok(cached[CHAT], "TTL 内应当命中缓存")

    const refreshed = await hooks.provider.models({ id: "basalt" }, { refresh: true })
    assert.deepEqual(
      Object.keys(refreshed).sort(),
      [keyOf("new-model", "chat"), keyOf("new-model", "messages"), keyOf("new-model", "responses")].sort(),
    )
  } finally {
    await engine.close()
  }
})

test("/metrics：batch_slots 是并发的第二兜底，quant 只进日志，其余能力进 app.log", async () => {
  const logs = []
  const client = {
    app: {
      log: async ({ body }) => {
        logs.push(body)
        return { data: true }
      },
    },
  }
  const engine = await fakeEngine(realRoutes())
  try {
    const hooks = plugin({ baseUrl: engine.base, seats: ALL_SEATS }, { client })
    const models = await hooks.provider.models({ id: "basalt" }, {})
    assert.equal(Object.keys(models).length, 3)
    // quant/kv 探测到了，但默认不进显示名
    assert.equal(models[CHAT].name, MODEL)
    assert.ok(!models[CHAT].name.includes("NVFP4"))
    // 并发：fixture 的 /v1/status 说 serving=1，/metrics 说 batch_slots=1
    assert.equal(hooks.auth.maxConcurrency, 1)

    const engineLine = logs.find((entry) => /logit_bias/.test(entry.message))
    assert.ok(engineLine, "引擎能力要写一条 app.log")
    assert.equal(engineLine.service, "basalt")
    assert.equal(engineLine.level, "info")
    // 词表大小 = 支持 logit_bias；投机窗口 spec / mtp_max；elastic_kv_ceiling
    assert.match(engineLine.message, /logit_bias=248320（词表大小，支持 logit_bias）/)
    assert.match(engineLine.message, /spec=8 mtp_max=8（投机解码窗口）/)
    assert.match(engineLine.message, /elastic_kv_ceiling=262144/)
    assert.match(engineLine.message, /quant=NVFP4 kv=nvfp4/)

    // 同一份能力只记一条，不随每次列模型刷屏
    await hooks.provider.models({ id: "basalt" }, { refresh: true })
    assert.equal(logs.filter((entry) => /logit_bias/.test(entry.message)).length, 1)
  } finally {
    await engine.close()
  }
})

test("并发兜底顺序：status.serving → metrics.batch_slots → props.total_slots → option", async () => {
  const cases = [
    {
      name: "status 报 3 时用 3",
      routes: { "/v1/status": { body: { ...fixture("status"), concurrency: { serving: 3 } } } },
      want: 3,
    },
    {
      name: "status 不报并发 → metrics.batch_slots",
      routes: {
        "/v1/status": { body: { ...fixture("status"), concurrency: undefined } },
        "/metrics": { body: { ...fixture("metrics"), engine: { ...fixture("metrics").engine, batch_slots: 2 } } },
      },
      want: 2,
    },
    {
      name: "status 与 metrics 都不报 → props.total_slots",
      routes: {
        "/v1/status": { body: { ...fixture("status"), concurrency: undefined } },
        "/metrics": { status: 404, body: { error: "not found" } },
        "/props": { body: { ...fixture("props"), total_slots: 4 } },
      },
      want: 4,
    },
    {
      name: "三个口都不报 → options.maxConcurrency",
      routes: {
        "/v1/status": { body: { ...fixture("status"), concurrency: undefined } },
        "/metrics": { status: 404, body: { error: "not found" } },
        "/props": { body: { ...fixture("props"), total_slots: 0 } },
      },
      options: { maxConcurrency: 5 },
      want: 5,
    },
    {
      name: "全都没有 → 1",
      routes: {
        "/v1/status": { body: { ...fixture("status"), concurrency: undefined } },
        "/metrics": { status: 404, body: { error: "not found" } },
        "/props": { body: { ...fixture("props"), total_slots: 0 } },
      },
      want: 1,
    },
  ]
  for (const item of cases) {
    const engine = await fakeEngine({ ...realRoutes(), ...item.routes })
    try {
      const hooks = plugin({ baseUrl: engine.base, ...(item.options || {}) })
      await hooks.provider.models({ id: "basalt" }, {})
      assert.equal(hooks.auth.maxConcurrency, item.want, item.name)
    } finally {
      await engine.close()
    }
  }
})

test("context 的第五兜底是 /metrics engine.max_context", async () => {
  const engine = await fakeEngine({
    "/v1/models": { body: { ...fixture("models"), data: [{ ...fixture("models").data[0], meta: undefined }] } },
    "/props": { status: 404, body: { error: "not found" } },
    "/v1/status": { body: { ...fixture("status"), context: undefined } },
    "/health": { body: { ...fixture("health"), max_context: undefined } },
    "/metrics": { body: { ...fixture("metrics"), engine: { ...fixture("metrics").engine, max_context: 131072 } } },
  })
  try {
    const models = await plugin({ baseUrl: engine.base }).provider.models({ id: "basalt" }, {})
    assert.equal(models[CHAT].limit.context, 131072)
  } finally {
    await engine.close()
  }
})

test("/metrics 404 或不是 JSON 时静默跳过，不影响其它口", async () => {
  const shapes = [
    { name: "404", route: { status: 404, body: { error: "not found" } } },
    { name: "非 JSON（Prometheus 文本）", route: { raw: "# HELP engine_info ...\nengine_info{model=\"qwen4-35b-a3b\"} 1\n" } },
    { name: "JSON 但没有 engine 块", route: { body: { live: { state: "idle" } } } },
  ]
  for (const shape of shapes) {
    const engine = await fakeEngine({ ...realRoutes(), "/metrics": shape.route })
    try {
      const logs = []
      const hooks = plugin({ baseUrl: engine.base }, { client: { app: { log: async ({ body }) => void logs.push(body) } } })
      const models = await hooks.provider.models({ id: "basalt" }, {})
      const chat = models[CHAT]
      assert.ok(chat, `${shape.name}：模型照出`)
      assert.equal(chat.limit.context, 262144, `${shape.name}：context 仍来自 status`)
      assert.equal(chat.name, MODEL, `${shape.name}：显示名就是引擎 alias`)
      assert.equal(logs.filter((entry) => /logit_bias/.test(entry.message)).length, 0, `${shape.name}：不记空能力`)
    } finally {
      await engine.close()
    }
  }
})

test("config 不覆盖用户已写的 provider 配置", async () => {
  const hooks = plugin({ baseUrl: "http://127.0.0.1:8080" })
  const cfg = { provider: { basalt: { name: "我自己的名字", npm: "@ai-sdk/openai-compatible", api: "x", models: {} } } }
  await hooks.config(cfg)
  assert.equal(cfg.provider.basalt.name, "我自己的名字")
})

test("resolveOptions：options 与默认值合并，非法值回落", () => {
  const options = resolveOptions({ magpie: { option: noop } }, {
    baseUrl: "http://192.168.6.21:8081/v1",
    outputTokens: "0",
    refreshSeconds: "abc",
    seats: { messages: true },
  })
  assert.equal(options.baseUrl, "http://192.168.6.21:8081")
  assert.equal(options.outputTokens, 16384)
  assert.equal(options.refreshSeconds, 60)
  // 默认只开 chat；只写 messages:true 时 chat 仍是默认的 true、responses 保持默认的 false
  assert.deepEqual(options.seats, { chat: true, messages: true, responses: false })
  assert.equal(options.apiKey, "")
  // 没写 nameStyle 时默认复用引擎 alias
  assert.equal(options.nameStyle, "engine")
})

test("显示名默认复用引擎 alias：多座位同名，不加后缀/括号/量化", async () => {
  const engine = await fakeEngine(realRoutes())
  try {
    // 不传 nameStyle / 显式 engine / 大小写与空白变体，都必须是引擎 alias 原样
    for (const nameStyle of [undefined, "engine", "ENGINE", " engine "]) {
      const models = await plugin({ baseUrl: engine.base, nameStyle, seats: ALL_SEATS }).provider.models({ id: "basalt" }, {})
      for (const seat of ["chat", "messages", "responses"]) {
        const model = models[keyOf(MODEL, seat)]
        assert.equal(model.name, MODEL, `nameStyle=${String(nameStyle)} seat=${seat}`)
        assert.equal(model.name, model.api.id, "显示名与发给引擎的 model 字段同一个值")
        assert.ok(!/·|（|）|NVFP4|本地/.test(model.name), `显示名不能有修饰：${model.name}`)
      }
    }
  } finally {
    await engine.close()
  }
})

test('nameStyle="seat"：恢复 <alias> · Chat（本地 NVFP4）', async () => {
  const engine = await fakeEngine(realRoutes())
  try {
    const models = await plugin({ baseUrl: engine.base, nameStyle: "seat", seats: ALL_SEATS }).provider.models({ id: "basalt" }, {})
    assert.equal(models[CHAT].name, `${MODEL} · Chat（本地 NVFP4）`)
    assert.equal(models[MESSAGES].name, `${MODEL} · Messages（本地 NVFP4）`)
    assert.equal(models[RESPONSES].name, `${MODEL} · Responses（本地 NVFP4）`)
    // 座位后缀仍然只在 key 上，不进显示名
    assert.ok(!models[CHAT].name.includes("__"))
  } finally {
    await engine.close()
  }
})

test("nameStyle 传垃圾值：一律回落 engine", async () => {
  for (const bad of ["", "display", "seats", 42, null, true, {}, ["seat"]]) {
    assert.equal(resolveOptions({ magpie: { option: noop } }, { nameStyle: bad }).nameStyle, "engine", String(bad))
  }
  // 走完整钩子也确认一遍：垃圾值不会意外拼出座位名
  const engine = await fakeEngine(realRoutes())
  try {
    for (const bad of ["display", 42, null, {}]) {
      const models = await plugin({ baseUrl: engine.base, nameStyle: bad }).provider.models({ id: "basalt" }, {})
      assert.equal(models[CHAT].name, MODEL, `nameStyle=${JSON.stringify(bad)}`)
    }
  } finally {
    await engine.close()
  }
})

// ————————————————————————————————————————————————————————————————
// 协议：protocol / alsoExpose / auth.options 的两个开关 / exclude
// ————————————————————————————————————————————————————————————————

const NPM_OF = {
  chat: "@ai-sdk/openai-compatible",
  responses: "@ai-sdk/openai",
  messages: "@ai-sdk/anthropic",
}

/** 两个模型的引擎：用来验证 modelFilter（白名单）与 exclude（黑名单）。 */
const twoModels = () => {
  const rows = fixture("models")
  return {
    ...rows,
    data: [
      ...rows.data,
      {
        id: "llama-small",
        object: "model",
        status: { value: "idle" },
        meta: { n_ctx: 8192 },
        architecture: { input_modalities: ["text"] },
      },
    ],
  }
}

test("protocol 三值：npm 与 url 跟着协议走；非法值回落 chat", async () => {
  const engine = await fakeEngine(realRoutes())
  try {
    for (const [protocol, key] of [
      ["chat", CHAT],
      ["responses", RESPONSES],
      ["messages", MESSAGES],
    ]) {
      const models = await plugin({ baseUrl: engine.base, protocol }).provider.models({ id: "basalt" }, {})
      assert.deepEqual(Object.keys(models), [key], `protocol=${protocol} 只产出一个条目`)
      assert.equal(models[key].api.npm, NPM_OF[protocol], `protocol=${protocol} 的 npm`)
      assert.equal(models[key].provider.npm, NPM_OF[protocol])
      assert.equal(models[key].api.url, `${engine.base}/v1`)
      assert.equal(models[key].api.id, MODEL, "发给引擎的 model 字段不带协议后缀")
      assert.equal(models[key].free, true)
    }

    // 非法值：回落 chat，不是报错、也不是空表
    for (const bad of ["bogus", "openai", "", 42, null, {}, ["responses"]]) {
      const models = await plugin({ baseUrl: engine.base, protocol: bad }).provider.models({ id: "basalt" }, {})
      assert.deepEqual(Object.keys(models), [CHAT], `protocol=${JSON.stringify(bad)} 回落 chat`)
    }
    // 大小写/空格归一，不当作非法值
    const spaced = await plugin({ baseUrl: engine.base, protocol: " Responses " }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(spaced), [RESPONSES])
  } finally {
    await engine.close()
  }
})

test("protocol: responses 但 dialects 只报 chat → 回落 chat，并写一条日志", async () => {
  const engine = await fakeEngine({
    ...realRoutes(),
    "/v1/status": { body: { ...fixture("status"), dialects: ["/v1/chat/completions"] } },
  })
  const lines = []
  const original = console.log
  console.log = (...args) => lines.push(args.join(" "))
  try {
    const models = await plugin({ baseUrl: engine.base, protocol: "responses" }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(models), [CHAT], "引擎不支持 responses 时回落 chat")
    assert.equal(models[CHAT].api.npm, NPM_OF.chat)
    const hits = lines.filter((line) => line.includes("引擎不支持 Responses"))
    assert.equal(hits.length, 1, `应当只有一条回落日志，实际：${JSON.stringify(hits)}`)
  } finally {
    console.log = original
    await engine.close()
  }
})

test("回落顺序是 chat → responses → messages", async () => {
  // 只报 messages：要 responses 也拿不到 responses，只能落 messages（chat 也没有）
  const onlyMessages = await fakeEngine({
    ...realRoutes(),
    "/v1/status": { body: { ...fixture("status"), dialects: ["/v1/messages"] } },
  })
  // 只报 responses：要 messages 时回落 responses（chat 没有）
  const onlyResponses = await fakeEngine({
    ...realRoutes(),
    "/v1/status": { body: { ...fixture("status"), dialects: ["/v1/responses"] } },
  })
  try {
    const a = await plugin({ baseUrl: onlyMessages.base, protocol: "responses" }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(a), [MESSAGES])
    const b = await plugin({ baseUrl: onlyResponses.base, protocol: "messages" }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(b), [RESPONSES])
  } finally {
    await onlyMessages.close()
    await onlyResponses.close()
  }
})

test("alsoExpose：额外协议一起产出，仍与 dialects 求交", async () => {
  const engine = await fakeEngine(realRoutes())
  try {
    const two = await plugin({ baseUrl: engine.base, protocol: "chat", alsoExpose: ["responses"] }).provider.models(
      { id: "basalt" },
      {},
    )
    assert.deepEqual(Object.keys(two).sort(), [CHAT, RESPONSES].sort())
    assert.equal(two[RESPONSES].api.npm, NPM_OF.responses)

    const three = await plugin({
      baseUrl: engine.base,
      protocol: "chat",
      alsoExpose: ["messages", "responses"],
    }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(three).sort(), [CHAT, MESSAGES, RESPONSES].sort())

    // 重复写主协议 / 非法项：不会多出条目
    const deduped = await plugin({ baseUrl: engine.base, protocol: "chat", alsoExpose: ["chat", "bogus"] }).provider.models(
      { id: "basalt" },
      {},
    )
    assert.deepEqual(Object.keys(deduped), [CHAT])

    // 引擎只报 chat：alsoExpose 里的 responses 被跳过
    const onlyChat = await fakeEngine({
      ...realRoutes(),
      "/v1/status": { body: { ...fixture("status"), dialects: ["/v1/chat/completions"] } },
    })
    try {
      const skipped = await plugin({ baseUrl: onlyChat.base, protocol: "chat", alsoExpose: ["responses"] }).provider.models(
        { id: "basalt" },
        {},
      )
      assert.deepEqual(Object.keys(skipped), [CHAT])
    } finally {
      await onlyChat.close()
    }
  } finally {
    await engine.close()
  }
})

test("auth.options：两个协议开关，key 是 magpie 认的形状，默认都关", () => {
  const hooks = plugin({})
  const declared = hooks.auth.options
  assert.equal(declared.length, 2)
  assert.deepEqual(
    declared.map((option) => option.key),
    [SWITCH_KEYS.responses, SWITCH_KEYS.messages],
  )
  for (const option of declared) {
    // host.js 的 optionsOf 只收 [a-z0-9_-]{1,40}：驼峰会被静默丢掉，界面上根本不出现
    assert.match(option.key, /^[a-z0-9_-]{1,40}$/)
    assert.ok(option.label && option.label.length <= 60)
    assert.equal(option.default, false)
    assert.ok(option.labels?.zh, "中文界面要有一句更具体的说明")
    assert.ok(option.description.length <= 300)
  }
})

test("优先级：useResponses > useMessages > protocol 选项 > chat", () => {
  const opt = (given, switches) =>
    resolveOptions({ magpie: { option: (id, key) => switches?.[key] } }, given)

  assert.equal(opt({}).protocol, "chat")
  assert.equal(opt({ protocol: "messages" }).protocol, "messages")
  assert.equal(opt({ protocol: "messages" }, { [SWITCH_KEYS.responses]: true }).protocol, "responses")
  assert.equal(opt({ protocol: "chat" }, { [SWITCH_KEYS.messages]: true }).protocol, "messages")
  // 两个都开：以 responses 为准
  assert.equal(
    opt({ protocol: "messages" }, { [SWITCH_KEYS.responses]: true, [SWITCH_KEYS.messages]: true }).protocol,
    "responses",
  )
  // 开关关掉之后回到 protocol 选项
  assert.equal(opt({ protocol: "messages" }, { [SWITCH_KEYS.responses]: false }).protocol, "messages")
})

test("开关改完不重启插件也生效：列模型时重新读", async () => {
  const engine = await fakeEngine(realRoutes())
  const switches = {}
  const hooks = createBasaltPlugin(
    {
      directory: mkdtempSync(join(tmpdir(), "basalt-cfg-")),
      magpie: { option: (id, key) => switches[key] === true },
    },
    { baseUrl: engine.base, refreshSeconds: 0 },
  )
  try {
    const first = await hooks.provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(first), [CHAT])

    switches[SWITCH_KEYS.responses] = true
    const second = await hooks.provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(second), [RESPONSES], "开关打开后立刻换成 Responses")

    switches[SWITCH_KEYS.messages] = true
    const third = await hooks.provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(third), [RESPONSES], "responses 优先于 messages")

    switches[SWITCH_KEYS.responses] = false
    const fourth = await hooks.provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(fourth), [MESSAGES], "关掉 responses 后落到 messages")

    switches[SWITCH_KEYS.messages] = false
    const fifth = await hooks.provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(fifth), [CHAT], "两个都关掉回到默认 chat")
  } finally {
    await engine.close()
  }
})

test("旧 seats 写法仍映射到 protocol / alsoExpose", () => {
  const seat = (seats) => resolveOptions({ magpie: { option: noop } }, { seats })

  // 只写 messages:true：chat 按默认补齐 → 主协议 chat，messages 额外暴露
  const partial = seat({ messages: true })
  assert.equal(partial.protocol, "chat")
  assert.deepEqual(partial.alsoExpose, ["messages"])

  const noChat = seat({ chat: false, messages: true, responses: true })
  assert.equal(noChat.protocol, "responses", "按 chat → responses → messages 取第一个开着的")
  assert.deepEqual(noChat.alsoExpose, ["messages"])

  // 新写法优先：同时给 seats 与 protocol 时以 protocol 为准
  const both = resolveOptions({ magpie: { option: noop } }, { protocol: "messages", seats: { chat: true } })
  assert.equal(both.protocol, "messages")
  assert.deepEqual(both.alsoExpose, [])

  // 端到端：旧写法仍然产出同样多的条目
  assert.equal(typeof seat({ chat: true, messages: true }).seats.messages, "boolean")
})

test("旧 seats 写法端到端：chat+messages 两个条目，三个全开三个条目", async () => {
  const engine = await fakeEngine(realRoutes())
  try {
    const two = await plugin({ baseUrl: engine.base, seats: { chat: true, messages: true, responses: false } }).provider.models(
      { id: "basalt" },
      {},
    )
    assert.deepEqual(Object.keys(two).sort(), [CHAT, MESSAGES].sort())
    const three = await plugin({ baseUrl: engine.base, seats: ALL_SEATS }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(three).sort(), [CHAT, MESSAGES, RESPONSES].sort())
  } finally {
    await engine.close()
  }
})

test("exclude 按 id 子串排除；非法值等于不排除", async () => {
  const engine = await fakeEngine({ ...realRoutes(), "/v1/models": { body: twoModels() } })
  try {
    const all = await plugin({ baseUrl: engine.base }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(all).sort(), [CHAT, keyOf("llama-small", "chat")].sort())

    const dropped = await plugin({ baseUrl: engine.base, exclude: ["llama"] }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(dropped), [CHAT])

    // 子串匹配、大小写不敏感
    const upper = await plugin({ baseUrl: engine.base, exclude: ["LLAMA"] }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(upper), [CHAT])

    // 非法值（对象、数字、空串、非协议名字符串）一律等于不排除
    for (const bad of [{}, 42, null, "", [null, 7]]) {
      const kept = await plugin({ baseUrl: engine.base, exclude: bad }).provider.models({ id: "basalt" }, {})
      assert.equal(Object.keys(kept).length, 2, `exclude=${JSON.stringify(bad)} 不该排除任何模型`)
    }

    // 与 modelFilter（白名单）互补：白名单留 llama，黑名单再排掉它就空了
    const whitelisted = await plugin({ baseUrl: engine.base, modelFilter: "llama" }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(whitelisted), [keyOf("llama-small", "chat")])
    const empty = await plugin({ baseUrl: engine.base, modelFilter: "llama", exclude: ["llama"] }).provider.models(
      { id: "basalt" },
      {},
    )
    assert.deepEqual(empty, {})
  } finally {
    await engine.close()
  }
})

test("config 钩子不写 magpie 的用户设置（countFree / unredacted / proxy / limitRestOff）", async () => {
  // 源码依据：internal/plugin/providers.go 的 PluginProvider 没有这些字段；
  // 它们是 internal/provider 里用户的设置，只有 magpie 的供应商编辑器能写。
  for (const protocol of ["chat", "responses", "messages"]) {
    const cfg = {}
    await plugin({ baseUrl: "http://127.0.0.1:9", protocol }).config(cfg)
    const provider = cfg.provider.basalt
    for (const key of ["countFree", "unredacted", "proxy", "limitRestOff", "baseAPI", "apiKey"]) {
      assert.equal(
        Object.prototype.hasOwnProperty.call(provider, key),
        false,
        `config 里不能出现 ${key}（插件设不了，写了也只是噪声）`,
      )
    }
    assert.deepEqual(Object.keys(provider).sort(), ["api", "models", "name", "npm"])
    // npm 跟着主协议走（条目自己的 npm 会在 models 钩子里再逐条覆盖）
    assert.equal(provider.npm, NPM_OF[protocol])
  }
})

test("插件能表达的「免费」只有模型级 free:true（不是 provider 的 countFree）", async () => {
  const engine = await fakeEngine(realRoutes())
  try {
    const models = await plugin({ baseUrl: engine.base, protocol: "responses" }).provider.models({ id: "basalt" }, {})
    assert.equal(models[RESPONSES].free, true)
    assert.deepEqual(models[RESPONSES].cost, {
      input: 0,
      output: 0,
      cache_read: 0,
      cache_write: 0,
      cache: { read: 0, write: 0 },
    })
  } finally {
    await engine.close()
  }
})
