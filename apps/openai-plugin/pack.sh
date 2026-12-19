#!/usr/bin/env bash
set -euo pipefail

# Build a clean, upload-ready Agent Plugin ZIP for https://platform.openai.com/plugins
# (strictly excludes macOS metadata like .DS_Store / __MACOSX and build helper files).

ROOT="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="$ROOT/dist"
OUT_ZIP="$OUT_DIR/adi-plugin.zip"

mkdir -p "$OUT_DIR"
rm -f "$OUT_ZIP"

(
  cd "$ROOT"
  COPYFILE_DISABLE=1 zip -r -X "$OUT_ZIP" \
    plugin.json \
    mcp.json \
    assets/icon.png \
    assets/icon.svg \
    skills \
    -x '*.DS_Store' '*/.DS_Store' '__MACOSX/*'
)

echo "Built $OUT_ZIP"
unzip -l "$OUT_ZIP"
