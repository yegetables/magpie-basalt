// 探测用的 HTTP 客户端：只发 GET，失败一律返回结构化对象，不抛。
//
// 一律先把响应读成文本，再决定要不要 JSON.parse：/metrics 既可能是 JSON（Basalt），
// 也可能是 Prometheus 文本（vLLM / llama.cpp）。一次请求喂给两个来源，谁也不多打一次。
//
// 时间预算：单口 1.5 秒，整套探测总预算 3 秒（引擎不在线时不能让「获取模型」按钮卡住）。

export const PROBE_TIMEOUT_MS = 1500
export const PROBE_BUDGET_MS = 3000

/** 旧名字：外部调用方与 live 脚本仍按 DEFAULT_TIMEOUT_MS 引。 */
export const DEFAULT_TIMEOUT_MS = PROBE_TIMEOUT_MS

/** 多个 signal 合成一个（旧 Node 没有 AbortSignal.any 时只用自己的）。 */
export function anySignal(signals) {
  const list = signals.filter(Boolean)
  if (!list.length) return undefined
  if (list.length === 1) return list[0]
  if (typeof AbortSignal.any === "function") return AbortSignal.any(list)
  return list[0]
}

/**
 * 带超时的 GET，返回 { ok, status, body, text, error }：
 *   body  JSON.parse 得出来才是对象，否则 null（文本口只看 text）。
 */
export async function fetchBody(url, { timeoutMs = PROBE_TIMEOUT_MS, apiKey = "", signal } = {}) {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), Math.max(200, timeoutMs))
  timer.unref?.()
  // 宿主取消（magpie 退出、用户刷新）或总预算到点时一起收掉。
  const combined = anySignal([controller.signal, signal])
  // 文本口（Prometheus）与 JSON 口都可能出现，两个都声明：引擎按自己支持的回。
  const headers = { accept: "application/json, text/plain;q=0.9", "cache-control": "no-store" }
  if (apiKey) headers.authorization = `Bearer ${apiKey}`
  try {
    const response = await fetch(url, { signal: combined, headers })
    const text = await response.text()
    let body = null
    try {
      body = text ? JSON.parse(text) : null
    } catch {
      body = null
    }
    return { ok: response.ok, status: response.status, body, text }
  } catch (error) {
    const aborted = error?.name === "AbortError" || error?.name === "TimeoutError"
    return {
      ok: false,
      status: 0,
      body: null,
      text: "",
      error: aborted ? `请求超时（${Math.round(timeoutMs)}ms）` : String(error?.message || error),
    }
  } finally {
    clearTimeout(timer)
  }
}

/** 只要 JSON 的调用方（登录真探、测试）用的薄封装：解析不出来就是 body=null。 */
export async function fetchJson(url, options = {}) {
  const res = await fetchBody(url, options)
  return { ok: res.ok, status: res.status, body: res.body, error: res.error }
}
