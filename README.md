# magpie-basalt

给 **任意本地推理引擎** 用的 Magpie 插件：填一个 `baseUrl`，它自己问引擎「你有什么模型、什么能力」，
然后把 Chat / Messages / Responses 三个协议座位注册成供应商 `basalt`。

- 跨机也能用：引擎跑在另一台机器上（例如 `http://192.168.6.21:8081`），插件在 magpie 容器里只发 HTTP。
- 元数据全部来自引擎真实响应（`/props` → `/v1/status` → `/health` → `/v1/models`），不写死模型名、不写死模态。
- 免密钥引擎可以不带 key；将来要 key 时填 `apiKey` 即可。
- 本地跑 = 零成本：所有模型 `cost` 全 0、`free: true`。
- 不拥有任何进程：没有 `strata launch`、没有 CLI 探测、没有端口扫描。

> Fork 自 [ColoristSansi/magpie-strata-local](https://github.com/ColoristSansi/magpie-strata-local)（MIT）。
> 原版是给「本机 Strata CLI」写的（自己起服务、只探 127.0.0.1、模型名与模态写死）；
> 这一版把「起服务」整段删掉，换成通用的 HTTP 自动发现。见 [LICENSE](LICENSE)。

## 安装

```sh
magpie plugin add github:yegetables/magpie-basalt     # 或本地目录：magpie plugin add ./
magpie plugin options magpie-basalt '{"baseUrl":"http://192.168.6.21:8081"}'
magpie plugin login basalt                            # 免密钥引擎也要登录一次
```

`plugin login` 之后供应商才会出现在 `magpie providers` 里（magpie 的行为）。
magpie 要求登录必须给一个 key，所以 CLI 下随便敲个占位（例如 `local-no-key`）就行——
插件只认 `options.apiKey`，没有配 key 时会把 magpie 回填进请求头的 `Authorization` / `x-api-key` 全部剥掉，
引擎收到的就是干净的请求。需要密钥的引擎把 key 写进 `options.apiKey`。

GUI 里也可以：设置 › Plugins › 本地模型 › 填 baseUrl（写进 plugins.json 的 options）。

## options

```jsonc
{
  "baseUrl": "http://127.0.0.1:8080", // 必填；带不带 /v1 都行（内部归一化，不会拼成 /v1/v1）
  "apiKey": "",                       // 空 = 不发 Authorization（magpie 回填的占位头也会被剥掉）
  "outputTokens": 16384,              // 引擎 n_predict = -1（不限）时用它
  "contextTokens": 262144,            // 引擎一个口都不报上下文时的保守值
  "seats": { "chat": true, "messages": true, "responses": true },
  "reasoningLevels": ["none", "low", "medium", "high", "max"],
  "refreshSeconds": 60,               // 模型清单缓存时长；0 = 每次列模型都问引擎
  "modelFilter": ""                   // 逗号分隔的子串白名单，空 = 全部
}
```

改完 options 会重载插件宿主，不用重启 magpie 容器。

## 模型座位

每个被发现到的模型 × 每个开启的座位 = 一个条目：

| key | 协议 | 引擎路径 |
|---|---|---|
| `<modelId>` | `@ai-sdk/openai-compatible` | `/v1/chat/completions` |
| `<modelId>__responses` | `@ai-sdk/openai` | `/v1/responses` |
| `<modelId>__messages` | `@ai-sdk/anthropic` | `/v1/messages` |

显示名是 `${modelId} · Chat（本地）` 这样，`modelId` 永远是引擎报的真值。
座位开不开由 `/v1/status` 的 `dialects` 决定（引擎不说就三个全开），再与 `options.seats` 求交。

## 元数据怎么来的

| 字段 | 取值顺序 |
|---|---|
| `limit.context` | `/props` `default_generation_settings.n_ctx` → `/v1/status` `context.native` → `/health` `max_context` → `/v1/models` `meta.n_ctx` → `options.contextTokens` |
| `limit.output` | `/props` `params.n_predict`（`-1` = 不限，用 `options.outputTokens`） |
| `image` | `/props` `modalities.vision` → `/health` `images` → `/v1/models` `architecture.input_modalities` |
| `video` | 只有 `/props` `modalities.video === true` 才加，其它口没有这项 |
| `tool_call` | `/props` `chat_template_caps.supports_tool_calls`（拿不到按 true） |
| `reasoning` + `variants` | `/props` `chat_template_caps.supports_reasoning_effort`（拿不到按 false，`variants` 随之为空） |
| `cost` / `free` | 固定全 0 / `true` |

`/props`、`/v1/status`、`/health` 描述的都是「当前加载的那个模型」：只有当它的模型名对得上模型 id（或引擎只报一个模型）时才采用，
不会把 A 模型的能力安到 B 模型头上。

## 引擎不可达时

不崩、不抛到 UI，按顺序降级并把原因写进日志（`magpie plugin list` / 容器日志里的 `[basalt]`）：

1. `refreshSeconds` 内的缓存；
2. 上一次成功落盘的清单（`.magpie-basalt-last-good.json`，在 magpie 配置目录）；
3. 都没有 → 返回空模型表，日志写明原因（`baseUrl` 为空、连不上、401/403 需要 key、引擎没列模型）。

请求路径上，`fetch` 失败会补一次 `/health`，把「连不上」和「在线但这次失败」区分成 503 / 502 并给出可读的 JSON 错误。

## 自测

```sh
node --test test/          # 离线单测：fixtures 是真实 Basalt 响应
node scripts/live.mjs http://192.168.6.21:8081    # 直接对真引擎跑一遍钩子
scripts/verify-sandbox.sh  # 在隔离沙箱里装一遍 + 过验收（不碰生产 magpie）
```

## 许可

MIT，见 [LICENSE](LICENSE)。原作者 ColoristSansi。
