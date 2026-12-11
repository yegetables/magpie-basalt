// 上一次成功的发现结果：内存一份、磁盘一份。
//
// 这里**没有任何 TTL**：模型的刷新由用户点「获取模型」（= 调一次 models 钩子 = 一次真探）触发，
// 插件自己不定时、不过期。缓存只有一个用途：
//   探测失败时回落到上一次成功的结果，别让模型列表整个消失。
//
// 磁盘那份是必须的：magpie 的 CLI 每次调用都是新进程，只有落盘才能让
// 「引擎暂时不在线时仍然列得出上次的模型」跨进程生效。
// directory 是 magpie 配置目录（宿主给插件的 input.directory），文档允许插件在那里放文件。

import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const CACHE_FILE = ".magpie-basalt-last-good.json"
const VERSION = 2

const noop = () => {}

export function createCache({ directory = "", logger = noop } = {}) {
  const file = directory ? join(directory, CACHE_FILE) : ""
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
    /** 上一次成功的结果；地址对得上才算（换引擎不该吃到别处的模型）。 */
    last(base) {
      if (!memory) readDisk()
      if (!memory || memory.base !== base) return null
      return memory.value
    },
    save(base, value) {
      memory = { base, at: Date.now(), value }
      persist(memory)
    },
  }
}
