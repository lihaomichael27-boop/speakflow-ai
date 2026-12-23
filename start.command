#!/bin/bash
set -eu
export PATH="/opt/homebrew/opt/node@22/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
cd "$(dirname "$0")" || exit 1

if ! command -v node >/dev/null || ! command -v npm >/dev/null; then
  echo '请先安装 Node.js 和 npm。'
  exit 1
fi
# Respect explicit terminal proxy settings. Never probe ports or log proxy URLs.
export NO_PROXY="localhost,127.0.0.1,::1${NO_PROXY:+,${NO_PROXY}}"
if [ -n "${HTTPS_PROXY:-}${HTTP_PROXY:-}${https_proxy:-}${http_proxy:-}" ]; then
  echo '检测到外部代理设置，将沿用终端配置。'
fi
if [ ! -d node_modules ]; then
  npm ci --no-audit --no-fund
fi
if [ ! -f .env ]; then
  echo '未找到本机 .env。如未在终端配置凭证，请参考 .env.example。'
fi
exec npm run dev

