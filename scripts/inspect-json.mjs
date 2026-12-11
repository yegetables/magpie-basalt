// 读 `magpie plugin --json` 的输出，只打关心的字段。
//   magpie plugin --json | node scripts/inspect-json.mjs -
//   node scripts/inspect-json.mjs /tmp/plugin.json --model-ids

import { readFileSync } from "node:fs"

const file = process.argv[2] || "-"
const wantIds = process.argv.includes("--model-ids")
const text = file === "-" ? readFileSync(0, "utf8") : readFileSync(file, "utf8")
const json = JSON.parse(text)
const providers = json.providers || []

if (wantIds) {
  for (const provider of providers) for (const model of provider.models || []) console.log(model.id)
  process.exit(0)
}

if (!providers.length) console.log("providers: (none)")
for (const provider of providers) {
  console.log(
    `provider ${provider.id} · name=${provider.name} · npm=${provider.npm} · api=${provider.api} · signedIn=${provider.signedIn} · methods=${(provider.methods || []).length} · maxConcurrency=${provider.maxConcurrency}`,
  )
  for (const model of provider.models || []) {
    console.log(
      [
        `  ${model.id}`,
        `name=${model.name}`,
        `npm=${model.npm}`,
        `url=${model.url}`,
        `apiId=${model.apiId}`,
        `context=${model.context}`,
        `output=${model.output}`,
        `inputs=${(model.inputs || []).join("+")}`,
        `outputs=${(model.outputs || []).join("+")}`,
        `reasoning=${model.reasoning}`,
        `image=${model.image}`,
        `variants=${JSON.stringify(model.variants)}`,
        `cost=${JSON.stringify(model.cost)}`,
        `free=${model.free}`,
      ].join(" "),
    )
  }
}

const loadError = (json.loaded || []).map((item) => item.error).filter(Boolean)
if (loadError.length) console.log("load error:", loadError.join(" | "))
