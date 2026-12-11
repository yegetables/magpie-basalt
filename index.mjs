// magpie 插件入口。
// 用 { id, server } 形状：magpie 只调用 server 返回的钩子，其它导出会被忽略。
import { createBasaltPlugin } from "./lib/plugin.mjs"

export default { id: "basalt", server: createBasaltPlugin }
