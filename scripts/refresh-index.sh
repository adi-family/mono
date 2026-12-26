#!/usr/bin/env bash
#
# Bring this checkout's code index (`adi-mono indexer`) up to date, in the background.
#
# The post-commit and post-merge hooks call it. It returns at once, and never fails the git
# command that ran it. Only an index that already exists is refreshed: the first build takes
# minutes, and a fresh clone or `git worktree` did not ask for one. Build it with
# `adi-mono indexer index`.
#
# A refresh covers the whole working tree, so one that finds another run holding the lock can
# give up: the next commit picks up whatever that run missed. What the last one said is in
# `.adi/tree/refresh.log`.
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[ -f "$repo_root/.adi/tree/index.sqlite" ] || exit 0

# A git client started from the Dock has no ~/.local/bin on its PATH.
adi_mono="$(command -v adi-mono || true)"
[ -n "$adi_mono" ] || adi_mono="$HOME/.local/bin/adi-mono"
[ -x "$adi_mono" ] || exit 0

# A session of its own, because an agent's shell kills its process group when the turn ends.
# Perl, because macOS has no setsid(1).
cd "$repo_root"
perl -MPOSIX=setsid -e 'exit if fork; setsid(); exec @ARGV' \
    nice -n 10 "$adi_mono" indexer index >.adi/tree/refresh.log 2>&1 </dev/null
