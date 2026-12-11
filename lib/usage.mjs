// 用量卡（auth.usage）的两个窗口：显存、专家驻留。
//
// 只用引擎自己报出来的数字，一个都不硬编码：
//   显存   /metrics hardware.gpus[0].mem_used / mem_total（字节）
//          → 拿不到再退 /v1/status machine.gpu.used_mib / total_mib（MiB）
//   驻留   /metrics engine.expert_slots / engine.expert_total（个）
//   命中   /v1/status last_timings cache_n / (cache_n + prompt_n)
//          → 拿不到再退 /metrics requests[最后一个].hit_rate（0–1）
//
// 两个口各 1.5 秒、并行；引擎不在线就整体返回 { error: "引擎不可达" }，不让 Gaia 卡住。
// 某个窗口的数字取不到就整个窗口不返回（不编数字）。

import { PROBE_TIMEOUT_MS, fetchJson } from "./probe.mjs"

const GIB = 1024 ** 3
const MIB = 1024

const round1 = (value) => Math.round(value * 10) / 10
const group = (value) => String(Math.round(value)).replace(/\B(?=(\d{3})+(?!\d))/g, ",")

function num(value) {
  if (value === null || value === undefined || value === "") return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/** 显存窗口：/metrics 的字节数优先，再退 /v1/status 的 MiB。取不到 → null。 */
export function vramWindow(metrics, status) {
  let usedGib
  let totalGib

  const gpu = Array.isArray(metrics?.hardware?.gpus) ? metrics.hardware.gpus[0] : null
  const bytesUsed = num(gpu?.mem_used)
  const bytesTotal = num(gpu?.mem_total)
  if (bytesTotal !== null && bytesTotal > 0 && bytesUsed !== null) {
    usedGib = bytesUsed / GIB
    totalGib = bytesTotal / GIB
  } else {
    const machine = status?.machine?.gpu
    const mibUsed = num(machine?.used_mib)
    const mibTotal = num(machine?.total_mib)
    if (mibTotal !== null && mibTotal > 0 && mibUsed !== null) {
      usedGib = mibUsed / MIB
      totalGib = mibTotal / MIB
    }
  }
  if (usedGib === undefined) return null

  const amount = round1(usedGib)
  const limit = round1(totalGib)
  return {
    name: "显存",
    used: round1((usedGib / totalGib) * 100),
    display: `${amount.toFixed(1)} / ${limit.toFixed(1)} GiB`,
    amount,
    limit,
    unit: "GiB",
  }
}

/** KV 缓存命中率（百分比）：/v1/status 的 last_timings 优先，再退 /metrics 最后一条请求。 */
export function cacheHit(status, metrics) {
  const timings = status?.last_timings
  const cached = num(timings?.cache_n)
  const prompt = num(timings?.prompt_n)
  if (cached !== null && prompt !== null && cached + prompt > 0) {
    return Math.min(100, Math.max(0, (cached / (cached + prompt)) * 100))
  }
  const rows = Array.isArray(metrics?.requests) ? metrics.requests : []
  const last = rows[rows.length - 1]
  const rate = num(last?.hit_rate)
  if (rate !== null) return Math.min(100, Math.max(0, rate * 100))
  return null
}

/**
 * 专家驻留窗口：/metrics engine.expert_slots / expert_total。
 * 命中率只放进 display —— 命中率高是好事，做成 meter 会读成「快满了」。
 */
export function expertWindow(metrics, status) {
  const resident = num(metrics?.engine?.expert_slots)
  const total = num(metrics?.engine?.expert_total)
  if (resident === null || total === null || total <= 0) return null
  const hit = cacheHit(status, metrics)
  const suffix = hit === null ? "" : ` · 命中 ${hit.toFixed(1)}%`
  return {
    name: "专家驻留",
    used: round1((resident / total) * 100),
    display: `${group(resident)} / ${group(total)}${suffix}`,
    amount: Math.round(resident),
    limit: Math.round(total),
    unit: "个",
  }
}

/**
 * 读一份用量。永不抛：引擎不可达 → { error }；有数就给 { plan, windows }。
 *
 * @param {string} base 归一化后的引擎根地址
 */
export async function readUsage(base, { apiKey = "", timeoutMs = PROBE_TIMEOUT_MS, signal } = {}) {
  if (!base) return { error: "引擎不可达" }
  const [metricsRes, statusRes] = await Promise.all([
    fetchJson(`${base}/metrics`, { timeoutMs, apiKey, signal }),
    fetchJson(`${base}/v1/status`, { timeoutMs, apiKey, signal }),
  ])
  const metrics = metricsRes.ok && metricsRes.body && typeof metricsRes.body === "object" ? metricsRes.body : null
  const status = statusRes.ok && statusRes.body && typeof statusRes.body === "object" ? statusRes.body : null
  if (!metrics && !status) return { error: "引擎不可达" }

  const windows = [vramWindow(metrics, status), expertWindow(metrics, status)].filter(Boolean)
  if (!windows.length) return { error: "引擎没报出显存或专家驻留" }
  return { plan: "本地引擎", windows }
}
