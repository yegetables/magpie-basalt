// 上一次成功的发现结果：内存一份、磁盘一份。
//
// - 内存：refreshSeconds 内直接复用，避免每次列模型都打引擎；
// - 磁盘：magpie 的 CLI 每次调用都是新进程，只有落盘才能让
//   「引擎暂时不可达时仍然列得出上次的模型」跨进程生效。

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const CACHE_FILE = ".magpie-basalt-last-good.json"
const VERSION = 1

const noop = () => {}

export function createCache({ ttlSeconds = 60, directory = "", logger = noop } = {}) {
  const file = directory ? join(directory, CACHE_FILE) : ""
  const ttlMs = Math.max(0, Number(ttlSeconds) || 0) * 1000
  let memory = null
  let diskRead = false

  function readDisk() {
    if (diskRead || !file) return
    diskRead = true
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"))
      if (parsed && parsed.version === VERSION && typeof parsed.base === "string" && parsed.value) {
        memory = { base: parsed.base, at: Number(parsed.at) || 0, value: parsed.value }
      }
    } catch {
      /* 没有缓存或缓存坏了都不影响正常流程 */
    }
  }

  function persist(entry) {
    if (!file) return
    try {
      mkdirSync(directory, { recursive: true })
      writeFileSync(file, JSON.stringify({ version: VERSION, base: entry.base, at: entry.at, value: entry.value }), {
        mode: 0o600,
      })
    } catch (error) {
      logger(`写缓存失败：${error?.message || error}`)
    }
  }

  return {
    /** TTL 内的缓存；ttl=0 时永远返回 null（= 不缓存）。 */
    fresh(base) {
      if (ttlMs <= 0) return null
      if (!memory) readDisk()
      if (!memory || memory.base !== base) return null
      if (Date.now() - memory.at > ttlMs) return null
      return memory.value
    },
    /** 忽略 TTL 的上一次成功结果（降级用）。 */
    last(base) {
      if (!memory) readDisk()
      if (!memory || memory.base !== base) return null
      return memory.value
    },
    save(base, value) {
      memory = { base, at: Date.now(), value }
      persist(memory)
    },
    clear() {
      memory = null
    },
  }
}
