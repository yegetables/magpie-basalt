// 插件本体：一个纯 HTTP 客户端。
//
// 不启动进程、不探测端口、不调 CLI。magpie 只会调用这几个钩子：
//   config / auth（methods、loader）/ provider.models
// 每次列模型时问一遍引擎「你有什么模型、什么能力」，元数据全部来自引擎自己。

import { createCache } from "./cache.mjs"
import { buildSeatModels, summarize } from "./models.mjs"
import {
  DEFAULT_TIMEOUT_MS,
  discover,
  probeHealth,
} from "./probe.mjs"
import {
  DEFAULTS,
  ICON,
  PROVIDER_ID,
  PROVIDER_NAME,
  apiBase,
  configDirectory,
  filterModelIds,
  resolveOptions,
} from "./options.mjs"

// 免密钥引擎也必须先「登录」一次，magpie 才会启用这个 provider；
// 这个哨兵值只是让登录有内容可存，loader 会把它当空 key 处理（不发 Authorization）。
const NO_KEY = "local-no-key"

function pickKey(auth, options) {
  if (options.apiKey) return options.apiKey
  const key = auth && auth.type === "api" && typeof auth.key === "string" ? auth.key.trim() : ""
  if (!key || key === NO_KEY) return ""
  return key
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

  const logOnce = (message) => {
    if (message === lastLogged) return
    lastLogged = message
    logger(message)
  }

  /** 拿发现结果：TTL 缓存 → 真实探测 → 上一次成功（降级）→ 空。 */
  async function loadDiscovery(apiKey) {
    if (!base) {
      logOnce("options.baseUrl 为空或不是 http/https 地址，先返回空模型表（config 里用默认地址占位）")
      return { discovery: null, error: "baseUrl 为空" }
    }
    const fresh = cache.fresh(base)
    if (fresh) return { discovery: fresh, cached: true }

    if (inflight) return await inflight
    inflight = (async () => {
      const result = await discover(base, { apiKey, timeoutMs: DEFAULT_TIMEOUT_MS, logger })
      if (result.ok) {
        cache.save(base, result)
        for (const note of result.errors) logger(note)
        return { discovery: result, cached: false }
      }
      const reason = result.errors.join("；") || "引擎不可达"
      const last = cache.last(base)
      if (last) {
        logOnce(`没拿到模型清单，改用上一次成功的缓存：${reason}`)
        return { discovery: last, cached: true, stale: true, error: reason }
      }
      logOnce(`没拿到模型清单，且没有缓存可用，先返回空模型表：${reason}`)
      return { discovery: null, error: reason }
    })()
    try {
      return await inflight
    } finally {
      inflight = null
    }
  }

  function pickModels(discovery) {
    const allowed = new Set(filterModelIds(discovery.models.map((model) => model.id), options.modelFilter))
    return { ...discovery, models: discovery.models.filter((model) => allowed.has(model.id)) }
  }

  return {
    async config(cfg) {
      cfg.provider ??= {}
      // 用户已经在 plugins.json 里写了自己的 provider 配置就尊重它（??=）。
      cfg.provider[PROVIDER_ID] ??= {
        name: PROVIDER_NAME,
        npm: "@ai-sdk/openai-compatible",
        api: apiBase(base || DEFAULTS.baseUrl),
        models: {},
      }
    },

    auth: {
      provider: PROVIDER_ID,
      icon: ICON,
      // 本地引擎通常只有一个槽位：串行比并发更符合它的实际能力。
      maxConcurrency: 1,
      // 不做 UI 开关：baseUrl / apiKey 一律走 options JSON。
      options: [],
      methods: [
        {
          type: "api",
          label: "本地引擎（无密钥可留空）",
          placeholder: "sk-…",
          async authorize() {
            // 免密钥引擎也需要一条「已登录」记录，magpie 才会启用这个 provider。
            return { type: "success", key: options.apiKey || NO_KEY }
          },
        },
      ],
      async loader(getAuth) {
        let auth
        try {
          auth = await getAuth()
        } catch {
          auth = undefined
        }
        const key = pickKey(auth, options)
        return {
          baseURL: apiBase(base || DEFAULTS.baseUrl),
          apiKey: key || undefined,
          async fetch(url, init) {
            try {
              const response = await fetch(url, init)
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
        const apiKey = pickKey(extra?.auth ?? provider?.auth, options)
        const { discovery, cached, stale, error } = await loadDiscovery(apiKey)
        if (!discovery) return {}

        const picked = pickModels(discovery)
        if (!picked.models.length) {
          logger(
            `modelFilter「${options.modelFilter}」过滤掉了所有模型（引擎报了 ${discovery.models.length} 个）`,
          )
          return {}
        }

        const models = buildSeatModels(picked, options, base)
        const signature = `${base}|${picked.models.map((model) => model.id).join(",")}`
        if (!cached) {
          logger(`已发现 ${picked.models.length} 个模型${stale ? "（缓存）" : ""}：${summarize(picked, options)}`)
          if (discovery.structuredOutput) {
            const formats = discovery.structuredOutput.formats.join("/")
            logger(
              `结构化输出：${formats}${discovery.structuredOutput.constrainedDecoding ? "（引擎侧约束解码）" : ""}`,
            )
          }
          lastLogged = signature
        } else if (signature !== lastLogged && !stale) {
          logger(`使用缓存：${summarize(picked, options)}`)
          lastLogged = signature
        }
        for (const model of picked.models) {
          if (!model.loaded) logger(`模型 ${model.id} 在引擎里未加载（loaded=false），仍然列出`)
        }
        return models
      },
    },
  }
}
