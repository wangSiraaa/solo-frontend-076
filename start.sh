#!/usr/bin/env bash
# 单机自启：启动地震台网波形分析台 + 震情复核端（零依赖、零构建）。
# 用法：./start.sh [端口]   （默认 8787；端口被占用会自动顺延）
set -euo pipefail
cd "$(dirname "$0")"
export PORT="${1:-${PORT:-8787}}"
exec node server/main.js
