// 本地假引擎：实现插件会碰的四个探测口 + 三个协议口，用来在没有 GPU 的机器上
// 验证「插件 → magpie → 协议路径」这一整条链（不是验证模型本身）。
//
//   node scripts/fake-engine.mjs [port]     # 默认 8080
//
// 响应形状对着真 Basalt / llama.cpp 抄的；/props 的 n_predict 是 -1，
// 所以插件应当回落到 options.outputTokens。

import { appendFileSync, readFileSync } from "node:fs"
import { createServer } from "node:http"

const port = Number(process.argv[2] || 8080)
const fixture = (name) => JSON.parse(readFileSync(new URL(`../test/fixtures/${name}.json`, import.meta.url), "utf8"))

const ANSWER = "ok"

function json(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" })
  res.end(text)
}

function sse(res) {
  res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-cache" })
}

async function body(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const text = Buffer.concat(chunks).toString("utf8")
  try {
    return JSON.parse(text || "{}")
  } catch {
    return {}
  }
}

const server = createServer(async (req, res) => {
  const path = String(req.url || "").split("?")[0]
  if (req.method === "POST" && process.env.FAKE_ENGINE_LOG_HEADERS === "1") {
    const interesting = ["authorization", "x-api-key", "content-type", "user-agent"]
      .map((name) => `${name}=${req.headers[name] ?? "-"}`)
      .join(" ")
    console.log(`${req.method} ${path} ${interesting}`)
  }
  const payload = req.method === "POST" ? await body(req) : {}
  // FAKE_ENGINE_LOG_BODY=/path/bodies.jsonl：把每个 POST 的 body 原样追加进文件，
  // 用来实测「magpie 到底把什么发到了引擎」（例如 reasoning 档位是否被归一）。
  if (req.method === "POST" && process.env.FAKE_ENGINE_LOG_BODY) {
    appendFileSync(process.env.FAKE_ENGINE_LOG_BODY, `${JSON.stringify({ path, body: payload })}\n`)
  }

  if (req.method === "GET" && path === "/v1/models") return json(res, 200, fixture("models"))
  if (req.method === "GET" && path === "/props") return json(res, 200, fixture("props"))
  if (req.method === "GET" && path === "/v1/status") return json(res, 200, fixture("status"))
  if (req.method === "GET" && path === "/health") return json(res, 200, fixture("health"))
  if (req.method === "GET" && path === "/metrics") return json(res, 200, fixture("metrics"))

  if (req.method === "POST" && path === "/v1/chat/completions") {
    const id = "chatcmpl-fake"
    if (payload.stream) {
      sse(res)
      res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 0, model: payload.model, choices: [{ index: 0, delta: { role: "assistant", content: ANSWER }, finish_reason: null }] })}\n\n`)
      res.write(`data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 0, model: payload.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`)
      res.end("data: [DONE]\n\n")
      return
    }
    return json(res, 200, {
      id,
      object: "chat.completion",
      created: 0,
      model: payload.model,
      choices: [{ index: 0, message: { role: "assistant", content: ANSWER }, finish_reason: "stop" }],
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    })
  }

  if (req.method === "POST" && path === "/v1/messages") {
    if (payload.stream) {
      sse(res)
      res.write(`event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg-fake", type: "message", role: "assistant", model: payload.model, content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } } })}\n\n`)
      res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } })}\n\n`)
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text: ANSWER } })}\n\n`)
      res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`)
      res.write(`event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 1 } })}\n\n`)
      res.write(`event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`)
      res.end()
      return
    }
    return json(res, 200, {
      id: "msg-fake",
      type: "message",
      role: "assistant",
      model: payload.model,
      content: [{ type: "text", text: ANSWER }],
      stop_reason: "end_turn",
      usage: { input_tokens: 3, output_tokens: 1 },
    })
  }

  if (req.method === "POST" && path === "/v1/responses") {
    if (payload.stream) {
      sse(res)
      res.write(`event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp-fake", object: "response", status: "in_progress", model: payload.model, output: [] } })}\n\n`)
      res.write(`event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "message", id: "msg-1", role: "assistant", status: "in_progress", content: [] } })}\n\n`)
      res.write(`event: response.output_text.delta\ndata: ${JSON.stringify({ type: "response.output_text.delta", item_id: "msg-1", output_index: 0, content_index: 0, delta: ANSWER })}\n\n`)
      res.write(`event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "message", id: "msg-1", role: "assistant", status: "completed", content: [{ type: "output_text", text: ANSWER }] } })}\n\n`)
      res.write(`event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp-fake", object: "response", status: "completed", model: payload.model, output: [{ type: "message", id: "msg-1", role: "assistant", content: [{ type: "output_text", text: ANSWER }] }], usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 } } })}\n\n`)
      res.end()
      return
    }
    return json(res, 200, {
      id: "resp-fake",
      object: "response",
      created_at: 0,
      status: "completed",
      model: payload.model,
      output: [
        {
          type: "message",
          id: "msg-1",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: ANSWER }],
        },
      ],
      usage: { input_tokens: 3, output_tokens: 1, total_tokens: 4 },
    })
  }

  json(res, 404, { error: { message: `no route ${req.method} ${path}`, type: "not_found" } })
})

server.listen(port, "127.0.0.1", () => {
  console.log(`fake engine on http://127.0.0.1:${port}`)
})
