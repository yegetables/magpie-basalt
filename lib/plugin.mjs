// 插件本体：一个纯 HTTP 客户端。
//
// 不启动进程、不探测端口、不调 CLI。magpie 只会调用这几个钩子：
//   config / auth（methods、loader、usage）/ provider.models
//
// 刷新策略（主人明确要求：不自动刷新）：
//   - `provider.models` 每次被调用就真探一次引擎；用户点「获取模型」= 调一次 models = 一次真探，这就是手动刷新。
//   - 同一轮列模型里的并发/连续调用共享一次探测结果（in-flight + 1 秒合并窗），不会一次列模型打四轮 HTTP。
//   - 真探失败 → 回落到上一次成功的磁盘缓存（magpie 的配置目录），并记一条日志；没有缓存就返回空表。
//   - 没有定时器、没有 TTL，也不碰 ctx 上任何东西：文档里的 ctx 成员只有
//     mtag / getAuth / caller / config / broke，本插件一个都不需要（更没有 ctx.refresh）。
//   - options 改了 magpie 会重新列模型（文档：「a change reaches the plugin without a restart」），
//     所以切协议、改 tag 开关也不需要插件主动刷新。
//
// 引擎地址三级：登录时填的 metadata.baseUrl > options.baseUrl > http://127.0.0.1:8081。

import { createCache } from "./cache.mjs"
import { buildSeatModels, planProtocols, provenanceLine, reasoningLevelsOf, summarize } from "./models.mjs"
import { PROBE_TIMEOUT_MS, discover, probeEngine, probeHealth } from "./probe.mjs"
import { readUsage } from "./usage.mjs"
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
  normalizeBase,
  protocolFrom,
  resolveOptions,
} from "./options.mjs"

// 同一轮列模型的合并窗：magpie 一次列模型可能连问几次（多个座位、编辑器、CLI），
// 1 秒内的重复调用共享同一次探测结果；超过就真探一次。
const COALESCE_MS = 1000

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
  // 工厂这一刻的地址：config 钩子要求 provider 配置时还没有登录信息，只能用 options。
  const base = options.baseUrl
  const logger = (message) => {
    try {
      console.log(`[basalt] ${message}`)
    } catch {
      /* 宿主可能已经关闭 */
    }
  }
  const cache = createCache({ directory: configDirectory(input), logger })

  // 同一轮的探测：in-flight 共享 + 1 秒合并窗。没有任何定时器。
  let inflight = null
  let lastProbe = null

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

  /** 登录信息里的引擎地址（authorize 把它放进 metadata），没有就用 options，再没有用默认地址。 */
  function engineBase(auth) {
    const metadata = auth && typeof auth.metadata === "object" && auth.metadata ? auth.metadata : null
    return normalizeBase(metadata?.baseUrl) || options.baseUrl || DEFAULTS.baseUrl
  }

  /** 真 key 的两个来源：options.apiKey 优先；没配就用登录时填的那个（免密钥时为 ""）。 */
  function engineKey(auth) {
    const fromOptions = typeof options.apiKey === "string" ? options.apiKey.trim() : ""
    if (fromOptions) return fromOptions
    return typeof auth?.key === "string" ? auth.key.trim() : ""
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
   * 引擎自报、但 magpie 模型形状里没有字段的能力：一条汇总进 app.log（`magpie log -n`），
   * 同时写进 README 的能力表。没有 client（单测、scripts/live.mjs）就退回 console。
   *
   * 格式（Basalt 0.7.2 实测）：
   *   引擎 0.7.2：quant=NVFP4 kv=nvfp4 vocab=248320 spec=8 mtp=8 kv上限=262144 槽位=1 专家=5682/10240
   * vocab = 词表大小（报得出来就说明引擎收 logit_bias 参数），spec/mtp = 投机解码窗口。
   */
  const logEngine = (engine) => {
    if (!engine) return
    const say = (value) => (value === null || value === undefined || value === "" ? "?" : String(value))
    const parts = [
      `quant=${say(engine.quant)}`,
      `kv=${say(engine.kv)}`,
      `vocab=${say(engine.logitBias)}`,
      `spec=${say(engine.spec)}`,
      `mtp=${say(engine.mtpMax)}`,
      `kv上限=${say(engine.elasticKvCeiling ?? engine.maxContext)}`,
      `槽位=${say(engine.batchSlots)}`,
      `专家=${say(engine.expertSlots)}/${say(engine.expertTotal)}`,
    ]
    if (typeof engine.vramFreeMib === "number") parts.push(`vram空闲=${engine.vramFreeMib}MiB`)
    const message = `引擎 ${say(engine.version)}：${parts.join(" ")}`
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

  /**
   * 拿发现结果：真探一次 → 失败回落到上一次成功的磁盘缓存 → 没有缓存返回空表。
   * 不做 TTL、不做自动刷新：缓存只在「探测失败」时出场。
   */
  async function loadDiscovery(apiKey, engineUrl, { refresh = false, signal } = {}) {
    if (!engineUrl) {
      logNote("引擎地址为空（登录时没填、options.baseUrl 也没配），先返回空模型表")
      return { discovery: null, error: "baseUrl 为空" }
    }
    if (inflight && inflight.base === engineUrl) return await inflight.promise
    if (!refresh && lastProbe && lastProbe.base === engineUrl && Date.now() - lastProbe.at < COALESCE_MS) {
      return { discovery: lastProbe.result, coalesced: true }
    }

    const started = Date.now()
    const promise = (async () => {
      // 上一次成功的结果先读出来：清单口全挂时（reason:"no-list"）由探测层拿它的模型清单 +
      // 这次新探到的事实拼出结果，模型不会因为引擎少挂一个口就消失。
      const last = cache.last(engineUrl)
      const result = await discover(engineUrl, {
        apiKey,
        timeoutMs: PROBE_TIMEOUT_MS,
        logger,
        signal,
        cachedModels: last?.models ?? [],
        // 引擎没报的上下文/输出上限用这两个默认值，provenance 会标成 default。
        defaults: { contextTokens: options.contextTokens, outputTokens: options.outputTokens },
      })
      if (result.ok) {
        cache.save(engineUrl, result)
        lastProbe = { base: engineUrl, at: started, result }
        for (const note of result.errors) logNote(note)
        return { discovery: result, cached: false }
      }
      const reason = result.errors.join("；") || "引擎不可达"
      if (last) {
        logNote(`真探失败（${reason}），改用上一次成功的结果（${engineUrl}）`)
        return { discovery: last, cached: true, stale: true, error: reason }
      }
      logNote(`真探失败（${reason}），也没有上次成功的结果，先返回空模型表`)
      return { discovery: null, error: reason }
    })()
    inflight = { base: engineUrl, promise }
    try {
      return await promise
    } finally {
      if (inflight?.promise === promise) inflight = null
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
          label: "本地引擎",
          // magpie 独有：authorize 自己给凭据，GUI/CLI 不再单独要 key。
          // 纯 text prompt 不会被标成 keyAsked，所以「免密钥」这件事只能靠 keyless 表达。
          keyless: true,
          prompts: [
            {
              type: "text",
              key: "baseUrl",
              message: "引擎地址",
              placeholder: "http://192.168.6.21:8081",
            },
            {
              type: "text",
              key: "apiKey",
              message: "API Key（留空表示免密钥）",
              placeholder: "可留空",
            },
          ],
          async authorize(inputs, { signal } = {}) {
            const target = normalizeBase(inputs?.baseUrl) || base || DEFAULTS.baseUrl
            const key = typeof inputs?.apiKey === "string" ? inputs.apiKey.trim() : ""
            // 真探一次：不让用户签一台死引擎。
            const probe = await probeEngine(target, { apiKey: key, timeoutMs: PROBE_TIMEOUT_MS, signal })
            if (!probe.ok) return { type: "failed", error: `${target} 探不通：${probe.error}` }
            // prompts 的明文答案不会自动进 metadata，这里显式把地址写进去：
            // loader / models / usage 都从 metadata.baseUrl 读它。
            return { type: "success", key, metadata: { baseUrl: target } }
          },
        },
      ],
      async loader(getAuth) {
        let auth = null
        try {
          auth = await getAuth()
        } catch {
          /* 没登录也照样能用 options.baseUrl / options.apiKey */
        }
        const target = engineBase(auth)
        const key = engineKey(auth)
        return {
          baseURL: apiBase(target),
          apiKey: key || undefined,
          async fetch(url, init) {
            // magpie 会把登录里的 key 回填进请求头；没有真 key 就剥掉，
            // 免密钥引擎不该收到 Authorization / x-api-key。
            const request = key ? init : withoutAuth(init)
            try {
              const response = await fetch(url, request)
              if (response.status === 401 || response.status === 403) {
                logger(
                  `引擎要求 API key（HTTP ${response.status}）：把 key 填进登录框，或写 options.apiKey（magpie plugin options ${PROVIDER_ID} '{"apiKey":"sk-…"}'）`,
                )
              }
              return response
            } catch (error) {
              // 请求已经失败，补一次 /health 把「不可达 / 需要 key」说清楚。
              const health = await probeHealth(target, { apiKey: key })
              const detail = health.up
                ? `引擎在线但这次请求失败：${error?.message || error}`
                : health.needsKey
                  ? `本地引擎 ${target} 要求 API key（HTTP 401/403）：把 key 填进登录框或 options.apiKey`
                  : `连不上本地引擎 ${target || "(未配置 baseUrl)"}：${health.error}`
              logger(detail)
              return errorResponse(url, health.up ? 502 : 503, detail)
            }
          },
        }
      },
      /**
       * 用量卡的两个窗口（显存 / 专家驻留），数字全部现读引擎。
       * 引擎不可达就让卡片显示一句话，绝不抛给宿主。
       */
      async usage(getAuth, _provider, usageOptions) {
        try {
          let auth = null
          try {
            auth = await getAuth()
          } catch {
            /* 宿主没登录时本来就不调这个钩子 */
          }
          const target = engineBase(auth)
          const result = await readUsage(target, { apiKey: engineKey(auth), signal: usageOptions?.signal })
          if (result.error) logNote(`用量读不出来：${result.error}（${target}）`)
          return result
        } catch (error) {
          logger(`读用量失败：${error?.message || error}`)
          return { error: "引擎不可达" }
        }
      },
    },

    provider: {
      id: PROVIDER_ID,
      async models(provider, extra = {}) {
        // 宿主把这次列模型所属账号的登录信息交给 models 钩子，metadata.baseUrl 就在这里。
        const auth = extra?.auth ?? null
        const target = engineBase(auth)
        const apiKey = engineKey(auth)
        const { discovery, cached, stale, coalesced } = await loadDiscovery(apiKey, target, {
          // 用户在 magpie 里点刷新时宿主会传 refresh:true：跳过 1 秒合并窗，立刻真探一次。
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

        const models = buildSeatModels(picked, options, target, plan.protocols)
        const signature = `${target}|${picked.models.map((model) => model.id).join(",")}`
        if (!cached && !coalesced) {
          logNote(`已发现 ${picked.models.length} 个模型：${summarize(picked, options)}`)
          // 方言：引擎报了哪几种，本次注册哪一种（数据来自 /v1/status dialects）。
          if (Array.isArray(picked.dialects) && picked.dialects.length) {
            logNote(`引擎方言：${picked.dialects.join(" ")} → 本次注册 ${plan.protocols.join("/")}`)
          }
          if (discovery.structuredOutput) {
            const formats = discovery.structuredOutput.formats.join(" / ")
            logNote(`结构化输出：${formats}${discovery.structuredOutput.constrainedDecoding ? "（引擎侧约束解码）" : ""}`)
          }
          // Prometheus 文本指标（白名单）：只进日志，magpie 的模型形状里没有对应字段。
          if (discovery.metrics && Object.keys(discovery.metrics).length) {
            const text = Object.entries(discovery.metrics)
              .map(([name, value]) => `${name}=${value}`)
              .join(" ")
            logNote(`Prometheus 指标：${text}`)
          }
          lastLogged = signature
        } else if (signature !== lastLogged && !stale) {
          logNote(`使用缓存：${summarize(picked, options)}`)
          lastLogged = signature
        }
        // 每个数字都写清「哪来的」：引擎没报的一律标 default，绝不冒充真实值。
        for (const model of picked.models) logNote(provenanceLine(model))
        // 推理档位：先读引擎的枚举，options.reasoningLevels 只在引擎没给枚举时兜底。
        for (const model of picked.models) {
          if (model.reasoning !== true) {
            logNote(
              model._provenance?.reasoning
                ? `引擎声明不支持 reasoning_effort（${model.id}）：不给推理档位`
                : `引擎未声明 reasoning_effort（${model.id}）：不给推理档位，reasoning=false`,
            )
            continue
          }
          const { levels, from } = reasoningLevelsOf(model, options)
          if (from === "props") {
            const rejected = (Array.isArray(model.reasoningRejected) ? model.reasoningRejected : []).filter(
              (level) => !levels.some((kept) => kept.toLowerCase() === String(level).toLowerCase()),
            )
            logNote(
              `推理档位：/props 的 reasoning_effort_levels = ${levels.join("/") || "（空）"}` +
                (rejected.length ? `（已剔掉 rejected：${rejected.join("/")}）` : ""),
            )
          } else {
            logNote(`推理档位：引擎只声明 supports_reasoning_effort、没给枚举，按 options.reasoningLevels = ${levels.join("/")}`)
          }
        }
        const guessed = picked.models.filter((model) => model._provenance?.context === "default")
        if (guessed.length) {
          logNote(`引擎没报上下文，按 options.contextTokens=${options.contextTokens} 占位（provenance 标 default）`)
        }
        for (const model of picked.models) {
          if (!model.loaded) logNote(`模型 ${model.id} 在引擎里未加载（loaded=false），仍然列出`)
        }
        return models
      },
    },
  }
}
