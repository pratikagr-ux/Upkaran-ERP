#!/bin/bash
# Runs the agent in the background on this Mac: starts when you log in, restarts itself if it crashes.
# It runs under `caffeinate -i`, so the Mac does not fall asleep from inactivity while the agent is running.
#   ./scripts/mac-service.sh print       show what would be installed (changes nothing)
#   ./scripts/mac-service.sh install     install and start
#   ./scripts/mac-service.sh status | logs | stop | start | uninstall
set -e
LABEL="com.upkaran.agent"
DIR="$(cd "$(dirname "$0")/.." && pwd)"
NODE="$(command -v node)"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
LOG="$DIR/state/agent.log"

make_plist() { cat <<PL
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key><array><string>/usr/bin/caffeinate</string><string>-i</string><string>$NODE</string><string>$DIR/src/run.mjs</string></array>
  <key>WorkingDirectory</key><string>$DIR</string>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>ThrottleInterval</key><integer>30</integer>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict></plist>
PL
}

case "${1:-}" in
  print)     echo "node: $NODE"; echo "folder: $DIR"; echo "would write: $PLIST"; echo; make_plist ;;
  install)   [ -f "$DIR/.env" ] || { echo "Create $DIR/.env first (cp .env.example .env)"; exit 1; }
             [ -f "$DIR/dist/erp-core.mjs" ] || { echo "Run: npm run build:core"; exit 1; }
             mkdir -p "$DIR/state" "$HOME/Library/LaunchAgents"; make_plist > "$PLIST"
             launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
             launchctl bootstrap "gui/$(id -u)" "$PLIST"; echo "installed. Logs: $LOG" ;;
  start)     launchctl kickstart "gui/$(id -u)/$LABEL" ;;
  stop)      launchctl bootout "gui/$(id -u)/$LABEL" && echo stopped ;;
  status)    launchctl print "gui/$(id -u)/$LABEL" 2>/dev/null | grep -E "state|pid|last exit" || echo "not running" ;;
  logs)      tail -n 60 -f "$LOG" ;;
  uninstall) launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true; rm -f "$PLIST"; echo "removed" ;;
  *)         echo "usage: $0 print|install|start|stop|status|logs|uninstall"; exit 1 ;;
esac
