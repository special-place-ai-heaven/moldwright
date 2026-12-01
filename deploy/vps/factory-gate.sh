#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
here=$(pwd)
if [ -n "$(git -c safe.directory="$here" status --porcelain -- tools/factory)" ]; then
  echo "tools/factory has local changes, so the gate sha would not name the code that runs. Refusing." >&2
  exit 1
fi
GATE_SHA=$(git -c safe.directory="$here" rev-parse --verify 'HEAD^{commit}')
export GATE_SHA
exec docker compose -f deploy/vps/factory-runner.yml run --rm --no-deps --build factory-gate "$@"
