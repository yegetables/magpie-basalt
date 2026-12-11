#!/usr/bin/env bash
# magpie 沙箱：隔离 HOME/XDG，独立 MAGPIE_ADDR，不碰生产 magpie。
# 用法：  sb=/tmp/mp-sb1; ./scripts/sandbox.sh "$sb" plugin add ./
set -u
sb="${1:?usage: sandbox.sh <sandbox-dir> <magpie args...>}"
shift
mkdir -p "$sb/.config" "$sb/.cache"
exec env HOME="$sb" \
  XDG_CONFIG_HOME="$sb/.config" \
  XDG_CACHE_HOME="$sb/.cache" \
  XDG_DATA_HOME="$sb/.local/share" \
  XDG_STATE_HOME="$sb/.local/state" \
  MAGPIE_ADDR="${MAGPIE_ADDR:-127.0.0.1:3499}" \
  "${MAGPIE_BIN:-magpie-cli}" "$@"
