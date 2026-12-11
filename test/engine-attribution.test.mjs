// 能力归属（P0-2）：/props、/v1/status、/health、/metrics 描述的都是「当前加载的那个」模型。
// 归属只按标识匹配（id / alias / basename，见 facts.mjs 的 sameModel），匹配不上就不挂、并记一条 errors。
//
//   node --test test/

import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createServer } from "node:http"
import { test } from "node:test"

import { discover } from "../lib/engine/index.mjs"

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"))

const MODEL = "qwen4-35b-a3b"

/** 一个假引擎：routes 是 path → {status, body} / {raw}。 */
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

const probe = async (routes) => {
  const engine = await fakeEngine(routes)
  try {
    return await discover(engine.base)
  } finally {
    await engine.close()
  }
}

/** 两个模型的清单：fixture 里的 qwen4-35b-a3b + 一个没有能力信息的 llama-small。 */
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

test("多模型清单时 /props 描述的是别的模型 → 能力不归属，errors 里有一条", async () => {
  const result = await probe({
    ...realRoutes(),
    "/v1/models": { body: twoModels() },
    "/props": { body: { ...fixture("props"), model_alias: "llama-70b-not-listed" } },
  })
  const small = result.models.find((model) => model.id === "llama-small")
  const qwen = result.models.find((model) => model.id === MODEL)

  // 两个模型都不许捡别人的能力
  for (const model of [small, qwen]) {
    assert.equal(model.reasoning, false, `${model.id}：/props 报的名字对不上，不许挂推理`)
    assert.equal(model.tools, undefined, `${model.id}：tool_calls 来自 /props，对不上就不挂`)
  }
  assert.equal(small.image, false, "视觉也不能从 /v1/models 之外的地方猜")
  assert.equal(qwen.context, 262144, "上下文仍来自清单自己的 meta.n_ctx")

  assert.ok(
    result.errors.some(
      (line) => line.includes("能力未归属") && line.includes("/props") && line.includes("llama-70b-not-listed"),
    ),
    `errors 里应当有一条「能力未归属」：${JSON.stringify(result.errors)}`,
  )
})

test("多模型清单时 /props 报的是清单里的一个模型 → 只挂给它，别的模型不继承", async () => {
  const result = await probe({ ...realRoutes(), "/v1/models": { body: twoModels() } })
  const qwen = result.models.find((model) => model.id === MODEL)
  const small = result.models.find((model) => model.id === "llama-small")

  assert.equal(qwen.tools, true, "props.model_alias 对得上 qwen")
  assert.equal(qwen.reasoning, true)
  assert.equal(qwen.context, 262144)

  assert.equal(small.tools, undefined, "llama-small 不许继承 qwen 的能力")
  assert.equal(small.reasoning, false)
  assert.equal(small.context, 8192, "上下文只用自己的 meta.n_ctx")
  assert.equal(small.image, false)
  assert.equal(result.errors.some((line) => line.includes("能力未归属")), false, "对得上就不该记未归属")
})

test("清单里只有一个模型、各口都没报名字 → 允许归属（唯一保留的宽松情形）", async () => {
  const result = await probe({
    "/v1/models": { body: fixture("models") },
    "/props": { body: { ...fixture("props"), model_alias: undefined } },
    "/v1/status": { body: { ...fixture("status"), model: undefined } },
    "/health": { body: { ...fixture("health"), model: undefined } },
  })
  const model = result.models[0]
  assert.equal(model.tools, true, "没报名字 + 只有一个模型 → 敢挂")
  assert.equal(model.context, 262144)
  assert.equal(model.loaded, true)
  assert.equal(model.image, true)
})

test("清单里只有一个模型、但它报的名字不是这个模型 → 也不许挂（不猜）", async () => {
  const result = await probe({
    ...realRoutes(),
    "/props": { body: { ...fixture("props"), model_alias: "some-other-model" } },
  })
  const model = result.models[0]
  assert.equal(model.tools, undefined, "名字对不上就不挂，哪怕清单只有一个模型")
  assert.equal(model.reasoning, false)
  assert.ok(result.errors.some((line) => line.includes("能力未归属")))
})
