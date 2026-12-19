#!/usr/bin/env bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
OUT_DIR="$ROOT/dist"
OUT_ZIP="$OUT_DIR/adi-claude-plugin.zip"

mkdir -p "$OUT_DIR"
rm -f "$OUT_ZIP"

(
  cd "$ROOT"
  COPYFILE_DISABLE=1 zip -r -X "$OUT_ZIP" \
    .claude-plugin/plugin.json \
    .mcp.json \
    assets/icon.png \
    assets/icon.svg \
    skills \
    README.md \
    -x '*.DS_Store' '*/.DS_Store' '__MACOSX/*'
)

echo "Built $OUT_ZIP"
unzip -l "$OUT_ZIP"
