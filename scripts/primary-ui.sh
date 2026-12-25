#!/usr/bin/env bash
# Build the pinned source snapshot, never a machine-local dashboard path.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"

if [ -d "$ROOT/apps/browser-extension" ]; then
    ( cd "$ROOT/apps/browser-extension" && bun run build && bun test )
fi

cd "$ROOT/apps/primary-ui/packages/ui"
bun install --frozen-lockfile
bun run typecheck
bun run build
cd ../../frontend
bun install --frozen-lockfile
bun run typecheck
bun run test:primary
bun run test:home
bun run test:chat
bun run test:tasks
bun run test:knowledge
bun run test:files
bun run test:settings
bun run build:primary
