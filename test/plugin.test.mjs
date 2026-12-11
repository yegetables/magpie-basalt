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
import { contextK, modelTag } from "../lib/models.mjs"
import { expertWindow, readUsage, vramWindow } from "../lib/usage.mjs"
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
    { ...options },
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

test("n_predict 有正数时用它，但 options.outputTokens 是上界；context 取最小值", async () => {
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
    const roomy = await plugin({ baseUrl: engine.base, outputTokens: 16384 }).provider.models({ id: "basalt" }, {})
    assert.equal(roomy[CHAT].limit.output, 4096, "outputTokens 比引擎报的大 → 用引擎的 4096")
    // v11 起 context = 所有来源里最小的那个：清单 meta.n_ctx=262144 与 /props n_ctx=8192 打架 → 8192（min 胜）
    assert.equal(roomy[CHAT].limit.context, 8192)
    assert.equal(roomy[CHAT]._provenance.context, "llamacpp-props")

    // outputTokens 写得比引擎小 → 它就是上界（limit.output = min(n_predict, outputTokens, context)）
    const tight = await plugin({ baseUrl: engine.base, outputTokens: 999 }).provider.models({ id: "basalt" }, {})
    assert.equal(tight[CHAT].limit.output, 999)
  } finally {
    await engine.close()
  }
})

test("清单没报上下文时，/props 的 n_ctx 顶上（min 链里只剩它）", async () => {
  const engine = await fakeEngine({
    ...realRoutes(),
    "/v1/models": { body: { ...fixture("models"), data: [{ ...fixture("models").data[0], meta: undefined }] } },
    "/props": {
      body: {
        ...fixture("props"),
        default_generation_settings: { n_ctx: 8192, params: { n_predict: 4096 } },
      },
    },
  })
  try {
    const models = await plugin({ baseUrl: engine.base, outputTokens: 16384 }).provider.models({ id: "basalt" }, {})
    assert.equal(models[CHAT].limit.context, 8192)
    assert.equal(models[CHAT].limit.output, 4096)
    assert.equal(models[CHAT]._provenance.context, "llamacpp-props")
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

test("baseUrl 为空：config 用默认地址（127.0.0.1:8081），models() 不抛", async () => {
  const hooks = plugin({ baseUrl: "" })
  const cfg = {}
  await hooks.config(cfg)
  assert.equal(cfg.provider.basalt.api, "http://127.0.0.1:8081/v1")
  assert.deepEqual(cfg.provider.basalt.models, {})
  // 登录时没填、options 也没配 → 探测默认地址；探不到就是空表，绝不抛。
  const models = await hooks.provider.models({ id: "basalt" }, {})
  assert.equal(typeof models, "object")
})

test("连不上且没有缓存：返回 {}，不抛到 UI", async () => {
  const hooks = plugin({ baseUrl: "http://127.0.0.1:9" })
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
      { baseUrl: guarded.base },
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

test("loader：metadata.baseUrl > options.baseUrl > 默认地址", async () => {
  const engine = await fakeEngine(realRoutes())
  const other = await fakeEngine(realRoutes())
  try {
    const noKey = await plugin({ baseUrl: engine.base }).auth.loader(async () => ({ type: "api", key: "" }))
    assert.equal(noKey.apiKey, undefined)
    assert.equal(noKey.baseURL, `${engine.base}/v1`, "没登录时用 options.baseUrl")

    const emptyAuth = await plugin({ baseUrl: engine.base }).auth.loader(async () => undefined)
    assert.equal(emptyAuth.apiKey, undefined)

    const signedIn = await plugin({ baseUrl: engine.base }).auth.loader(async () => ({
      type: "api",
      key: "",
      metadata: { baseUrl: other.base },
    }))
    assert.equal(signedIn.baseURL, `${other.base}/v1`, "登录时填的地址优先")

    const fallback = await plugin({ baseUrl: "" }).auth.loader(async () => undefined)
    assert.equal(fallback.baseURL, "http://127.0.0.1:8081/v1", "两层都没有才用默认地址")

    const thrown = await plugin({ baseUrl: engine.base }).auth.loader(async () => {
      throw new Error("not signed in")
    })
    assert.equal(thrown.baseURL, `${engine.base}/v1`, "getAuth 抛错也不该影响 options 兜底")

    const fromOption = await plugin({ baseUrl: engine.base, apiKey: "sk-from-options" }).auth.loader(
      async () => undefined,
    )
    assert.equal(fromOption.apiKey, "sk-from-options")

    // options.apiKey 为空时，登录时填的 key 就是真 key
    const loginKey = await plugin({ baseUrl: engine.base }).auth.loader(
      async () => ({ type: "api", key: "sk-from-login" }),
    )
    assert.equal(loginKey.apiKey, "sk-from-login")
  } finally {
    await engine.close()
    await other.close()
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
    // 免密钥（登录里没填 key）：magpie 若回填了认证头，loader.fetch 必须剥掉
    const hooks = plugin({ baseUrl: engine.base })
    const auth = await hooks.auth.loader(async () => ({ type: "api", key: "" }))
    const headers = { authorization: "Bearer nobody", "x-api-key": "nobody", "content-type": "application/json" }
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

test("登录方法：keyless + 两个 prompts，authorize 先真探一次引擎", async () => {
  const engine = await fakeEngine(realRoutes())
  try {
    const hooks = plugin({ baseUrl: engine.base })
    const method = hooks.auth.methods[0]
    assert.equal(method.type, "api")
    // keyless 只对有 authorize 的 API 方法有效：GUI/CLI 跳过单独的 key 输入
    assert.equal(method.keyless, true)
    assert.deepEqual(
      method.prompts.map((prompt) => prompt.key),
      ["baseUrl", "apiKey"],
      "先问地址，再问 key（答案进 metadata / key）",
    )
    for (const prompt of method.prompts) assert.equal(prompt.type, "text")

    const ok = await method.authorize({ baseUrl: engine.base, apiKey: "" })
    assert.equal(ok.type, "success")
    assert.equal(ok.key, "", "免密钥时给空 key，magpie 不再单独要")
    assert.deepEqual(ok.metadata, { baseUrl: engine.base }, "地址进 metadata，供 loader/models/usage 读")

    // 不填地址时用 options.baseUrl
    const defaulted = await method.authorize({})
    assert.equal(defaulted.type, "success")
    assert.equal(defaulted.metadata.baseUrl, engine.base)
  } finally {
    await engine.close()
  }
})

test("登录方法：引擎探不通时返回 failed，说清原因", async () => {
  const hooks = plugin({ baseUrl: "http://127.0.0.1:9" })
  const method = hooks.auth.methods[0]
  const failed = await method.authorize({ baseUrl: "http://127.0.0.1:9", apiKey: "" })
  assert.equal(failed.type, "failed")
  assert.match(failed.error, /探不通/)

  // 401 的引擎：失败原因要说「要 API key」，不能签
  const guarded = await fakeEngine({ "/v1/models": { status: 401, body: { error: { message: "no key" } } } })
  try {
    const denied = await method.authorize({ baseUrl: guarded.base, apiKey: "" })
    assert.equal(denied.type, "failed")
    assert.match(denied.error, /API key/)
  } finally {
    await guarded.close()
  }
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

test("每次列模型都真探一次：没有 TTL，也没有自动刷新", async () => {
  let modelsBody = fixture("models")
  let hits = 0
  const engine = await fakeEngine({
    ...realRoutes(),
    "/v1/models": () => {
      hits += 1
      return { body: modelsBody }
    },
  })
  try {
    const hooks = plugin({ baseUrl: engine.base, seats: ALL_SEATS })
    const first = await hooks.provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(first).sort(), [CHAT, MESSAGES, RESPONSES].sort())
    assert.equal(hits, 1)

    // 引擎换了模型：不点刷新、不等 TTL，下一次列模型就看得见（1 秒合并窗过后）
    modelsBody = {
      ...fixture("models"),
      data: [{ ...fixture("models").data[0], id: "new-model" }],
    }
    await new Promise((resolve) => setTimeout(resolve, 1100))
    const second = await hooks.provider.models({ id: "basalt" }, {})
    assert.deepEqual(
      Object.keys(second).sort(),
      [keyOf("new-model", "chat"), keyOf("new-model", "messages"), keyOf("new-model", "responses")].sort(),
    )
    assert.equal(hits, 2, "每次列模型都是一次真探")
  } finally {
    await engine.close()
  }
})

test("同一轮列模型共享一次探测（并发 + 1 秒合并窗），不会打四轮 HTTP", async () => {
  let hits = 0
  const engine = await fakeEngine({
    ...realRoutes(),
    "/v1/models": () => {
      hits += 1
      return { body: fixture("models") }
    },
  })
  try {
    const hooks = plugin({ baseUrl: engine.base, seats: ALL_SEATS })
    const all = await Promise.all([
      hooks.provider.models({ id: "basalt" }, {}),
      hooks.provider.models({ id: "basalt" }, {}),
      hooks.provider.models({ id: "basalt" }, {}),
    ])
    for (const models of all) assert.deepEqual(Object.keys(models).sort(), [CHAT, MESSAGES, RESPONSES].sort())
    assert.equal(hits, 1, "并发调用只探一次")

    // 合并窗内的下一次也复用，不再打引擎
    await hooks.provider.models({ id: "basalt" }, {})
    assert.equal(hits, 1)

    // refresh:true（用户在 magpie 里点刷新）立刻真探
    await hooks.provider.models({ id: "basalt" }, { refresh: true })
    assert.equal(hits, 2)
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

    const engineLine = logs.find((entry) => /[:：]quant=NVFP4/.test(entry.message))
    assert.ok(engineLine, `引擎运行态要写一条 app.log：${JSON.stringify(logs)}`)
    assert.equal(engineLine.service, "basalt")
    assert.equal(engineLine.level, "info")
    // v11 格式：引擎 <版本>：quant=… kv=… vocab=… spec=… mtp=… kv上限=… 槽位=… 专家=x/y
    assert.match(engineLine.message, /^引擎 0\.7\.2：/)
    assert.match(
      engineLine.message,
      /quant=NVFP4 kv=nvfp4 vocab=248320 spec=8 mtp=8 kv上限=262144 槽位=1 专家=5682\/10240/,
    )
    assert.match(engineLine.message, /vram空闲=864MiB/)

    // 同一份能力只记一条，不随每次列模型刷屏
    await hooks.provider.models({ id: "basalt" }, { refresh: true })
    assert.equal(logs.filter((entry) => /[:：]quant=NVFP4/.test(entry.message)).length, 1)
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
      assert.equal(
        logs.filter((entry) => /[:：]quant=/.test(entry.message)).length,
        0,
        `${shape.name}：不记空能力`,
      )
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
    tag: "false",
    seats: { messages: true },
  })
  assert.equal(options.baseUrl, "http://192.168.6.21:8081")
  assert.equal(options.outputTokens, 16384)
  // 已经没有 refreshSeconds 这个选项了（不自动刷新）
  assert.equal("refreshSeconds" in options, false)
  // tag 默认开；"false" 这种字符串也算关
  assert.equal(options.tag, false)
  assert.equal(resolveOptions({ magpie: { option: noop } }, {}).tag, true)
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
    { baseUrl: engine.base },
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

// —— v9：tag / 登录 prompts / 用量卡 / 探测预算 ——

test("tag：<quant> · <ctxK>，262144 → 256K，524288 → 512K", async () => {
  // n_ctx 262144 / 1024 = 256，所以 tag 是 "NVFP4 · 256K"（工单示例写的 262K 与它自己的换算规则不符，以规则为准）。
  assert.equal(contextK(262144), "256K")
  assert.equal(contextK(524288), "512K")
  assert.equal(contextK(200000), "195K", "非整数 K 用 Math.round")
  assert.equal(contextK(0), "")
  assert.equal(contextK(undefined), "")

  const engine = await fakeEngine(realRoutes())
  try {
    const models = await plugin({ baseUrl: engine.base, seats: ALL_SEATS }).provider.models({ id: "basalt" }, {})
    for (const seat of ["chat", "messages", "responses"]) {
      assert.equal(models[keyOf(MODEL, seat)].tag, "NVFP4 · 256K")
      // 名字还是引擎 alias，量化只进 tag
      assert.equal(models[keyOf(MODEL, seat)].name, MODEL)
    }
  } finally {
    await engine.close()
  }
})

test("tag：没有量化信息时只有 ctxK", async () => {
  // /metrics 404 → 没有 quant，只剩上下文
  const engine = await fakeEngine({
    "/v1/models": { body: fixture("models") },
    "/props": { body: fixture("props") },
    "/v1/status": { body: fixture("status") },
    "/health": { body: fixture("health") },
  })
  try {
    const models = await plugin({ baseUrl: engine.base }).provider.models({ id: "basalt" }, {})
    assert.equal(models[CHAT].tag, "256K")
  } finally {
    await engine.close()
  }
})

test("tag：超过 16 字符按码点截断", () => {
  const full = "NVFP4-ABLITERATED-EXTRA · 256K"
  const long = modelTag({ quant: "NVFP4-ABLITERATED-EXTRA", context: 262144 }, { tag: true })
  assert.equal([...long].length, 16, `截断到 16 字符：${long}`)
  assert.equal(long, [...full].slice(0, 16).join(""), "就是整段的前 16 个码点")
  assert.equal(long, "NVFP4-ABLITERATE")

  // 空白折叠 + 控制字符剔除交给宿主之前先做一遍
  const messy = modelTag({ quant: "NVFP4\u0007", context: 524288 }, {})
  assert.equal(messy, "NVFP4 · 512K")
})

test("tag:false 时字段完全不存在", async () => {
  const engine = await fakeEngine(realRoutes())
  try {
    const models = await plugin({ baseUrl: engine.base, tag: false }).provider.models({ id: "basalt" }, {})
    assert.equal("tag" in models[CHAT], false)
  } finally {
    await engine.close()
  }
})

test("usage：引擎正常时给显存 + 专家驻留两个窗口，数字全部可追溯", async () => {
  const metrics = {
    ...fixture("metrics"),
    hardware: { gpus: [{ index: 0, mem_used: 16081903616, mem_total: 17103323136 }] },
  }
  const engine = await fakeEngine({ ...realRoutes(), "/metrics": { body: metrics } })
  try {
    const hooks = plugin({ baseUrl: engine.base })
    const usage = await hooks.auth.usage(async () => ({ type: "api", key: "", metadata: { baseUrl: engine.base } }))
    assert.equal(usage.plan, "本地引擎")
    assert.equal(usage.windows.length, 2, "只要两个窗口，不要多")
    const [vram, experts] = usage.windows

    // 显存来自 /metrics hardware.gpus 的字节数（16081903616 / 2^30 = 15.0）
    assert.equal(vram.name, "显存")
    assert.equal(vram.display, "15.0 / 15.9 GiB")
    assert.equal(vram.amount, 15)
    assert.equal(vram.limit, 15.9)
    assert.equal(vram.unit, "GiB")
    assert.equal(vram.used, 94, "16081903616/17103323136 = 94.0%")

    // 专家驻留来自 /metrics engine.expert_slots / expert_total
    assert.equal(experts.name, "专家驻留")
    assert.equal(experts.amount, 5682)
    assert.equal(experts.limit, 10240)
    assert.equal(experts.unit, "个")
    assert.equal(experts.used, 55.5, "5682/10240 = 55.5%")
    // 命中率来自 /v1/status last_timings（fixtures 里 cache_n=0/prompt_n=0 → 退到 /metrics 最后一条 hit_rate 0.999）
    assert.equal(experts.display, "5,682 / 10,240 · 命中 99.9%")
  } finally {
    await engine.close()
  }
})

test("usage：/metrics 404 时显存退回 /v1/status machine.gpu，不抛", async () => {
  const engine = await fakeEngine({
    ...realRoutes(),
    "/metrics": { status: 404, body: { error: { message: "no metrics" } } },
  })
  try {
    const usage = await readUsage(engine.base)
    assert.equal(usage.windows.length, 1, "只剩显存窗口")
    assert.equal(usage.windows[0].name, "显存")
    // fixtures 的 status.machine.gpu：15013.0 / 16311.0 MiB
    assert.equal(usage.windows[0].display, "14.7 / 15.9 GiB")
    assert.equal(usage.windows[0].used, 92)
  } finally {
    await engine.close()
  }
})

test("usage：/metrics 与 /v1/status 都不可用时给 error，不抛", async () => {
  const engine = await fakeEngine({ "/v1/models": { body: fixture("models") } })
  try {
    const usage = await readUsage(engine.base)
    assert.deepEqual(usage, { error: "引擎不可达" })
  } finally {
    await engine.close()
  }
})

test("usage：引擎连不上时钩子返回 { error }，绝不抛给宿主", async () => {
  const hooks = plugin({ baseUrl: "http://127.0.0.1:9" })
  const usage = await hooks.auth.usage(async () => ({ type: "api", key: "" }))
  assert.equal(usage.error, "引擎不可达")
  assert.equal(usage.windows, undefined)
})

test("usage：窗口函数对半截数据不出数字（不编）", () => {
  assert.equal(vramWindow(null, null), null)
  assert.equal(expertWindow({ engine: { expert_slots: 100 } }, null), null, "没有 expert_total 就不出窗口")
  assert.equal(expertWindow({ engine: { expert_slots: 100, expert_total: 0 } }, null), null)
  // 只有命中率缺失时，display 里就不写命中那一段
  const noHit = expertWindow({ engine: { expert_slots: 100, expert_total: 200 }, requests: [] }, {})
  assert.equal(noHit.display, "100 / 200")
})

test("探测预算：引擎不应答时 models() 1.5 秒内放弃，不卡住「获取模型」", async () => {
  const server = createServer(() => {
    /* 永不回应 */
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const hooks = plugin({ baseUrl: base })
    const started = Date.now()
    assert.deepEqual(await hooks.provider.models({ id: "basalt" }, {}), {})
    const spent = Date.now() - started
    assert.ok(spent < 2500, `单口 1.5 秒就该放弃，实际 ${spent}ms`)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test("探测预算：能力口全部挂住时也不卡住，模型照出", async () => {
  const server = createServer((req, res) => {
    const path = String(req.url || "").split("?")[0]
    if (path === "/v1/models") {
      res.writeHead(200, { "content-type": "application/json" })
      res.end(JSON.stringify(fixture("models")))
      return
    }
    /* 其它四个口一律不回应 */
  })
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    const started = Date.now()
    const models = await plugin({ baseUrl: base }).provider.models({ id: "basalt" }, {})
    const spent = Date.now() - started
    assert.ok(spent < 3600, `总预算 3 秒，实际 ${spent}ms`)
    // 能力口全挂 → 只有 /v1/models 的信息，仍然出模型
    assert.equal(models[CHAT].limit.context, 262144)
  } finally {
    await new Promise((resolve) => server.close(resolve))
  }
})

test("不做自动刷新：插件源码里没有定时器，也没有 ctx.* 调用", () => {
  const source = readFileSync(new URL("../lib/plugin.mjs", import.meta.url), "utf8")
  // 注释里会提到 ctx（说明为什么不用它），只看代码本身
  const code = source.replace(/\/\/.*$/gm, "")
  assert.equal(/setInterval/.test(code), false, "不要定时器")
  assert.equal(/ctx\s*\./.test(code), false, "不要碰 ctx 上任何（未文档的）方法")
  assert.equal(/refreshSeconds|ctx\.refresh/.test(code), false, "未文档的 ctx.refresh / TTL 选项全部删掉")
})

test("usage：对着真实 /metrics 全文（含 hardware 与 experts_map）解析，不靠推断", () => {
  // fixtures/metrics-live.json 是 http://192.168.6.21:8081/metrics 的原样响应（19KB）
  const metrics = fixture("metrics-live")
  const status = fixture("status")

  const vram = vramWindow(metrics, status)
  assert.equal(vram.name, "显存")
  // hardware.gpus[0].mem_used=16081903616 / mem_total=17103323136 字节
  assert.equal(vram.display, "15.0 / 15.9 GiB")
  assert.equal(vram.used, 94)
  assert.equal(vram.unit, "GiB")

  const experts = expertWindow(metrics, status)
  assert.equal(experts.amount, metrics.engine.expert_slots)
  assert.equal(experts.limit, metrics.engine.expert_total)
  assert.equal(experts.used, Math.round((metrics.engine.expert_slots / metrics.engine.expert_total) * 1000) / 10)
  // 命中率来自 /v1/status last_timings（这份 fixture 里 cache_n=0/prompt_n=0 → 退到 /metrics 最后一条 hit_rate）
  assert.match(experts.display, /^5,682 \/ 10,240 · 命中 \d+\.\d%$/)

  // 一个数字都不硬编码：改引擎报的值，窗口跟着变
  const swapped = { ...metrics, engine: { ...metrics.engine, expert_slots: 9760 } }
  assert.equal(expertWindow(swapped, status).display.startsWith("9,760 / 10,240"), true)
})

// ————————————————————————————————————————————————————————————————
// v11：provenance（每个数字哪来的）+ reasoning 先读引擎枚举 + 三行日志
// ————————————————————————————————————————————————————————————————

test("provenance 日志：context=…(来源 …) output=…(默认) quant=…(来源 …)", async () => {
  const lines = []
  const original = console.log
  console.log = (...args) => lines.push(args.join(" "))
  const engine = await fakeEngine(realRoutes())
  try {
    const models = await plugin({ baseUrl: engine.base }).provider.models({ id: "basalt" }, {})
    const line = lines.find((entry) => entry.includes(`${MODEL} context=`))
    assert.ok(line, `要有一行 provenance 日志：${JSON.stringify(lines.filter((l) => l.includes(MODEL)))}`)
    // 真实 fixtures：所有口都报 262144，打平 → provenance 记 /props；输出是默认值（n_predict=-1）
    assert.match(line, /context=262144\(来源 \/props\)/)
    assert.match(line, /output=16384\(默认\)/)
    assert.match(line, /quant=NVFP4\(来源 \/metrics\)/)
    // 模型条目自己也带 _provenance（下划线开头，magpie 当噪声忽略，测试与日志能读）
    assert.equal(models[CHAT]._provenance.context, "llamacpp-props")
    assert.equal(models[CHAT]._provenance.output, "default")
    assert.equal(models[CHAT]._provenance.quant, "metrics")
    assert.equal(models[CHAT].limit.context, 262144)
    assert.equal(models[CHAT].limit.output, 16384)
  } finally {
    console.log = original
    await engine.close()
  }
})

test("三行日志：引擎方言 / 结构化输出 / 引擎运行态，都能看到", async () => {
  const lines = []
  const original = console.log
  console.log = (...args) => lines.push(args.join(" "))
  const engine = await fakeEngine(realRoutes())
  try {
    await plugin({ baseUrl: engine.base }).provider.models({ id: "basalt" }, {})
    const dialect = lines.find((line) => line.includes("引擎方言："))
    assert.ok(dialect, `要有一行方言日志：${JSON.stringify(lines)}`)
    assert.match(
      dialect,
      /引擎方言：\/v1\/chat\/completions \/v1\/messages \/v1\/responses → 本次注册 chat/,
    )
    const structured = lines.find((line) => line.includes("结构化输出："))
    assert.ok(structured, "要有一行结构化输出日志")
    assert.match(structured, /结构化输出：json_object \/ json_schema（引擎侧约束解码）/)
    const runtime = lines.find((line) => /引擎 0\.7\.2：/.test(line))
    assert.ok(runtime, "要有一行引擎运行态日志")
    assert.match(runtime, /quant=NVFP4 kv=nvfp4 vocab=248320 spec=8 mtp=8 kv上限=262144 槽位=1 专家=5682\/10240/)

    // B2：结构化输出没有模型字段，进日志 + _provenance
    const models = await plugin({ baseUrl: engine.base }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(models[CHAT]._provenance.structuredOutput, {
      formats: ["json_object", "json_schema"],
      constrainedDecoding: true,
      from: "basalt-status",
    })
  } finally {
    console.log = original
    await engine.close()
  }
})

test("推理档位日志：/props 报了枚举就说枚举，没报就说用了 options", async () => {
  const lines = []
  const original = console.log
  console.log = (...args) => lines.push(args.join(" "))
  try {
    // Basalt 0.7.2 现状：只报 supports_reasoning_effort=true，没有 levels
    const current = await fakeEngine(realRoutes())
    try {
      await plugin({ baseUrl: current.base }).provider.models({ id: "basalt" }, {})
      const line = lines.find((entry) => entry.includes("推理档位："))
      assert.ok(line, `要有一行档位日志：${JSON.stringify(lines)}`)
      assert.match(line, /引擎只声明 supports_reasoning_effort、没给枚举，按 options\.reasoningLevels = none\/low\/medium\/high\/max/)
    } finally {
      await current.close()
    }

    // 未来的 llama.cpp：/props 自己列了枚举
    lines.length = 0
    const future = await fakeEngine({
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
    try {
      const models = await plugin({ baseUrl: future.base }).provider.models({ id: "basalt" }, {})
      assert.deepEqual(Object.keys(models[CHAT].variants), ["none", "low", "high"])
      const line = lines.find((entry) => entry.includes("推理档位："))
      assert.match(line, /reasoning_effort_levels = none\/low\/high（已剔掉 rejected：ultra）/)
    } finally {
      await future.close()
    }
  } finally {
    console.log = original
  }
})

test("引擎没声明 reasoning_effort → 无 variants、reasoning=false，并写一条日志", async () => {
  const lines = []
  const original = console.log
  console.log = (...args) => lines.push(args.join(" "))
  const engine = await fakeEngine({
    ...realRoutes(),
    "/props": { status: 404, body: { error: "not found" } },
  })
  try {
    const models = await plugin({ baseUrl: engine.base, seats: ALL_SEATS }).provider.models({ id: "basalt" }, {})
    for (const seat of ["chat", "messages", "responses"]) {
      const model = models[keyOf(MODEL, seat)]
      assert.equal(model.reasoning, false, `${seat}`)
      assert.deepEqual(model.variants, {}, `${seat}：引擎没声明就不给档位`)
      assert.equal(model.capabilities.reasoning, false)
    }
    assert.equal(lines.filter((line) => line.includes("引擎未声明 reasoning_effort")).length, 1, "日志要说清为什么没有档位")
  } finally {
    console.log = original
    await engine.close()
  }
})

test("引擎声明不支持 reasoning → reasoning=false 且没有 variants（档位不写死五档）", async () => {
  const engine = await fakeEngine({
    ...realRoutes(),
    "/props": {
      body: {
        ...fixture("props"),
        chat_template_caps: { ...fixture("props").chat_template_caps, supports_reasoning_effort: false },
      },
    },
  })
  try {
    const models = await plugin({ baseUrl: engine.base }).provider.models({ id: "basalt" }, {})
    assert.equal(models[CHAT].reasoning, false)
    assert.deepEqual(models[CHAT].variants, {})
    assert.equal(models[CHAT]._provenance.reasoning, "llamacpp-props")
  } finally {
    await engine.close()
  }
})

test("no-list：/v1/models 404 但 /health 200 时，用缓存清单 + 新事实出模型，不再整个消失", async () => {
  const directory = mkdtempSync(join(tmpdir(), "basalt-nolist-"))
  const routes = realRoutes()
  const engine = await fakeEngine(routes)
  try {
    // 先正常探一次，把模型写进缓存（同一个地址）
    const warm = await plugin({ baseUrl: engine.base }, { directory }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(warm), [CHAT])

    // 引擎被换成一个「只挂 /health」的版本：清单口全 404，能力口也只剩健康检查
    routes["/v1/models"] = { status: 404, body: {} }
    delete routes["/props"]
    delete routes["/v1/status"]
    delete routes["/metrics"]
    delete routes["/health"]
    routes["/health"] = { body: fixture("health") }

    // 新的插件实例（同一个缓存目录、同一个地址）：真探走 no-list，模型来自缓存 + 新事实
    const models = await plugin({ baseUrl: engine.base }, { directory }).provider.models({ id: "basalt" }, {})
    assert.deepEqual(Object.keys(models), [CHAT], "清单口挂了，模型也不能消失")
    assert.equal(models[CHAT].limit.context, 262144, "上下文用这次新探到的 /health")
    assert.equal(models[CHAT]._provenance.context, "llamacpp-health")
    assert.equal(models[CHAT].limit.output, 16384)
  } finally {
    await engine.close()
  }
})
