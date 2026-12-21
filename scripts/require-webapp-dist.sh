#!/usr/bin/env sh
#
# Refuse to package a build whose control panel has no React UI.
set -eu

ROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"
PRIMARY="$ROOT/apps/primary-ui/frontend/dist-primary"

[ -f "$PRIMARY/index.html" ] && [ -d "$PRIMARY/assets" ] || {
    echo "error: primary UI missing; run scripts/primary-ui.sh before packaging" >&2
    exit 1
}
