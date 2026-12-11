// 插件选项：把 plugins.json 里的 options 收成一份运行配置。
//
// 这里没有进程、没有 CLI、没有端口扫描——只有「引擎在哪、要不要带 key、开哪些座位」。
// 所有字段都有默认值，缺省即开箱可用；真正决定模型元数据的永远是引擎自己的响应。

export const PROVIDER_ID = "basalt"
export const PROVIDER_NAME = "本地模型"

export const ICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect x='1' y='1' width='30' height='30' rx='8' fill='%230f172a'/%3E%3Cpath d='M8 22.5 16 8l8 14.5' stroke='%2338bdf8' stroke-width='2.2' fill='none' stroke-linejoin='round'/%3E%3Cpath d='M11.5 18.5h9' stroke='%2322d3ee' stroke-width='2.2' stroke-linecap='round'/%3E%3Ccircle cx='16' cy='8' r='2.2' fill='%2334d399'/%3E%3C/svg%3E"

export const DEFAULTS = {
  baseUrl: "http://127.0.0.1:8080",
  apiKey: "",
  outputTokens: 16384,
  contextTokens: 262144,
  // 默认只开 chat：一个模型只注册一个条目。
  // magpie 的 gateway 会把 agent 发来的任意 API（chat / messages / responses）
  // 翻译成条目声明的那一种（由 npm 决定），所以多开座位只是重复注册同一模型。
  // 需要直连原生端点时才在 options.seats 里单独打开（见 README「为什么默认只有一个条目」）。
  seats: { chat: true, messages: false, responses: false },
  reasoningLevels: ["none", "low", "medium", "high", "max"],
  refreshSeconds: 60,
  modelFilter: "",
  // 0 = 自动：/v1/status concurrency.serving → /metrics engine.batch_slots → /props total_slots → 1
  maxConcurrency: 0,
  // engine（默认）：显示名就是引擎报的 alias，零修饰；seat：<alias> · Chat（本地 NVFP4）。
  nameStyle: "engine",
}

/** 显示名风格：engine | seat。非法值一律回落 engine。 */
export const NAME_STYLES = ["engine", "seat"]

function asNameStyle(value) {
  const text = typeof value === "string" ? value.trim().toLowerCase() : ""
  return NAME_STYLES.includes(text) ? text : "engine"
}

/** 座位 → AI SDK 包名（请求路径由 magpie 按包名固定）。 */
export const SEAT_NPM = {
  chat: "@ai-sdk/openai-compatible",
  messages: "@ai-sdk/anthropic",
  responses: "@ai-sdk/openai",
}

export const SEAT_LABELS = { chat: "Chat", messages: "Messages", responses: "Responses" }

/** 座位 → 引擎方言路径（/v1/status 的 dialects 用来判断开哪几个座位）。 */
export const SEAT_DIALECT = {
  chat: "/v1/chat/completions",
  messages: "/v1/messages",
  responses: "/v1/responses",
}

function asBool(value, fallback) {
  if (typeof value === "boolean") return value
  if (value === "true" || value === 1 || value === "1") return true
  if (value === "false" || value === 0 || value === "0") return false
  return fallback
}

function asNumber(value, fallback) {
  const n = typeof value === "number" ? value : Number.parseFloat(String(value ?? "").trim())
  return Number.isFinite(n) ? n : fallback
}

function asPositive(value, fallback) {
  const n = asNumber(value, fallback)
  return n > 0 ? n : fallback
}

/**
 * 归一化引擎地址：允许 `http://host:8080`、`http://host:8080/`、`http://host:8080/v1`，
 * 一律收成不带尾斜杠、不带 `/v1` 的根地址（避免拼出 /v1/v1）。
 * 空串或非法值返回 ""，由调用方走降级分支。
 */
export function normalizeBase(value) {
  const text = typeof value === "string" ? value.trim() : ""
  if (!text) return ""
  let url
  try {
    url = new URL(text)
  } catch {
    return ""
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return ""
  const path = url.pathname
    .replace(/\/+$/, "")
    .replace(/\/v1$/i, "")
    .replace(/\/+$/, "")
  url.pathname = path
  url.search = ""
  url.hash = ""
  return url.toString().replace(/\/+$/, "")
}

/** 引擎根地址 → AI SDK 的 baseURL。 */
export function apiBase(base) {
  return base ? `${base}/v1` : ""
}

// 旧版宿主把 options 摊成单值开关（只对插件声明的 auth.options 生效）；
// 新版直接把整个 options 对象当工厂第二参传进来。两条路都留着，以第二参为准。
function readOption(input, key) {
  try {
    const value = input?.magpie?.option?.(PROVIDER_ID, key)
    return value === undefined || value === null ? undefined : value
  } catch {
    return undefined
  }
}

/**
 * @param input  插件工厂拿到的 input（可能没有 magpie）
 * @param raw    plugins.json 里这一项的 options（magpie 也会直接传进来）
 */
export function resolveOptions(input, raw) {
  // 来源优先级：默认值 < input.magpie.options < 单值 option() < 工厂第二个参数。
  // magpie 不同版本把 options 交给插件的方式不一样：有的是函数，有的是对象。
  let fromInput = input?.magpie?.options
  if (typeof fromInput === "function") {
    try {
      fromInput = fromInput()
    } catch {
      fromInput = undefined
    }
  }
  const o = {
    ...DEFAULTS,
    ...(fromInput && typeof fromInput === "object" ? fromInput : {}),
  }
  for (const key of ["baseUrl", "apiKey", "modelFilter", "nameStyle"]) {
    const single = readOption(input, key)
    if (typeof single === "string") o[key] = single
  }
  for (const key of ["outputTokens", "contextTokens", "refreshSeconds", "maxConcurrency"]) {
    const single = readOption(input, key)
    if (typeof single === "number" && Number.isFinite(single)) o[key] = single
  }
  // 宿主直接传进来的那份最权威。
  Object.assign(o, raw && typeof raw === "object" ? raw : {})

  const seat = o.seats && typeof o.seats === "object" ? o.seats : {}
  const levels = Array.isArray(o.reasoningLevels)
    ? o.reasoningLevels.map((level) => String(level).trim()).filter(Boolean)
    : DEFAULTS.reasoningLevels

  return {
    baseUrl: normalizeBase(o.baseUrl),
    apiKey: typeof o.apiKey === "string" ? o.apiKey.trim() : "",
    outputTokens: asPositive(o.outputTokens, DEFAULTS.outputTokens),
    contextTokens: asPositive(o.contextTokens, DEFAULTS.contextTokens),
    refreshSeconds: Math.max(0, asNumber(o.refreshSeconds, DEFAULTS.refreshSeconds)),
    modelFilter: typeof o.modelFilter === "string" ? o.modelFilter.trim() : "",
    // 显示名只认引擎的 alias：默认原样复用，seat 才拼座位与量化。
    nameStyle: asNameStyle(o.nameStyle),
    reasoningLevels: levels.length ? levels : DEFAULTS.reasoningLevels,
    // 0 = 自动（由引擎报的槽位决定）；正数 = 用户钉死。
    maxConcurrency: Math.max(0, Math.floor(asNumber(o.maxConcurrency, DEFAULTS.maxConcurrency))),
    seats: {
      chat: asBool(seat.chat, DEFAULTS.seats.chat),
      messages: asBool(seat.messages, DEFAULTS.seats.messages),
      responses: asBool(seat.responses, DEFAULTS.seats.responses),
    },
  }
}

/** modelFilter：逗号分隔的子串白名单，空 = 全部。 */
export function filterModelIds(ids, filter) {
  const rules = String(filter || "")
    .split(",")
    .map((rule) => rule.trim().toLowerCase())
    .filter(Boolean)
  if (!rules.length) return ids
  return ids.filter((id) => rules.some((rule) => id.toLowerCase().includes(rule)))
}

/** 插件自己能存文件的地方：magpie 的配置目录。 */
export function configDirectory(input) {
  if (input && typeof input.directory === "string" && input.directory) return input.directory
  const xdg = process.env.XDG_CONFIG_HOME
  if (xdg) return `${xdg}/magpie`
  const home = process.env.HOME || ""
  return home ? `${home}/.config/magpie` : ""
}
