#!/bin/sh
# Build the static demo wallet for public hosting. It has sample data only and
# never calls a gateway, so sign-in is replaced by the demo wallet.
set -eu
root=$(cd "$(dirname "$0")/.." && pwd)
out=${1:?Usage: build_demo.sh OUTPUT_DIR}
mkdir -p "$out"
cp "$root"/gateway/public/* "$out"/
sed -i 's|<meta charset="utf-8">|&\n  <meta name="switch-demo" content="true">|' "$out/index.html"
grep -q 'name="switch-demo"' "$out/index.html"
touch "$out/.nojekyll"
