// 插件选项：把 plugins.json 里的 options 收成一份运行配置。
//
// 这里没有进程、没有 CLI、没有端口扫描——只有「引擎在哪、要不要带 key、开哪些座位」。
// 所有字段都有默认值，缺省即开箱可用；真正决定模型元数据的永远是引擎自己的响应。

export const PROVIDER_ID = "basalt"
export const PROVIDER_NAME = "本地模型"

export const ICON =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect x='1' y='1' width='30' height='30' rx='8' fill='%230f172a'/%3E%3Cpath d='M8 22.5 16 8l8 14.5' stroke='%2338bdf8' stroke-width='2.2' fill='none' stroke-linejoin='round'/%3E%3Cpath d='M11.5 18.5h9' stroke='%2322d3ee' stroke-width='2.2' stroke-linecap='round'/%3E%3Ccircle cx='16' cy='8' r='2.2' fill='%2334d399'/%3E%3C/svg%3E"

export const DEFAULTS = {
  // 引擎地址的最后一层兜底：登录时填的 metadata.baseUrl > options.baseUrl > 这里。
  baseUrl: "http://127.0.0.1:8081",
  apiKey: "",
  outputTokens: 16384,
  contextTokens: 262144,
  // 主协议：chat | responses | messages（非法值回落 chat）。
  // 一个模型只注册一个条目，这个条目声明 protocol 选中的那一种协议。
  // magpie 的 gateway 会把 agent 发来的任意 API（chat / messages / responses）
  // 翻译成条目声明的那一种（由 npm 决定），所以多开协议只是重复注册同一模型。
  protocol: "chat",
  // 额外同时暴露的协议（仍与引擎 dialects 求交），空 = 只暴露主协议。
  alsoExpose: [],
  // 旧写法，已弃用：seats 映射到 protocol / alsoExpose（见 resolveOptions）。
  seats: { chat: true, messages: false, responses: false },
  // 推理档位：只在引擎**没给** reasoning_effort_levels 时用它（Basalt 0.7.2 就是这种）。
  reasoningLevels: ["none", "low", "medium", "high", "max"],
  // 模型条目上的 tag（magpie 的模型标签，最多 16 字符）：`<quant> · <ctxK>`。
  // false = 完全不输出 tag 字段。
  tag: true,
  modelFilter: "",
  // 按 id 子串排除的黑名单（与 modelFilter 互补），空 = 不排除。
  exclude: [],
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

// —— 协议（对齐 xingchiapi 的 baseAPI）——
// 一个条目只能声明一种 npm（= 一种上游协议），所以「协议」就是条目的身份。
// 顺序有意义：主协议引擎不支持时，按 chat → responses → messages 找第一个支持的。
export const PROTOCOLS = ["chat", "responses", "messages"]

/** 协议 → AI SDK 包名（请求路径由 magpie 按包名固定）。 */
export const PROTOCOL_NPM = {
  chat: "@ai-sdk/openai-compatible",
  responses: "@ai-sdk/openai",
  messages: "@ai-sdk/anthropic",
}

export const PROTOCOL_LABELS = { chat: "Chat", responses: "Responses", messages: "Messages" }

/** 协议 → 引擎方言路径（/v1/status 的 dialects 用来判断引擎支持哪几种）。 */
export const PROTOCOL_DIALECT = {
  chat: "/v1/chat/completions",
  responses: "/v1/responses",
  messages: "/v1/messages",
}

// 旧名字：probe.mjs 与老调用方仍按「座位」叫，值完全一样。
export const SEAT_NPM = PROTOCOL_NPM
export const SEAT_LABELS = PROTOCOL_LABELS
export const SEAT_DIALECT = PROTOCOL_DIALECT

// auth.options 里两个协议开关的 key：magpie 只收 [a-z0-9_-]{1,40}，
// 写成驼峰（useResponses）会被 host.js 的 optionsOf 静默丢掉，界面上根本不出现。
export const SWITCH_KEYS = { responses: "use-responses", messages: "use-messages" }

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

/** 协议名：非法值返回 ""，由调用方决定回落（主协议回落 chat）。 */
export function asProtocol(value) {
  const text = typeof value === "string" ? value.trim().toLowerCase() : ""
  return PROTOCOLS.includes(text) ? text : ""
}

/** 协议列表：数组或逗号分隔字符串；非法项丢掉，去重、保序。 */
export function asProtocolList(value) {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : []
  const out = []
  for (const item of raw) {
    const protocol = asProtocol(item)
    if (protocol && !out.includes(protocol)) out.push(protocol)
  }
  return out
}

/** 规则列表（exclude 用）：数组或逗号分隔字符串，收成全小写的子串。 */
function asRuleList(value) {
  const raw = Array.isArray(value) ? value : typeof value === "string" ? value.split(",") : []
  return raw.map((item) => String(item ?? "").trim().toLowerCase()).filter(Boolean)
}

/**
 * 主协议：useResponses > useMessages > protocol 选项 > 默认 chat。
 *
 * switches 必须在每次列模型时重新读：magpie 的开关改完只会重列模型（不重启插件），
 * 工厂那一刻读到的值会一直用到宿主重启为止。
 */
export function protocolFrom(protocolOption, switches = {}) {
  if (switches.useResponses === true) return "responses"
  if (switches.useMessages === true) return "messages"
  return asProtocol(protocolOption) || "chat"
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
  // 用户真正写过的那几份（默认值不算）：判断「这个键是用户给的还是默认的」。
  const given = [raw, fromInput].filter(
    (source) => source && typeof source === "object" && !Array.isArray(source),
  )
  const has = (key) => given.some((source) => Object.prototype.hasOwnProperty.call(source, key))
  const o = {
    ...DEFAULTS,
    ...(fromInput && typeof fromInput === "object" ? fromInput : {}),
  }
  for (const key of ["baseUrl", "apiKey", "modelFilter", "nameStyle"]) {
    const single = readOption(input, key)
    if (typeof single === "string") o[key] = single
  }
  for (const key of ["outputTokens", "contextTokens", "maxConcurrency"]) {
    const single = readOption(input, key)
    if (typeof single === "number" && Number.isFinite(single)) o[key] = single
  }
  // 宿主直接传进来的那份最权威。
  Object.assign(o, raw && typeof raw === "object" ? raw : {})

  const levels = Array.isArray(o.reasoningLevels)
    ? o.reasoningLevels.map((level) => String(level).trim()).filter(Boolean)
    : DEFAULTS.reasoningLevels

  // 协议：新写法（protocol / alsoExpose）优先，旧写法 seats 映射过来。
  // seats 只认用户真写过的那一份；DEFAULTS 里那份是给老调用方看的，不参与映射。
  const seatSource = given.map((source) => source.seats).find((seats) => seats && typeof seats === "object")
  let primary = ""
  let extra = []
  if (seatSource) {
    // 旧写法允许只写要改的那几项：没写的按默认值补齐，再按 chat → responses → messages 排。
    const seats = { ...DEFAULTS.seats, ...seatSource }
    const enabled = PROTOCOLS.filter((protocol) => asBool(seats[protocol], false))
    primary = enabled[0] || "chat"
    extra = enabled.slice(1)
  }
  // protocol 写了但拼错：按规格回落 chat，不猜用户想要哪种。
  if (has("protocol")) primary = asProtocol(o.protocol) || "chat"
  if (has("alsoExpose")) extra = asProtocolList(o.alsoExpose)
  if (!primary) primary = "chat"

  // 两个开关读一次：工厂里用这份，列模型时还会重新读（开关改了不重启插件）。
  const switches = {
    useResponses: asBool(readOption(input, SWITCH_KEYS.responses), asBool(o.useResponses, false)),
    useMessages: asBool(readOption(input, SWITCH_KEYS.messages), asBool(o.useMessages, false)),
  }
  const protocol = protocolFrom(primary, switches)
  const alsoExpose = extra.filter((item) => item !== protocol)
  const key = typeof o.apiKey === "string" ? o.apiKey.trim() : ""

  return {
    baseUrl: normalizeBase(o.baseUrl),
    apiKey: key,
    outputTokens: asPositive(o.outputTokens, DEFAULTS.outputTokens),
    contextTokens: asPositive(o.contextTokens, DEFAULTS.contextTokens),
    // tag 默认开；只有明确的 false/0/"false" 才关掉。
    tag: asBool(o.tag, DEFAULTS.tag),
    modelFilter: typeof o.modelFilter === "string" ? o.modelFilter.trim() : "",
    exclude: asRuleList(o.exclude),
    // 显示名只认引擎的 alias：默认原样复用，seat 才拼座位与量化。
    nameStyle: asNameStyle(o.nameStyle),
    reasoningLevels: levels.length ? levels : DEFAULTS.reasoningLevels,
    // 0 = 自动（由引擎报的槽位决定）；正数 = 用户钉死。
    maxConcurrency: Math.max(0, Math.floor(asNumber(o.maxConcurrency, DEFAULTS.maxConcurrency))),
    // protocol = 开关生效后的主协议；protocolOption = options 里写的那个（开关没开时用它）。
    protocol,
    protocolOption: primary,
    alsoExpose,
    switches,
    // 旧视图：协议集合摊回三个布尔，老的调用方与测试仍按 seats 读。
    seats: {
      chat: protocol === "chat" || alsoExpose.includes("chat"),
      messages: protocol === "messages" || alsoExpose.includes("messages"),
      responses: protocol === "responses" || alsoExpose.includes("responses"),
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

/** exclude：按 id 子串排除的黑名单，与 modelFilter 互补；空 = 一个都不排除。 */
export function excludeModelIds(ids, exclude) {
  const rules = asRuleList(exclude)
  if (!rules.length) return ids
  return ids.filter((id) => !rules.some((rule) => id.toLowerCase().includes(rule)))
}

/** 插件自己能存文件的地方：magpie 的配置目录。 */
export function configDirectory(input) {
  if (input && typeof input.directory === "string" && input.directory) return input.directory
  const xdg = process.env.XDG_CONFIG_HOME
  if (xdg) return `${xdg}/magpie`
  const home = process.env.HOME || ""
  return home ? `${home}/.config/magpie` : ""
}
