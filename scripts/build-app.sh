#!/usr/bin/env bash
# Build the whole adi app in one shot: compile the React UI (apps/primary-ui) and build
# adi-app, which embeds apps/primary-ui/frontend/dist-primary at compile time.
#
# Usage: scripts/build-app.sh [--debug]   (default: release)
set -euo pipefail

profile="release"
cargo_flags=(--release)
if [[ "${1:-}" == "--debug" ]]; then
  profile="debug"
  cargo_flags=()
fi

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

ADI_VERSION="$("$repo_root/scripts/version.sh")"
export ADI_VERSION
echo "==> version: $ADI_VERSION"

scripts/target-noindex.sh

echo "==> building React UI (scripts/primary-ui.sh)"
"$repo_root/scripts/primary-ui.sh"

echo "==> cargo build ${cargo_flags[*]} -p adi-app -p adi-channelsd -p adi-mcpd  (embeds dist-primary/)"
cargo build "${cargo_flags[@]}" -p adi-app -p adi-channelsd -p adi-mcpd

echo "==> built: $repo_root/target/$profile/adi-app"
echo "==> built: $repo_root/target/$profile/adi-channelsd"
echo "==> built: $repo_root/target/$profile/adi-mcpd"
