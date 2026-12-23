#!/bin/bash
# Isolated browser checks. No genuine device, provider, credentials or SDK.
set -euo pipefail
fixtures=$(cd "${SPEAKFLOW_AUDIO_FIXTURES:?Set to a folder of synthetic WAVs as in tests/synthetic.test.ts}" && pwd)
cd "$(dirname "$0")/../.."
site=$(mktemp -d "${TMPDIR:-/tmp}/speakflow-test.XXXXXXXX")
trap 'rm -f "$site/review.js" "$site/review.css" "$site/index.html" "$site/coaches/"*.png "$site/wave.svg"; rmdir "$site/coaches" "$site"' EXIT
cp tests/browser/index.html "$site/index.html"
mkdir "$site/coaches"
cp public/coaches/*.png "$site/coaches/"
cp public/wave.svg "$site/wave.svg"
node_modules/.bin/esbuild src/main.tsx --bundle --format=iife --target=es2022 \
  --alias:@spatius/avatarkit=./tests/browser/mock.js --alias:fixtures="$fixtures" \
  --external:/wave.svg \
  --define:import.meta.env.DEV=true --define:import.meta.env.VITE_OFFLINE_REVIEW='"false"' \
  --define:process.env.NODE_ENV='"development"' --jsx=automatic --loader:.wav=binary \
  --outfile="$site/review.js"
port="${1:-5187}"
echo "http://127.0.0.1:$port/?auto=1"
python3 -m http.server "$port" --bind 127.0.0.1 --directory "$site"
