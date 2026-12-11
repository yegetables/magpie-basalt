// 直接对着真引擎跑一遍插件钩子，打印 magpie 会拿到的模型表。
//
//   node scripts/live.mjs http://192.168.6.21:8081
//   node scripts/live.mjs http://192.168.6.21:8081/v1 --filter qwen
//   node scripts/live.mjs http://192.168.6.21:8081 --protocol responses
//   node scripts/live.mjs http://192.168.6.21:8081 --protocol chat --also messages,responses
//
// 不经过 magpie，用来确认探测与字段拼装（含 tag 与用量卡两个窗口）。

import { createBasaltPlugin } from "../lib/plugin.mjs"

const argv = process.argv.slice(2)
const flags = {}
const positional = []
for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i]
  if (!arg.startsWith("--")) {
    positional.push(arg)
    continue
  }
  const next = argv[i + 1]
  if (next && !next.startsWith("--")) {
    flags[arg.slice(2)] = next
    i += 1
  } else {
    flags[arg.slice(2)] = true
  }
}

const baseUrl = positional[0] || process.env.BASALT_BASE || "http://127.0.0.1:8081"
const options = { baseUrl }
const list = (text) => String(text).split(",").map((item) => item.trim()).filter(Boolean)
if (typeof flags.filter === "string") options.modelFilter = flags.filter
if (typeof flags.protocol === "string") options.protocol = flags.protocol
if (typeof flags.also === "string") options.alsoExpose = list(flags.also)
if (typeof flags.exclude === "string") options.exclude = list(flags.exclude)
if (flags["no-tag"] === true) options.tag = false

const hooks = await createBasaltPlugin(
  { directory: process.env.BASALT_CACHE_DIR || "", magpie: { option: () => undefined } },
  options,
)

const cfg = {}
await hooks.config(cfg)
console.log(
  `options: protocol=${options.protocol ?? "(默认 chat)"} alsoExpose=${JSON.stringify(options.alsoExpose ?? [])} tag=${options.tag ?? true}`,
)
console.log("config.provider.basalt =", JSON.stringify(cfg.provider.basalt, null, 2))

const method = hooks.auth.methods[0]
console.log(
  `\n登录方法：type=${method.type} keyless=${method.keyless === true} prompts=${method.prompts.map((p) => `${p.type}:${p.key}`).join(",")}`,
)
const authorized = await method.authorize({ baseUrl, apiKey: options.apiKey ?? "" })
console.log("authorize =", JSON.stringify(authorized))

const models = await hooks.provider.models({ id: "basalt" }, {})
console.log(`\nmodels (${Object.keys(models).length}):`)
for (const [key, model] of Object.entries(models)) {
  console.log(
    [
      `  ${key}`,
      `name=${model.name}`,
      `tag=${model.tag ?? "(无)"}`,
      `apiId=${model.api.id}`,
      `npm=${model.api.npm}`,
      `url=${model.api.url}`,
      `context=${model.limit.context}`,
      `output=${model.limit.output}`,
      `inputs=${model.modalities.input.join("+")}`,
      `reasoning=${model.reasoning}`,
      `tool_call=${model.tool_call}`,
      `cost=${model.cost.input}/${model.cost.output}`,
      `free=${model.free}`,
      `variants=${Object.keys(model.variants).join(",") || "-"}`,
    ].join(" "),
  )
}

const auth = await hooks.auth.loader(async () => authorized)
console.log("\nauth.loader =", JSON.stringify({ baseURL: auth.baseURL, apiKey: auth.apiKey ?? null }))

const usage = await hooks.auth.usage(async () => authorized)
console.log("\nusage =", JSON.stringify(usage, null, 2))

if (process.env.BASALT_JSON === "1") {
  console.log(JSON.stringify(models, null, 2))
}
