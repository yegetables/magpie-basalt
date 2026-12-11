#!/usr/bin/env bash
# 在隔离沙箱里把插件装一遍，逐条过验收。不碰生产 magpie。
#
#   scripts/verify-sandbox.sh                       # 引擎默认 http://192.168.6.21:8081
#   BASE=http://127.0.0.1:8080 scripts/verify-sandbox.sh
#   MAGPIE_BIN=/path/to/magpie-cli scripts/verify-sandbox.sh /tmp/sb
#
# 沙箱 = 独立 HOME/XDG + 独立 MAGPIE_ADDR；插件宿主会自己下 Bun 运行时，
# 下载不通时用本机 bun 顶上（只影响沙箱）。
set -u
here="$(cd "$(dirname "$0")/.." && pwd)"
sb="${1:-$(mktemp -d "${TMPDIR:-/tmp}/magpie-basalt-sb.XXXXXX")}"
BASE="${BASE:-http://192.168.6.21:8081}"
DEAD="${DEAD:-http://127.0.0.1:9}"
MAGPIE_BIN="${MAGPIE_BIN:-magpie-cli}"
export MAGPIE_BIN MAGPIE_ADDR="${MAGPIE_ADDR:-127.0.0.1:3499}"

m() { "$here/scripts/sandbox.sh" "$sb" "$@"; }

seed_bun() {
  local dir
  dir="$(ls -d "$sb"/.config/magpie/runtimes/bun/*/ 2>/dev/null | head -1)"
  dir="${dir%/}"
  [ -n "$dir" ] || return 0
  if [ ! -x "$dir/magpie-bun" ] && command -v bun >/dev/null 2>&1; then
    ln -sf "$(command -v bun)" "$dir/magpie-bun"
    echo "· 宿主 Bun 运行时下载不可用，先用本机 bun 顶上"
  fi
}

echo "== 沙箱：$sb"
echo "== magpie：$("$MAGPIE_BIN" --version)"
echo "== 引擎：$BASE"

echo
echo "== 1) 安装 + 配置 baseUrl + 登录"
m plugin add "$here" 2>&1 | tail -1
seed_bun
m plugin options magpie-basalt "{\"baseUrl\":\"$BASE\",\"outputTokens\":16384}" 2>&1 | tail -1
printf 'local-no-key\n' | m plugin login basalt 2>&1 | tail -1

echo
echo "== 2) 验收 1+2：plugin --json 的 provider 与模型元数据"
m plugin --json > "$sb/plugin.json" 2>"$sb/plugin.err"
node "$here/scripts/inspect-json.mjs" "$sb/plugin.json"

echo
echo "== 3) 验收 3：provider test basalt（默认只有一个条目，发一个极小请求）"
m provider test basalt 2>&1 | grep -E '✓|✗'
echo "-- 逐模型："
m provider test basalt "$(node "$here/scripts/inspect-json.mjs" "$sb/plugin.json" --model-ids | head -1)" 2>&1 | grep -E '✓|✗'

echo
echo "== 4) 验收 5：baseUrl 多带一层 /v1 也必须工作"
m plugin options magpie-basalt "{\"baseUrl\":\"$BASE/v1\"}" 2>&1 | tail -1
m provider test basalt 2>&1 | grep -E '✓|✗'
m plugin --json > "$sb/plugin-v1.json" 2>/dev/null
node "$here/scripts/inspect-json.mjs" "$sb/plugin-v1.json" | head -2

echo
echo "== 5) 验收 4：baseUrl 指向死端口（$DEAD）"
m plugin options magpie-basalt "{\"baseUrl\":\"$DEAD\"}" 2>&1 | tail -1
m provider test basalt 2>&1 | grep -E '✓|✗|plugin: \[basalt\]' | head -6
echo "-- 此时 plugin --json 仍列得出条目（magpie 的 provider 快照）："
m plugin --json > "$sb/plugin-dead.json" 2>/dev/null
node "$here/scripts/inspect-json.mjs" "$sb/plugin-dead.json" | head -2

echo
echo "== 6) 同地址降级：先用假引擎跑成功，再断线"
if curl -s -m 2 http://127.0.0.1:8099/health >/dev/null; then
  m plugin options magpie-basalt '{"baseUrl":"http://127.0.0.1:8099"}' >/dev/null 2>&1
  m plugin login basalt >/dev/null 2>&1 || true
  m plugin --json > "$sb/plugin-fake.json" 2>/dev/null
  echo "-- 假引擎在线时："
  node "$here/scripts/inspect-json.mjs" "$sb/plugin-fake.json" | head -2
  echo "-- 停掉假引擎后再列（插件读上一次成功的缓存，不会崩）："
  echo "   需要先 kill scripts/fake-engine.mjs 再重跑这一段"
else
  echo "   8099 上没有假引擎（scripts/fake-engine.mjs 8099），跳过"
fi

echo
echo "== 7) 协议：JSON 的 protocol 与两个界面开关（开关优先）"
m plugin options magpie-basalt "{\"baseUrl\":\"$BASE\",\"protocol\":\"responses\"}" 2>&1 | tail -1
# magpie 会把上一次列出的清单存在 plugin-providers.json 里；重新登录一次让它重新问插件。
printf 'local-no-key\n' | m plugin login basalt >/dev/null 2>&1
m plugin --json > "$sb/plugin-protocol.json" 2>/dev/null
echo "-- protocol=responses："
node "$here/scripts/inspect-json.mjs" "$sb/plugin-protocol.json" | head -3
echo "-- 开关 use-messages 打开（优先级高于 protocol 选项）："
m plugin options magpie-basalt '{"use-messages":true}' 2>&1 | tail -1
printf 'local-no-key\n' | m plugin login basalt >/dev/null 2>&1
m plugin --json > "$sb/plugin-switch.json" 2>/dev/null
node "$here/scripts/inspect-json.mjs" "$sb/plugin-switch.json" | head -3
echo "-- 两个开关都打开（responses 优先）："
m plugin options magpie-basalt '{"use-responses":true}' 2>&1 | tail -1
printf 'local-no-key\n' | m plugin login basalt >/dev/null 2>&1
m plugin --json > "$sb/plugin-both.json" 2>/dev/null
node "$here/scripts/inspect-json.mjs" "$sb/plugin-both.json" | head -3
m plugin options magpie-basalt '{"use-responses":false,"use-messages":false}' >/dev/null 2>&1

echo
echo "== 沙箱留在 $sb"
