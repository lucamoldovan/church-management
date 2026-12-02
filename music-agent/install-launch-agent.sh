#!/bin/bash
set -euo pipefail

ROOT="$(cd "$(dirname "$0")" && pwd)"
PYTHON="$ROOT/.venv/bin/python"
AGENT="$ROOT/agent.py"
APP_ROOT="$HOME/Library/Application Support/CasaPainiiMusicAgent"
LOG_DIR="$APP_ROOT/logs"
PLIST="$HOME/Library/LaunchAgents/org.casapainii.music-agent.plist"
LABEL="org.casapainii.music-agent"

if [[ ! -x "$PYTHON" ]]; then
  echo "Run bootstrap.sh first." >&2
  exit 1
fi
if [[ ! -f "$APP_ROOT/config.json" ]]; then
  echo "Pair this Mac mini first using agent.py pair." >&2
  exit 1
fi

mkdir -p "$HOME/Library/LaunchAgents" "$LOG_DIR"
chmod 700 "$APP_ROOT" "$LOG_DIR"

cat > "$PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array><string>$PYTHON</string><string>$AGENT</string><string>run</string></array>
  <key>WorkingDirectory</key><string>$ROOT</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ProcessType</key><string>Background</string>
  <key>StandardOutPath</key><string>$LOG_DIR/agent.log</string>
  <key>StandardErrorPath</key><string>$LOG_DIR/agent-error.log</string>
</dict>
</plist>
EOF

plutil -lint "$PLIST"
launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || true
launchctl bootstrap "gui/$(id -u)" "$PLIST"
launchctl kickstart -k "gui/$(id -u)/$LABEL"
echo "Music Prep agent installed and started."
