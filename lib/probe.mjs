// 探测门面（兼容层）：超时常量、HTTP 客户端、登录真探、健康检查。
//
// 真正的编排在 engine/index.mjs，引擎知识在 engine/sources/ 里一个来源一个文件。
// 这里保留旧名字，是为了 plugin.mjs / scripts / 测试的 import 不用跟着搬家。

import { PROBE_TIMEOUT_MS, fetchJson } from "./engine/http.mjs"
import { listRows } from "./engine/sources/openai.mjs"

export { DEFAULT_TIMEOUT_MS, PROBE_BUDGET_MS, PROBE_TIMEOUT_MS, anySignal, fetchBody, fetchJson } from "./engine/http.mjs"
export { discover } from "./engine/index.mjs"

/** loader 里请求失败时，补一次 /health 让错误信息说人话。 */
export async function probeHealth(base, { apiKey = "", timeoutMs = 1200 } = {}) {
  if (!base) return { up: false, error: "没有配置 baseUrl" }
  const res = await fetchJson(`${base}/health`, { timeoutMs, apiKey })
  if (!res.ok) {
    if (res.status === 401 || res.status === 403) return { up: false, needsKey: true, error: `HTTP ${res.status}` }
    return { up: false, error: res.status ? `HTTP ${res.status}` : res.error }
  }
  return { up: true, body: res.body }
}

/**
 * 登录（auth.methods[].authorize）里的那一次真探：先 /v1/models，不通再 /health。
 * 探不通就别让用户签一台死引擎，所以这里的失败一定带一句能看懂的 why。
 *
 * @returns {{ ok: boolean, models?: string[], status?: number, error?: string, needsKey?: boolean }}
 */
export async function probeEngine(base, { apiKey = "", timeoutMs = PROBE_TIMEOUT_MS, signal } = {}) {
  if (!base) return { ok: false, error: "没有填引擎地址" }
  const list = await fetchJson(`${base}/v1/models`, { timeoutMs, apiKey, signal })
  if (list.ok) {
    const rows = listRows(list.body)
    if (!rows.length) return { ok: false, status: list.status, error: `${base}/v1/models 没有列出任何模型` }
    return { ok: true, status: list.status, models: rows.map((row) => row.id.trim()) }
  }
  if (list.status === 401 || list.status === 403) {
    return { ok: false, status: list.status, needsKey: true, error: `引擎要求 API key（HTTP ${list.status}）` }
  }
  const health = await probeHealth(base, { apiKey, timeoutMs })
  if (health.up) return { ok: true, models: [] }
  return { ok: false, status: list.status, error: health.error || list.error || `HTTP ${list.status}` }
}
