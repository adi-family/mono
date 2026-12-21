#!/usr/bin/env bash
# Hot-reload dev loop for the adi control panel:
#   - an API backend (adi-app) on :8090
#   - Vite's dev server on :5173 with HMR, proxying /api -> :8090
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

export ADI_DIR="${ADI_DIR:-.adi-dev}"

echo "==> API backend: adi-app on :8090  (ADI_DIR=$ADI_DIR)"
cargo run -q -p adi-app -- 8090 &
backend=$!
trap 'kill "$backend" 2>/dev/null || true' EXIT INT TERM

echo "==> UI: Vite dev server (hot reload, proxying /api -> http://127.0.0.1:8090)"
cd apps/primary-ui/frontend
VITE_DEV_API_TARGET="http://127.0.0.1:8090" exec bun run dev:primary
