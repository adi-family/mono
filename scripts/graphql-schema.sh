#!/usr/bin/env bash
# Export the GraphQL SDL from adi-app and regenerate primary-ui's typed operations.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

schema_out="$repo_root/apps/primary-ui/frontend/schema.graphql"
cargo run -q -p adi-app -- --print-graphql-schema > "$schema_out"
echo "==> wrote $schema_out"

cd "$repo_root/apps/primary-ui/frontend"
bun run graphql:codegen
