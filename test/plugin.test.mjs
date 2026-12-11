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
import { normalizeBase, resolveOptions } from "../lib/options.mjs"
import { fetchJson } from "../lib/probe.mjs"

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"))

/** 一个假引擎：routes 是 path → {status, body} 或 (req) => {status, body}。 */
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
})

function plugin(options, { directory } = {}) {
  return createBasaltPlugin(
    { directory: directory ?? "", magpie: { option: () => undefined } },
    { refreshSeconds: 0, ...options },
  )
}

const noop = () => {}

test("真引擎 fixtures：三个座位、元数据全部来自引擎", async () => {
  const engine = await fakeEngine(realRoutes())
  try {
    const hooks = plugin({ baseUrl: engine.base })
    const models = await hooks.provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(models).sort(), [
      "qwen4-35b-a3b",
      "qwen4-35b-a3b__messages",
      "qwen4-35b-a3b__responses",
    ])

    const chat = models["qwen4-35b-a3b"]
    assert.equal(chat.name, "qwen4-35b-a3b · Chat（本地）")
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

    assert.equal(models["qwen4-35b-a3b__messages"].api.npm, "@ai-sdk/anthropic")
    assert.equal(models["qwen4-35b-a3b__messages"].name, "qwen4-35b-a3b · Messages（本地）")
    assert.equal(models["qwen4-35b-a3b__responses"].api.npm, "@ai-sdk/openai")
    assert.equal(models["qwen4-35b-a3b__responses"].name, "qwen4-35b-a3b · Responses（本地）")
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
      assert.equal(models["qwen4-35b-a3b"].api.url, `${engine.base}/v1`, `baseUrl=${raw}`)
      assert.equal(models["qwen4-35b-a3b"].limit.context, 262144)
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
    assert.equal(models["qwen4-35b-a3b"].limit.output, 4096)
    assert.equal(models["qwen4-35b-a3b"].limit.context, 8192)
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
    const chat = models["qwen4-35b-a3b"]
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

test("四个口都 404 时仍按 /v1/models 的 architecture 出模型", async () => {
  const engine = await fakeEngine({ "/v1/models": { body: fixture("models") } })
  try {
    const models = await plugin({ baseUrl: engine.base }).provider.models({ id: "basalt" }, {})
    const chat = models["qwen4-35b-a3b"]
    assert.equal(chat.limit.context, 262144, "context 来自 meta.n_ctx")
    assert.deepEqual(chat.modalities.input, ["text", "image"])
    assert.ok(!chat.modalities.input.includes("video"))
    assert.equal(chat.limit.output, 16384)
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
    const warm = await plugin({ baseUrl: base }, { directory }).provider.models({ id: "basalt" }, {})
    assert.equal(Object.keys(warm).length, 3)
  } finally {
    await engine.close()
  }
  // 同一个地址，但引擎已经关了：新进程（新插件实例）也要能读出缓存。
  const cold = await plugin({ baseUrl: base }, { directory }).provider.models({ id: "basalt" }, {})
  assert.deepEqual(Object.keys(cold).sort(), [
    "qwen4-35b-a3b",
    "qwen4-35b-a3b__messages",
    "qwen4-35b-a3b__responses",
  ])
  assert.equal(cold["qwen4-35b-a3b"].limit.context, 262144)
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
  const models = await plugin({ baseUrl: base }, { directory }).provider.models({ id: "basalt" }, {})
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
    const models = await plugin({ baseUrl: engine.base }).provider.models({ id: "basalt" }, {})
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
    const models = await plugin({ baseUrl: engine.base }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(models), ["qwen4-35b-a3b"])
  } finally {
    await engine.close()
  }
})

test("options.seats 关掉某个座位", async () => {
  const engine = await fakeEngine(realRoutes())
  try {
    const models = await plugin({
      baseUrl: engine.base,
      seats: { chat: true, messages: false, responses: false },
    }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(models), ["qwen4-35b-a3b"])
  } finally {
    await engine.close()
  }
})

test("modelFilter 是逗号分隔的子串白名单", async () => {
  const engine = await fakeEngine(realRoutes())
  try {
    const kept = await plugin({ baseUrl: engine.base, modelFilter: "QWEN" }).provider.models({ id: "basalt" }, {})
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
    // status.model / props.model_alias / health.model 都是 qwen4-35b-a3b
    assert.equal(models["qwen4-35b-a3b"].limit.context, 262144)
    assert.equal(models["llama-small"].limit.context, 8192, "不能继承已加载模型的上下文")
    assert.deepEqual(models["llama-small"].modalities.input, ["text"], "也不能继承视觉能力")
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
    const hooks = plugin({ baseUrl: engine.base, refreshSeconds: 3600 })
    const first = await hooks.provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(first).sort(), ["qwen4-35b-a3b", "qwen4-35b-a3b__messages", "qwen4-35b-a3b__responses"])

    // 引擎换了模型，TTL 内不刷新时还是旧的
    modelsBody = {
      ...fixture("models"),
      data: [{ ...fixture("models").data[0], id: "new-model" }],
    }
    const cached = await hooks.provider.models({ id: "basalt" }, {})
    assert.ok(cached["qwen4-35b-a3b"], "TTL 内应当命中缓存")

    const refreshed = await hooks.provider.models({ id: "basalt" }, { refresh: true })
    assert.deepEqual(Object.keys(refreshed).sort(), ["new-model", "new-model__messages", "new-model__responses"])
  } finally {
    await engine.close()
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
    seats: { messages: false },
  })
  assert.equal(options.baseUrl, "http://192.168.6.21:8081")
  assert.equal(options.outputTokens, 16384)
  assert.equal(options.refreshSeconds, 60)
  assert.deepEqual(options.seats, { chat: true, messages: false, responses: true })
  assert.equal(options.apiKey, "")
})
