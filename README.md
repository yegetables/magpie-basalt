# magpie-basalt

给 **任意本地推理引擎** 用的 Magpie 插件：填一个 `baseUrl`，它自己问引擎「你有什么模型、什么能力」，
然后把每个模型注册成供应商 `basalt` 下的**一个条目**（默认用 chat 协议，见[为什么默认只有一个条目](#为什么默认只有一个条目)）。

- 跨机也能用：引擎跑在另一台机器上（例如 `http://192.168.6.21:8081`），插件在 magpie 容器里只发 HTTP。
- 元数据全部来自引擎真实响应，只认 llama.cpp 方言的四个口（见[引擎来源](#引擎来源只有四个口)）：
  `GET /v1/models`、`GET /props` + `/health`、`GET /metrics`、`GET /v1/status`。上下文取它们报的**最小值**。
- 免密钥引擎可以不带 key；将来要 key 时填 `apiKey` 即可。
- 本地跑 = 零成本：所有模型 `cost` 全 0、`free: true`。
- 不拥有任何进程：没有 `strata launch`、没有 CLI 探测、没有端口扫描。

> Fork 自 [ColoristSansi/magpie-strata-local](https://github.com/ColoristSansi/magpie-strata-local)（MIT）。
> 原版是给「本机 Strata CLI」写的（自己起服务、只探 127.0.0.1、模型名与模态写死）；
> 这一版把「起服务」整段删掉，换成通用的 HTTP 自动发现。见 [LICENSE](LICENSE)。

## 安装

```sh
magpie plugin add github:yegetables/magpie-basalt     # 或本地目录：magpie plugin add ./
magpie plugin login basalt                            # 会依次问「引擎地址」和「API Key（可留空）」
```

登录时会**先真探一次**你填的地址（`GET /v1/models`，不通再试 `/health`）：探不通就登录失败并说明原因，
不会让你签一台死引擎。这不是必须的——不登录也能列出模型（地址取 `options.baseUrl`）；要发请求时仍需在
magpie 里登录一次，因为 magpie 的路由只走已登录的账号。

### 登录时怎么填地址

`auth.methods` 用 magpie 的 `prompts` + `keyless`：

```js
{ type: "api", label: "本地引擎", keyless: true,
  prompts: [
    { type: "text", key: "baseUrl", message: "引擎地址", placeholder: "http://192.168.6.21:8081" },
    { type: "text", key: "apiKey",  message: "API Key（留空表示免密钥）", placeholder: "可留空" },
  ],
  async authorize(inputs) { /* 先探一次；通过则 { type:"success", key, metadata:{ baseUrl } } */ } }
```

几个关键点（都是 magpie 文档写明的行为）：

- `prompts` 在 `authorize` **之前**依次提问，答案是 `metadata` 的键；但**明文答案不会自动进 metadata**，
  所以插件在 `authorize` 里显式返回 `metadata: { baseUrl }`。
- `keyless: true` 只对**带 `authorize` 的 API 方法**有效，它让 GUI/CLI **跳过单独的 key 输入框**。
  纯 text 的 prompt 不会被标成 `keyAsked`，所以「免密钥」这件事只能靠 `keyless` 表达，不能靠 prompt 收 key。
- API Key 填了就是账号的 key（`authorize` 的 `key`），留空就是 `""`。

引擎地址与 key 的取值顺序：

| 用处 | 顺序 |
|---|---|
| 引擎地址 | 登录时填的 `metadata.baseUrl` → `options.baseUrl` → `http://127.0.0.1:8081` |
| API Key | `options.apiKey`（写死的优先）→ 登录时填的 key → 空（**不发任何认证头**） |

`loader`、`models`、`usage` 三个钩子都按这张表取值，所以「登录时填地址」和「options 里写地址」是等效的，
前者只是省事。

GUI 里也可以：设置 › Plugins › 本地模型 › 点「登录」，按提示填地址与 key。

## options

```jsonc
{
  "baseUrl": "http://127.0.0.1:8081", // 登录时没填地址时的兜底；带不带 /v1 都行（内部归一化，不会拼成 /v1/v1）
  "apiKey": "",                       // 空 = 不发 Authorization（登录里填的 key 只在这一项为空时才用）
  "outputTokens": 16384,              // 引擎 n_predict = -1（不限）时用它
  "contextTokens": 262144,            // 引擎一个口都不报上下文时的保守值
  "protocol": "chat",                 // chat | responses | messages：这个模型用哪一种协议（决定 npm 与路径）
  "alsoExpose": [],                   // 额外同时暴露的协议，例如 ["responses"]；空 = 只暴露主协议
  "seats": { "chat": true, "messages": false, "responses": false }, // 已弃用，映射到 protocol / alsoExpose
  "reasoningLevels": ["none", "low", "medium", "high", "max"], // 只在引擎没给 reasoning_effort_levels 时用它
  "tag": true,                        // 模型条目上的 tag（<quant> · <ctxK>）：false = 完全不输出
  "modelFilter": "",                  // 逗号分隔的子串白名单，空 = 全部
  "exclude": [],                      // 按 id 子串排除的黑名单，空 = 不排除
  "maxConcurrency": 0,                // 0 = 自动（用引擎报的槽位）；正数 = 钉死
  "nameStyle": "engine"               // engine = 显示名就是引擎 alias；seat = <alias> · Chat（本地 NVFP4）
}
```

**没有 `refreshSeconds` 之类的刷新选项**：插件不自动刷新。`provider.models` 每次被调用就真探一次引擎，
用户点「获取模型」就是一次真探；同一轮列模型里的重复调用会合并成一次探测（见[什么时候问引擎](#什么时候问引擎)）。
`tag` 只影响显示，见[模型的 tag](#模型的-tagtag-从哪来)。

改完 options 会重载插件宿主，不用重启 magpie 容器。

`seats`（旧写法，已弃用）只写要改的那几项就行（没写的按默认值补齐），插件会把它映射成
`protocol` + `alsoExpose`：**开着的协议里第一个**当主协议（按 `chat → responses → messages` 排），
其余进 `alsoExpose`。同时写了 `protocol` 时以 `protocol` 为准。

```json
{ "seats": { "chat": true, "messages": true, "responses": false } }  // ≡ { "protocol": "chat", "alsoExpose": ["messages"] }
```

新配置请直接用 `protocol` / `alsoExpose`，`seats` 只为老配置保留。

## 引擎来源：只有四个口

llama.cpp 方言就够覆盖 llm 侧的全部信息，所以插件只认四个来源（`lib/engine/sources/` 下一个文件一个来源）：

| 来源 id | 口 | 给什么 |
|---|---|---|
| `openai` | `GET /v1/models` | 模型清单：`meta.n_ctx`、`architecture.input_modalities`、加载状态 |
| `llamacpp` | `GET /props`、`GET /health` | 单槽上下文、`n_predict`、视觉/视频、工具、推理声明 |
| `metrics` | `GET /metrics` | 量化 / KV / 专家驻留 / 显存；JSON（Basalt）与 Prometheus 文本都认 |
| `basalt` | `GET /v1/status` | 只有 Basalt 有：方言、并发、结构化输出、`last_timings` |

LM Studio 底层就是 llama.cpp（`/v1/models` 是它的标准口），llama.cpp 自己也提供 OpenAI 兼容接口和 WebUI，
所以它们都不需要单独的来源文件；Ollama 不在支持的四个口之内。

### 怎么加一个引擎

```js
// 1) 在 sources/ 新建 xxx.mjs，导出 { id, kind, endpoints: [{ id, path, accept, parse(body, ctx) }] }
// 2) parse 只返回 { models?, model?, facts?, info? }，字段名照 facts.mjs 的标准名
// 3) 在 index.mjs 的 SOURCES 数组里按优先级插入（顺序 = 优先级）
// 不需要改 models.mjs / plugin.mjs / options.mjs。
```

`SOURCES` 是 `index.mjs` 里的显式常量，**数组顺序就是字段优先级**（上下文例外，见下节）。
还没用上的引擎**不写空壳文件**：真要用时再按上面三步加，删掉空壳的代价比留着更小。

## 协议：用哪一种（protocol / alsoExpose / 两个开关）

一个条目只能声明一种 `npm`（= 一种上游协议），`protocol` 就是选那一种：

| `protocol` | `npm` | 引擎路径 |
|---|---|---|
| `"chat"`（默认） | `@ai-sdk/openai-compatible` | `/v1/chat/completions` |
| `"responses"` | `@ai-sdk/openai` | `/v1/responses` |
| `"messages"` | `@ai-sdk/anthropic` | `/v1/messages` |

非法值（拼错、非字符串）一律回落 `chat`；大小写与前后空格会被归一。
选中的协议还要与引擎 `/v1/status` 的 `dialects` 求交：**引擎不支持时按 `chat → responses → messages`
找第一个支持的**，并写一条日志（`[basalt] 引擎不支持 Responses…，改用 Chat`）。
`alsoExpose` 里的协议同样求交，引擎不支持的直接跳过并记一条日志。

### 三个切换入口

同一件事有三个入口，从「点一下」到「写配置」：

1. **设置 › 供应商 › 本地模型 › 开关**（点一下，宿主重载，立即生效）
   - 「用 Responses 协议」→ 主协议换成 `responses`
   - 「用 Messages 协议」→ 主协议换成 `messages`
   - 优先级：**`useResponses` > `useMessages` > `protocol` 选项 > 默认 `chat`**（两个都开以 Responses 为准）
2. **设置 › 插件 › 本地模型 › Options（JSON）**，改 `protocol`（可再写 `alsoExpose`）
3. **终端**：
   - `magpie plugin options magpie-basalt '{"protocol":"responses"}'`（package options）
   - `magpie plugin options magpie-basalt '{"use-responses":true}'`（开关；`magpie plugin options`
     按「插件声明过的 key」分辨：声明过的是开关，其余写进 plugins.json 的 options）

开关的 key 是 **`use-responses` / `use-messages`**（小写连字符），不是驼峰：magpie 的
`host.js` 只收 `[a-z0-9_-]{1,40}`，写成 `useResponses` 会被静默丢掉，界面上根本不出现。

前两个开关是插件唯一能在界面上提供的机制：magpie 的 `auth.options` 只支持布尔开关
（`internal/plugin/providers.go` 的 `Option`：`key / label / description / default / confirm / labels…`，
**没有 text / number 类型**），所以 `protocol` 这种多值选择只能放 JSON options。
开关的值由宿主保存，每次列模型时插件重新读一遍，改完不用重启 magpie。

## 免费与脱敏怎么开

这两项是 **magpie 的用户设置，插件无权也不该设**。源码依据：`internal/plugin/providers.go` 的
`PluginProvider` 只有 `Models / Accounts / SignedIn / AuthType / AccountID / MaxConcurrency / MaxAccounts /
Single / Importable / ImportFrom / CLI / Passthrough / FellBack / ListError / Quiet`，**没有 `CountFree`、
`Unredacted`、`BaseAPI`、`Proxy`、`LimitRestOff`**；这几个是 `provider.Provider`（用户设置）的字段，
由 `internal/gui/providers.go` 的供应商编辑器写进去（`pr.Unredacted = in.Unredacted`、`pr.CountFree = in.CountFree`）。
`internal/provider/unredacted.go` 的注释原话：*the user set Unredacted … a plugin's provider never had the switch*。

所以在 magpie 界面里勾：

```
设置 › 供应商 › 本地模型（basalt）
  ☑ 免费（CountFree）          ← 让它在「Free 优先 / 最便宜」排序里被当作零成本
  ☑ 发送请求不脱敏（Unredacted）← 模型 id 原样显示，不再变成 btwh3-68v-g4d__zgoyyxxx 这种哈希
```

插件这边能表达的「免费」只有**模型级 `free: true`**（`internal/plugin/providers.go` 的 `Free bool`
注释：*the plan serves it at no cost to its allowance*），本插件给每个模型都设了它，
`cost` 也全是 0；界面上那个 `CountFree` 开关仍然要用户自己勾——插件写不进去。

## 模型条目与 key

**默认一个模型只注册一个条目**（主协议 = `chat`）：

| key | 协议（`npm`） | 引擎路径 |
|---|---|---|
| `<modelId>__chat` | `@ai-sdk/openai-compatible` | `/v1/chat/completions` |

`id`（magpie 里看到的模型 key）就是带后缀的那个；发给引擎的 `model` 字段永远是**不带后缀**的 `<modelId>`。

后缀不是装饰：magpie 会拿**模型 key** 去匹配它自己的云端模型目录（models.dev）里的同名条目。
不带后缀的 key（例如 `qwen4-35b-a3b`）会正好命中目录里同名的云端模型，于是本地免费模型被按云端价格计价
（实测只有 chat 座位被污染成 `0.00000006 / 0.00000036`，另两个座位因为带后缀躲过了）。
带后缀之后，`magpie model price basalt/<modelId>__chat` 回报的就是 `$0/$0`，不再需要手工 `magpie model price` 压价。

显示名默认就是引擎报的 alias，原样复用、零修饰：`name = qwen4-35b-a3b`。
要改显示名，改引擎那边的 alias（见下一节），插件自动跟随。

需要多开协议时（很少见，理由见下节），用 `alsoExpose` 额外暴露，每个协议各一个条目，一律带后缀：

| key | 协议（`npm`） | 引擎路径 |
|---|---|---|
| `<modelId>__chat` | `@ai-sdk/openai-compatible` | `/v1/chat/completions` |
| `<modelId>__messages` | `@ai-sdk/anthropic` | `/v1/messages` |
| `<modelId>__responses` | `@ai-sdk/openai` | `/v1/responses` |

出哪几个条目由 `protocol`（主协议）+ `alsoExpose`（额外）决定，再与 `/v1/status` 的 `dialects` 求交
（引擎不说就按三个都支持）；旧写法 `seats` 仍然映射到这两个键。

## 为什么默认只有一个条目

1. **每个模型条目只能声明一种 `npm`**（一种上游协议）。`npm` 决定 magpie 把请求发到
   `/chat/completions`、`/responses` 还是 `/messages`，所以「同一个模型 + 三种协议」只能靠三个条目表达。
2. **但一个条目就够了**：magpie 的 gateway 会把 agent 发来的任意 API 翻译成该模型声明的那一种——
   官方原话是 *"An agent can send in any API. The gateway translates the request into the API the model speaks …
   hands it to the plugin's fetch"*。agent 用 Responses 或 Messages 调 `basalt/<modelId>__chat`，
   gateway 会翻译成 chat/completions 再交给插件，引擎照样能答。
3. **其他供应商都是一个模型一个条目**（deepseek、openrouter、openai 等都是如此），
   没有任何一家把同一模型登记三次。多协议条目是原插件的特殊做法，**只有在需要直连原生端点时才开**。

什么时候该开额外协议：

| 场景 | 配置 |
|---|---|
| 日常（推荐） | `protocol: "chat"`，`alsoExpose: []` |
| Claude Code 且在意 `thinking` 块原样透传 | `protocol: "messages"`（走原生 `/v1/messages`） |
| 用 OpenAI Responses 原生特性（如 `previous_response_id`） | `protocol: "responses"` |
| 同一个模型既想直连 chat 又想直连 responses | `protocol: "chat"`, `alsoExpose: ["responses"]` |

额外协议是同一个模型的重复注册：模型列表里会多出条目、按名字选模型时要多分辨一次，
所以只在确实需要那个原生协议时打开。

## 显示名从哪来

Basalt 的配置里只有一个名字字段 `alias`（官方文档：`alias | model entry | string | name in the file | The model name the API reports.`），
引擎侧没有独立的「显示名」——**显示名就是 `alias`**。链条是：

```
Basalt 的 alias（basalt_*.json 里的 models[0].alias，由 Studio 预设写入）
  → /v1/models 的 id
  → /props 的 model_alias
  → /health 的 model
  → 插件原样用作 name，不做任何改写
```

所以：**要改显示名，就改引擎那边的 alias（Studio 预设 / 配置文件），插件会自动跟随**。
插件里没有 `displayName` 之类的填写项，也不会自己拼量化、座位、括号。

`options.nameStyle` 只影响显示，不影响请求：

| 值 | `name` 长什么样 | 说明 |
|---|---|---|
| `"engine"`（默认） | `qwen4-35b-a3b` | 引擎 alias 原样，零修饰；多开座位时它们同名 |
| `"seat"` | `qwen4-35b-a3b · Chat（本地 NVFP4）` | 旧行为，给「多开座位时同名看着难受」的人用；括号里的量化来自 `/metrics`，拿不到就只写「本地」 |

非法值（拼错、非字符串）一律回落 `"engine"`。发给引擎的 `model` 字段永远是 `<modelId>`，两种风格都一样。

## 模型的 tag（`tag`）从哪来

`tag` 是 magpie 模型条目上的一个短标签字段（`models` 钩子或 provider 的 config 里，和 `free` / `rate` 一样）。
宿主对它很挑：**只收字符串**，把连续空白折成一个空格、去掉控制与格式字符（双向覆盖、零宽空格）、去掉首尾空白，
再**按码点保留前 16 个字符**（`TAG_CHARS`）；别的类型一律没有 tag。

本插件给每个模型条目填的都是**引擎真实值**拼出来的两段：

```js
tag = `${quant} · ${ctxK}`      // 例：NVFP4 · 256K
```

| 段 | 来源 | 拿不到时 |
|---|---|---|
| `quant` | `/metrics` 的 `engine.quant`（已有探测） | 整段省略，只留上下文 |
| `ctxK` | `limit.context`（`n_ctx`）除以 1024 再四舍五入：`262144 → 256K`、`524288 → 512K`、`200000 → 195K` | 两个都拿不到就不输出 `tag` |

- **名字（`name`）不动**：仍然是引擎 alias（`qwen4-35b-a3b`）。量化、上下文只进 `tag`，不污染名字。
- 总长超过 16 字符时插件自己按码点截断，不把截断的活留给宿主（例如
  `NVFP4-ABLITERATED-EXTRA · 256K` → `NVFP4-ABLITERATE`）。
- `options.tag: false` 时**完全不输出这个字段**（`"tag" in model === false`），不是输出空串。

> 注：`n_ctx = 262144` 换算成 K 是 **256K**（262144 / 1024 = 256），不是 262K——按工单给的换算规则
> （`Math.round(n / 1024) + "K"`）算出来的就是这个值；`524288 → 512K` 同样符合该规则。

## 用量卡：两个窗口

`auth.usage` 现读引擎，只给两个窗口（多一个都不给）：

| 窗口 | `used` | `display` | 数字来源 |
|---|---|---|---|
| **显存** | `mem_used / mem_total × 100` | `14.9 / 15.9 GiB` | `/metrics` `hardware.gpus[0].mem_used` / `mem_total`（字节 / 2³⁰）；拿不到再退 `/v1/status` `machine.gpu.used_mib` / `total_mib`（MiB） |
| **专家驻留** | `expert_slots / expert_total × 100` | `5,682 / 10,240 · 命中 95.7%` | `/metrics` `engine.expert_slots` / `engine.expert_total`；命中率取 `/v1/status` `last_timings` 的 `cache_n /(cache_n + prompt_n)`，没有就退 `/metrics` 最后一条请求的 `hit_rate` |

- `used` 是百分比（超支可 > 100），`amount` / `limit` / `unit` 是自己的计数（GiB / 个）。
- **命中率只写在 `display` 里**，不单开窗口：命中率高是好事，做成 meter 会读成「快满了」。
- 某个窗口的数字取不到就**整个窗口不返回**（不编数字）；两个口都不可达时返回
  `{ error: "引擎不可达" }`，让卡片显示一句话，**不会把 Gaia 卡崩**。
- 没登录（没有 account）时宿主本来就不会调这个钩子，行为和以前一样。

实测（`node scripts/live.mjs http://192.168.6.21:8081`，Basalt 0.7.2 / RTX 5060 Ti 16GB）：

```json
{ "plan": "本地引擎",
  "windows": [
    { "name": "显存", "used": 93.7, "display": "14.9 / 15.9 GiB", "amount": 14.9, "limit": 15.9, "unit": "GiB" },
    { "name": "专家驻留", "used": 55.5, "display": "5,682 / 10,240 · 命中 95.7%", "amount": 5682, "limit": 10240, "unit": "个" } ] }
```

## 什么时候问引擎

**不自动刷新**，也没有 TTL：

| 事件 | 行为 |
|---|---|
| 任何人调 `provider.models`（`/v1/models` 列表、供应商编辑器打开、`magpie provider models`） | **真探一次**引擎（`/v1/models` + `/props` + `/health` + `/metrics` + `/v1/status`，同一 path 只请求一次） |
| 同一轮里的并发/连续调用（多协议多个条目、编辑器刚打开又被 CLI 问一次） | 共享同一次结果：in-flight 合并 + **1 秒合并窗** |
| 用户点「获取模型」/ 宿主传 `refresh: true` | 跳过合并窗，立刻真探一次——**这就是手动刷新** |
| options 改了（切协议、关 tag） | magpie 宿主自己重新列模型（文档：*a change reaches the plugin without a restart*），插件不用主动做什么 |
| 真探失败 | 回落到**上一次成功的磁盘缓存**（`.magpie-basalt-last-good.json`，放在 magpie 配置目录，文档允许插件放文件的地方），并记一条日志 |

时间预算是硬的：**单口 1.5 秒、整套探测 3 秒**，到点就 abort。引擎不在线时「获取模型」最多等 3 秒，
不会把 magpie 界面卡住。

插件里**没有定时器**，也不碰 `ctx` 上任何方法——文档里的 `ctx` 成员只有
`mtag` / `getAuth` / `caller` / `config` / `broke`，本插件一个都不需要（更没有未文档的 `ctx.refresh`）。

## 元数据怎么来的

| 字段 | 取值顺序 |
|---|---|
| `limit.context` | **所有来源报的容量里最小的那个**（`/props` `default_generation_settings.n_ctx`、`/v1/status` `context.native`、`/health` `max_context`、`/v1/models` `meta.n_ctx`、`/metrics` `engine.max_context`）；一个都没报才用 `options.contextTokens` |
| `limit.output` | `min(/props` `params.n_predict`, `options.outputTokens`, `limit.context`)；`n_predict = -1`（不限）时等于 `min(options.outputTokens, limit.context)` |
| 并发上限 | `/v1/status` `concurrency.serving` → `/metrics` `engine.batch_slots` → `/props` `total_slots` → `options.maxConcurrency` → `1` |
| 显示名 | `/v1/models` 的 `id`（= 引擎 alias）原样；`options.nameStyle` 只管要不要拼座位/量化 |
| `tag` | `<quant> · <ctxK>`：`/metrics` `engine.quant` + 上下文换算（`262144 → 256K`），按码点截到 16 字符；`options.tag: false` 时不输出 |
| `image` | `/props` `modalities.vision` → `/health` `images` → `/v1/models` `architecture.input_modalities` |
| `video` | 只有 `/props` `modalities.video === true` 才加，其它口没有这项 |
| `tool_call` | `/props` `chat_template_caps.supports_tool_calls`（拿不到按 true） |
| `reasoning` + `variants` | `/props` `chat_template_caps`：先看 `reasoning_effort_levels`（引擎自己列的枚举，从低到高，剔掉 `reasoning_effort_rejected` 里会 400 的）；只声明 `supports_reasoning_effort: true` 没给枚举 → 用 `options.reasoningLevels`；连声明都没有 → 不给档位、`reasoning: false` |
| `cost` / `free` | 固定全 0 / `true` |

### 上下文为什么取最小值

每个口报的都是某种「容量」，但口径不一样：

| 口 | 报的是什么 |
|---|---|
| `/v1/models` `meta.n_ctx` | 模型的训练上限，或服务端配置 |
| `/props` `default_generation_settings.n_ctx` | llama.cpp `--parallel N` 下的**单槽**上限——一次请求真能用的 |
| `/health` `max_context` | 常见是训练上限 |

**一次请求实际能用的 = 这些里最小的那个。** 取 min 不必吵「谁更权威」，而且对 magpie 更安全：
它拿这个数字做压缩/裁剪决策，取大值会让请求越过引擎的上下文上限、被引擎 400。

打平时（两个口报同一个数）按「谁最接近一次请求的实际容量」记来源：
`/props` > `/v1/status` > `/health` > `/v1/models` > `/metrics` > 缓存。

`/props`、`/v1/status`、`/health`、`/metrics` 描述的都是「当前加载的那个模型」：只有当它的模型名对得上模型 id
（或引擎只报一个模型）时才采用，不会把 A 模型的能力安到 B 模型头上。

`/metrics` 是纯补充口：404、两种形状都不是（既不是 JSON 也没有白名单 gauge）、或 JSON 里没有 `engine` 块，
都**静默跳过**，不写进降级日志，也不影响其它口。

## 三行日志：方言 / 结构化输出 / 引擎运行态

发现模型时会往日志写三行（`magpie log -n` 可见；`console.log` 里带 `[basalt]` 前缀）。
每行都能回答「这条信息来自哪个口」：

```
[basalt] 引擎方言：/v1/chat/completions /v1/messages /v1/responses → 本次注册 chat
[basalt] 结构化输出：json_object / json_schema（引擎侧约束解码）
[basalt] 引擎 0.7.2：quant=NVFP4 kv=nvfp4 vocab=248320 spec=8 mtp=8 kv上限=262144 槽位=1 专家=5682/10240 vram空闲=864MiB
```

| 行 | 数据来源 | 含义 |
|---|---|---|
| 引擎方言 | `/v1/status` `dialects`，与 `protocol` / `alsoExpose` 求交 | 引擎支持哪几种协议，这次实际注册了哪一种 |
| 结构化输出 | `/v1/status` `structured_output.formats` + `constrained_decoding` | 引擎侧支持约束解码（magpie 模型形状里没这个字段，只进日志） |
| 引擎运行态 | `/metrics` `engine.*` | `vocab` = 词表大小（报得出来就说明引擎收 `logit_bias` 参数）；`spec` / `mtp` = 投机解码窗口；`kv上限` = `elastic_kv_ceiling`；`槽位` = `batch_slots`；`专家` = `expert_slots/expert_total`；`vram空闲` = `vram_free_mib` |

同一份能力只记一次（不随每次列模型刷屏）。`/metrics` 不存在或没有 `engine` 块时，这一行不出现。

## 引擎有、magpie 模型形状里没字段的能力

magpie 的模型条目只有 `limit` / `modalities` / `reasoning` / `tool_call` / `cost` 这些槽位，
下面这些能力引擎报得出来、但模型形状里没地方放。插件不往条目里塞自定义键（那是噪声），
而是把汇总写进上面那三行日志，其余信息留在这张表里备查：

| 能力 | 来源口 | 插件怎么处理 |
|---|---|---|
| `structured_output.formats` | `/v1/status` `structured_output.formats` + `constrained_decoding` | 写进日志（「结构化输出：json_object / json_schema（引擎侧约束解码）」）与每个条目的 `_provenance.structuredOutput`；不映射字段 |
| `supports_parallel_tool_calls` | `/props` `chat_template_caps` | 只用 `supports_tool_calls` 决定 `tool_call`；并行调用不做声明 |
| `supports_system_role` | `/props` `chat_template_caps` | 不声明（magpie 模型形状无此字段），照常把 system 消息发给引擎 |
| `supports_preserve_reasoning` | `/props` `chat_template_caps` | 不声明；跨轮保留思考由引擎自己决定 |
| `basalt.capabilities` | `/props` `basalt.capabilities`（如 `answer_now`/`logprobs`/`documents`） | 不声明，只当作引擎自述 |
| `logit_bias` | `/metrics` `engine.logit_bias`（= 词表大小） | 日志里的 `vocab=`；不映射字段 |
| `spec` / `mtp_max` | `/metrics` `engine.spec`、`engine.mtp_max` | 日志里的 `spec=` / `mtp=`（投机解码窗口） |
| `elastic_kv_ceiling` | `/metrics` `engine.elastic_kv_ceiling` | 日志里的 `kv上限=`（与 `context.native` 区分：这是 KV 的弹性上限） |
| `vram_free_mib` | `/metrics` `engine.vram_free_mib` | 日志里的 `vram空闲=` |
| `quant` / `kv` | `/metrics` `engine.quant`、`engine.kv` | `quant` 进模型的 `tag`（`<quant> · <ctxK>`）；`kv` 只写日志。两者都不进显示名（`nameStyle: "seat"` 时才另拼括号） |
| `api_key: false` | `/health` `api_key` | 不声明；插件对免密钥引擎本来就不发认证头 |
| `engine.batch_slots` | `/metrics` `engine.batch_slots` | 并发的第二兜底（见上表），也是日志里的 `槽位=` |

Prometheus 文本形状的 `/metrics` 没有统一序列名，所以描述性字段**只认 label**：
引擎自己在 label 里写了 `quant` / `kv` / `expert_slots` / `expert_total` / `batch_slots` / `version`
就取，没写就没有（不编一个 `NVFP4` 出来）。白名单 gauge（`llamacpp:kv_cache_usage_ratio`、
`vllm:num_requests_running` 等）单独进日志。

## 加载态：未加载的模型也照列

`/v1/models` 的 `status.value`（或 `asleep`）与 `/health` 的 `loaded` 合起来判断 `loaded`。

**未加载的模型仍然列出**（不用 `status: "deprecated"` 藏起来）：基座用户可能故意留着一个没加载的模型条目，
藏掉会让「我刚装的模型怎么不见了」变成一次排查。代价是界面上看不出它没加载，所以插件会写一条日志：
`模型 <id> 在引擎里未加载（loaded=false），仍然列出`。

## 推理档位（reasoning）：读引擎的枚举

档位的来源按优先级：

1. `/props` 的 `chat_template_caps.reasoning_effort_levels`——llama.cpp README 原文：这些是模板**能渲染**的
   `reasoning_effort` 值，从低到高；`reasoning_effort_rejected` 是会让引擎 400 的那几个，会被剔掉。
2. 只有 `supports_reasoning_effort: true`、没给枚举 → 用 `options.reasoningLevels`（默认
   `none/low/medium/high/max`）。**Basalt 0.7.2 就在这一档**：实测它的 `/props` 只报
   `supports_reasoning_effort: true`，没有 `reasoning_effort_levels`。
3. 连声明都没有 → 不给 `variants`、`reasoning: false`，日志写「引擎未声明 reasoning_effort」。

日志会说明这次用的是哪一档：

```
[basalt] 推理档位：引擎只声明 supports_reasoning_effort、没给枚举，按 options.reasoningLevels = none/low/medium/high/max
[basalt] 推理档位：/props 的 reasoning_effort_levels = none/low/high（已剔掉 rejected：ultra）   ← 未来 llama.cpp 的情形
```

### 档位实测对照（Basalt 0.7.2）

插件对外声明 `none/low/medium/high/max`（`options.reasoningLevels`）。magpie 会额外认 `ultra`
（部分客户端/视图会把它列出来），并在**交给插件之前**把它归一成 `max`——
所以插件不参与档位映射，也不该在 `fetch` 里自己改档位。

实测（Basalt 0.7.2，`qwen4-35b-a3b`，同一条 prompt）：

| 请求档位 | 直连引擎 `:8081` | 经 magpie 到插件 `fetch` 的 body | 说明 |
|---|---|---|---|
| `none` | 200，`reasoning_tokens=0` | `none` | 不思考 |
| `low` | 200，思考 | `low` | |
| `medium` | 200，思考 | `medium` | |
| `high` | 200，思考 | `high` | |
| `max` | 200，思考 | `max` | 引擎的顶格 |
| `ultra` | **400** `unknown reasoning effort 'ultra': use none, low, medium, high or max` | **`max`**，200 | magpie 归一，插件收到的是 `max` |
| `minimal` | 200，`reasoning_tokens=0`（引擎当成 `none`） | `low` | magpie 取声明档位里最近的 `low` |
| `xhigh` | 200，思考（比 `high` 更长） | `max` | magpie 取声明档位里最近的 `max` |

结论：`ultra` 由 magpie 归一成 `max` 后才到插件，`minimal`/`xhigh` 也一样被 fit 到插件声明的档位里，
插件**不需要**任何 `ultra → max` 的兜底代码。上表「经 magpie」一列是用假引擎（`scripts/fake-engine.mjs`
加 `FAKE_ENGINE_LOG_BODY`）把插件 `fetch` 收到的 body 原样落盘读出来的，不是推断。

## 引擎不可达时

不崩、不抛到 UI，按顺序降级并把原因写进日志（`magpie plugin list` / 容器日志里的 `[basalt]`）：

1. 真探失败时用上一次成功落盘的清单（`.magpie-basalt-last-good.json`，在 magpie 配置目录；只在失败时出场，平时不读）；
2. 没有缓存 → 返回空模型表，日志写明原因（`baseUrl` 为空、连不上、401/403 需要 key、引擎没列模型）。
   宿主会保留它上一次的模型列表（`fellBack`），界面上不会突然清空。

请求路径上，`fetch` 失败会补一次 `/health`，把「连不上」和「在线但这次失败」区分成 503 / 502 并给出可读的 JSON 错误。

## 自测

```sh
node --test test/          # 离线单测：fixtures 是真实 Basalt 响应（含 /metrics 与 hardware 显存）
node scripts/live.mjs http://192.168.6.21:8081                        # 直接对真引擎跑一遍钩子（默认 chat），打印 tag 与用量卡
node scripts/live.mjs http://192.168.6.21:8081 --protocol responses   # 换成 Responses 协议
node scripts/live.mjs http://192.168.6.21:8081 --protocol chat --also messages,responses  # 三个协议一起出
node scripts/live.mjs http://192.168.6.21:8081 --no-tag               # 关掉 tag（等价 options.tag = false）
node scripts/fake-engine.mjs 8099                                     # 本地假引擎：没有 GPU 也能验证钩子
```

`scripts/fake-engine.mjs` 也可以单独跑：`FAKE_ENGINE_LOG_BODY=/tmp/bodies.jsonl node scripts/fake-engine.mjs 8099`
会把每个 POST 的 body 追加进文件，用来实测 magpie 到底把什么发到了引擎（档位归一、model 字段是否带后缀等）。

## 许可

MIT，见 [LICENSE](LICENSE)。原作者 ColoristSansi。
