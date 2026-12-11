// 插件本体：一个纯 HTTP 客户端。
//
// 不启动进程、不探测端口、不调 CLI。magpie 只会调用这几个钩子：
//   config / auth（methods、loader）/ provider.models
// 每次列模型时问一遍引擎「你有什么模型、什么能力」，元数据全部来自引擎自己。

import { createCache } from "./cache.mjs"
import { buildSeatModels, planProtocols, summarize } from "./models.mjs"
import {
  DEFAULT_TIMEOUT_MS,
  discover,
  probeHealth,
} from "./probe.mjs"
import {
  DEFAULTS,
  ICON,
  PROTOCOL_NPM,
  PROVIDER_ID,
  PROVIDER_NAME,
  SWITCH_KEYS,
  apiBase,
  configDirectory,
  excludeModelIds,
  filterModelIds,
  protocolFrom,
  resolveOptions,
} from "./options.mjs"

// 免密钥引擎也必须先「登录」一次，magpie 才会启用这个 provider，而且它要求登录必须给出一个 key。
// 所以这里用一个占位值满足登录；真正发出去的 key 只认 options.apiKey，
// 没有 key 时 loader 会把 magpie 回填进请求头里的 Authorization / x-api-key 全部剥掉。
const NO_KEY = "local-no-key"

function withoutAuth(init) {
  const headers = init?.headers
  if (!headers) return init
  const drop = /^(authorization|x-api-key)$/i
  if (typeof Headers !== "undefined" && headers instanceof Headers) {
    const copy = new Headers(headers)
    for (const name of ["authorization", "x-api-key"]) copy.delete(name)
    return { ...init, headers: copy }
  }
  if (Array.isArray(headers)) {
    return { ...init, headers: headers.filter((entry) => !drop.test(String(entry?.[0] ?? ""))) }
  }
  if (typeof headers === "object") {
    const copy = {}
    for (const [name, value] of Object.entries(headers)) {
      if (!drop.test(name)) copy[name] = value
    }
    return { ...init, headers: copy }
  }
  return init
}

/** key 只有一个来源：options.apiKey（登录框里的 key 不参与，免得占位值被当成真 key 发出去）。 */
function pickKey(options) {
  return options.apiKey || ""
}

function errorResponse(url, status, message) {
  const isMessages = /\/messages(?:\?|$)/.test(String(url || ""))
  const body = isMessages
    ? { type: "error", error: { type: status === 503 ? "overloaded_error" : "api_error", message } }
    : { error: { message, type: "engine_unavailable", code: "engine_unavailable" } }
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  })
}

export function createBasaltPlugin(input, rawOptions) {
  const options = resolveOptions(input, rawOptions)
  const base = options.baseUrl
  const logger = (message) => {
    try {
      console.log(`[basalt] ${message}`)
    } catch {
      /* 宿主可能已经关闭 */
    }
  }
  const cache = createCache({
    ttlSeconds: options.refreshSeconds,
    directory: configDirectory(input),
    logger,
  })

  let inflight = null
  let lastLogged = ""
  const loggedNotes = new Set()
  // 引擎报的并发槽位；auth.maxConcurrency 用 getter 读它。
  // 用户把 options.maxConcurrency 钉死时用它，否则先按 1，等探测结果回来再改。
  let serving = options.maxConcurrency > 0 ? options.maxConcurrency : 1
  let servingLogged = false

  const logNote = (message) => {
    if (loggedNotes.has(message)) return
    loggedNotes.add(message)
    logger(message)
  }

  // 两个协议开关（auth.options，magpie 的供应商编辑器里点着切）。
  // 改开关只会重列模型、不重启插件，所以每次列模型都要重新问一遍宿主。
  const readSwitch = (key) => {
    try {
      return input?.magpie?.option?.(PROVIDER_ID, key) === true
    } catch {
      return false
    }
  }
  const liveSwitches = () => ({
    useResponses: readSwitch(SWITCH_KEYS.responses),
    useMessages: readSwitch(SWITCH_KEYS.messages),
  })
  /** 主协议：useResponses > useMessages > options.protocol > 默认 chat。 */
  const primaryProtocol = () => protocolFrom(options.protocolOption, liveSwitches())

  /**
   * 引擎自报、但 magpie 模型形状里没有字段的能力：一条进 app.log（`magpie log -n`），
   * 同时写进 README 的能力表。没有 client（单测、scripts/live.mjs）就退回 console。
   */
  const logEngine = (engine) => {
    if (!engine) return
    const say = (value) => (value === null || value === undefined ? "?" : String(value))
    const message =
      `引擎 ${say(engine.version) || "?"} 能力：quant=${say(engine.quant) || "?"} kv=${say(engine.kv) || "?"}` +
      ` logit_bias=${say(engine.logitBias)}（词表大小，支持 logit_bias）` +
      ` spec=${say(engine.spec)} mtp_max=${say(engine.mtpMax)}（投机解码窗口）` +
      ` elastic_kv_ceiling=${say(engine.elasticKvCeiling)} batch_slots=${say(engine.batchSlots)}` +
      ` expert_slots=${say(engine.expertSlots)}/${say(engine.expertTotal)}`
    if (loggedNotes.has(message)) return
    loggedNotes.add(message)
    const appLog = input?.client?.app?.log
    if (typeof appLog === "function") {
      try {
        const pending = appLog({ body: { service: "basalt", level: "info", message } })
        // 老宿主可能返回非 Promise；失败也不该影响列模型。
        if (pending && typeof pending.catch === "function") pending.catch(() => {})
      } catch {
        logger(message)
      }
      return
    }
    logger(message)
  }

  /** 拿发现结果：TTL 缓存 → 真实探测 → 上一次成功（降级）→ 空。 */
  async function loadDiscovery(apiKey, { refresh = false, signal } = {}) {
    if (!base) {
      logNote("options.baseUrl 为空或不是 http/https 地址，先返回空模型表（config 里用默认地址占位）")
      return { discovery: null, error: "baseUrl 为空" }
    }
    // 用户点刷新时 magpie 会传 refresh:true：绕过 TTL，但失败仍然回退到缓存。
    if (!refresh) {
      const fresh = cache.fresh(base)
      if (fresh) return { discovery: fresh, cached: true }
    }

    if (inflight) return await inflight
    inflight = (async () => {
      const result = await discover(base, { apiKey, timeoutMs: DEFAULT_TIMEOUT_MS, logger, signal })
      if (result.ok) {
        cache.save(base, result)
        for (const note of result.errors) logNote(note)
        return { discovery: result, cached: false }
      }
      const reason = result.errors.join("；") || "引擎不可达"
      const last = cache.last(base)
      if (last) {
        logNote(`没拿到模型清单，改用上一次成功的缓存：${reason}`)
        return { discovery: last, cached: true, stale: true, error: reason }
      }
      logNote(`没拿到模型清单，且没有缓存可用，先返回空模型表：${reason}`)
      return { discovery: null, error: reason }
    })()
    try {
      return await inflight
    } finally {
      inflight = null
    }
  }

  function pickModels(discovery) {
    const whitelisted = filterModelIds(
      discovery.models.map((model) => model.id),
      options.modelFilter,
    )
    const allowed = new Set(excludeModelIds(whitelisted, options.exclude))
    return { ...discovery, models: discovery.models.filter((model) => allowed.has(model.id)) }
  }

  return {
    async config(cfg) {
      cfg.provider ??= {}
      // 用户已经在 plugins.json 里写了自己的 provider 配置就尊重它（??=）。
      // npm 跟着主协议走：它决定 magpie 把请求发到 /chat/completions、/responses 还是 /messages。
      cfg.provider[PROVIDER_ID] ??= {
        name: PROVIDER_NAME,
        npm: PROTOCOL_NPM[primaryProtocol()],
        api: apiBase(base || DEFAULTS.baseUrl),
        models: {},
      }
    },

    auth: {
      provider: PROVIDER_ID,
      icon: ICON,
      // 本地引擎通常只有一个槽位：串行比并发更符合它的实际能力。
      // 引擎报槽位时以它为准：/v1/status concurrency.serving → /metrics engine.batch_slots
      // → /props total_slots；用户把 options.maxConcurrency 钉死时用它（宿主注册那一刻还没探测，先按 1）。
      get maxConcurrency() {
        return serving
      },
      // 唯一能在 magpie 界面上点着切的机制：auth.options 的布尔开关。
      // key 必须是 [a-z0-9_-]（驼峰会被 host.js 静默丢掉），label 最长 60 字。
      // 值由宿主保存并在每次列模型时重新读，改开关不用重启插件。
      options: [
        {
          key: SWITCH_KEYS.responses,
          label: "用 Responses 协议",
          labels: { zh: "用 Responses 协议（/v1/responses）" },
          description: "打开则优先用它；与「用 Messages 协议」同开时以本项为准",
          default: false,
          placement: "top",
        },
        {
          key: SWITCH_KEYS.messages,
          label: "用 Messages 协议",
          labels: { zh: "用 Messages 协议（/v1/messages）" },
          description: "「用 Responses 协议」打开时本项无效",
          default: false,
          placement: "top",
        },
      ],
      methods: [
        {
          type: "api",
          label: "本地引擎（无密钥可留空）",
          placeholder: "sk-…",
          async authorize() {
            // magpie 要求登录必须给出一个 key；这个占位值不会发到引擎（见 withoutAuth）。
            // 真正的 key 写 options.apiKey。
            return { type: "success", key: NO_KEY }
          },
        },
      ],
      async loader(getAuth) {
        // 登录里的 key 不参与（见 pickKey），这里只是为了拿一次登录状态。
        try {
          await getAuth()
        } catch {
          /* 没登录也照样能用 options.apiKey */
        }
        const key = pickKey(options)
        return {
          baseURL: apiBase(base || DEFAULTS.baseUrl),
          apiKey: key || undefined,
          async fetch(url, init) {
            // magpie 会把登录时的占位 key 回填进请求头；没有真 key 就剥掉，
            // 免密钥引擎不该收到 Authorization / x-api-key。
            const request = key ? init : withoutAuth(init)
            try {
              const response = await fetch(url, request)
              if (response.status === 401 || response.status === 403) {
                logger(
                  `引擎要求 API key（HTTP ${response.status}）：把 key 写进 options.apiKey（magpie plugin options ${PROVIDER_ID} '{"apiKey":"sk-…"}'）`,
                )
              }
              return response
            } catch (error) {
              // 请求已经失败，补一次 /health 把「不可达 / 需要 key」说清楚。
              const health = await probeHealth(base, { apiKey: key })
              const detail = health.up
                ? `引擎在线但这次请求失败：${error?.message || error}`
                : health.needsKey
                  ? `本地引擎 ${base} 要求 API key（HTTP 401/403）：把 key 写进 options.apiKey`
                  : `连不上本地引擎 ${base || "(未配置 baseUrl)"}：${health.error}`
              logger(detail)
              return errorResponse(url, health.up ? 502 : 503, detail)
            }
          },
        }
      },
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, extra = {}) {
        const apiKey = pickKey(options)
        const { discovery, cached, stale } = await loadDiscovery(apiKey, {
          refresh: extra?.refresh === true,
          signal: extra?.signal,
        })
        if (!discovery) return {}

        const picked = pickModels(discovery)
        if (!picked.models.length) {
          logNote(
            `modelFilter「${options.modelFilter}」/ exclude「${options.exclude.join(",")}」过滤掉了所有模型（引擎报了 ${discovery.models.length} 个）`,
          )
          return {}
        }
        // 并发：用户钉死的优先，否则用引擎报的槽位（status → metrics.batch_slots → props.total_slots）。
        if (options.maxConcurrency > 0) {
          serving = options.maxConcurrency
        } else if (discovery.maxConcurrency) {
          serving = discovery.maxConcurrency
        }
        if (!servingLogged) {
          servingLogged = true
          logNote(
            options.maxConcurrency > 0
              ? `并发上限按 options.maxConcurrency=${options.maxConcurrency}`
              : `并发上限 ${serving}（引擎报的槽位）`,
          )
        }
        logEngine(discovery.engine)

        // 协议：主协议（开关 > protocol 选项）与引擎 dialects 求交，alsoExpose 一起过一遍。
        const plan = planProtocols(picked, options, primaryProtocol())
        for (const note of plan.notes) logNote(note)

        const models = buildSeatModels(picked, options, base, plan.protocols)
        const signature = `${base}|${picked.models.map((model) => model.id).join(",")}`
        if (!cached) {
          logNote(`已发现 ${picked.models.length} 个模型：${summarize(picked, options)}`)
          if (discovery.structuredOutput) {
            const formats = discovery.structuredOutput.formats.join("/")
            logNote(`结构化输出：${formats}${discovery.structuredOutput.constrainedDecoding ? "（引擎侧约束解码）" : ""}`)
          }
          lastLogged = signature
        } else if (signature !== lastLogged && !stale) {
          logNote(`使用缓存：${summarize(picked, options)}`)
          lastLogged = signature
        }
        const guessed = picked.models.filter((model) => !model.context)
        if (guessed.length) {
          logNote(`引擎没报上下文，按 options.contextTokens=${options.contextTokens} 占位`)
        }
        for (const model of picked.models) {
          if (!model.loaded) logNote(`模型 ${model.id} 在引擎里未加载（loaded=false），仍然列出`)
        }
        return models
      },
    },
  }
}
