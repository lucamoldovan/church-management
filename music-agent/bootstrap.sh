#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
PYTHON_BIN="${PYTHON_BIN:-python3}"

if ! command -v "$PYTHON_BIN" >/dev/null 2>&1; then
  echo "Python 3 is required. Install Python 3.11 or newer first." >&2
  exit 1
fi

"$PYTHON_BIN" -c 'import sys; assert (3, 11) <= sys.version_info[:2] <= (3, 12), "Python 3.11 or 3.12 is required"'
"$PYTHON_BIN" -m venv "$ROOT/.venv"
"$ROOT/.venv/bin/python" -m pip install --upgrade pip
"$ROOT/.venv/bin/python" -m pip install -r "$ROOT/requirements.txt"

echo "Music Prep agent environment installed."
echo "Pair with: $ROOT/.venv/bin/python $ROOT/agent.py pair --server-url http://192.168.0.67:8787 --code YOUR_CODE"
echo "Then install automatic startup: $ROOT/install-launch-agent.sh"
