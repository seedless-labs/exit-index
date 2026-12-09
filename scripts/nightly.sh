#!/bin/bash
# Nightly publish: starts 02:45 after the 02:00 batch in ~/longtail. Waits up to 4h for today's
# batch (~2.5h for 2,000 tokens; it retries on network failure), deploys, and DMs the owner on pass or fail via the WCKD bot.
set -uo pipefail
NODE="$HOME/.nvm/versions/node/v24.22.3/bin/node"
LOG="$HOME/longtail/data/publish.log"
LATEST="$HOME/longtail/data/index/latest.json"
cd "$(dirname "$0")/.."

ping() {  # never fails the script
  local token chat
  token=$(grep -E '^BOT_TOKEN=' "$HOME/wckd/.env" 2>/dev/null | head -1 | cut -d= -f2- | tr -d '"'"'"' ')
  chat=$("$NODE" -e 'const s=require(process.argv[1]);process.stdout.write(String(s.owner||s.home||""))' "$HOME/wckd/state.json" 2>/dev/null)
  [ -n "$token" ] && [ -n "$chat" ] || return 0
  curl -s -m 20 -o /dev/null "https://api.telegram.org/bot$token/sendMessage" \
    --data-urlencode "chat_id=$chat" --data-urlencode "text=$1" -d disable_web_page_preview=true || true
}

echo "=== $(date -u +%FT%TZ) publish start" >> "$LOG"
today=$(date -u +%F)
for _ in $(seq 1 120); do
  d=$("$NODE" -e 'try{process.stdout.write(require(process.argv[1]).headline.date)}catch{}' "$LATEST" 2>/dev/null)
  [ "$d" = "$today" ] && break
  sleep 120
done

if "$NODE" scripts/publish.ts --require-today --deploy >> "$LOG" 2>&1; then
  echo "=== $(date -u +%FT%TZ) publish ok" >> "$LOG"
  ping "exit-index publish OK $today: live at exit-index.seedlesslabs.xyz"
else
  echo "=== $(date -u +%FT%TZ) publish FAILED" >> "$LOG"
  err=$(tac "$LOG" 2>/dev/null | grep -m1 -E 'Error|error' || tail -r "$LOG" | grep -m1 -E 'Error|error')
  ping "exit-index publish FAILED $today: ${err:0:250}
rerun: launchctl kickstart -k gui/\$(id -u)/xyz.seedless.exit-index-publish"
  osascript -e 'display notification "nightly publish failed, see ~/longtail/data/publish.log" with title "Exit-Value Index"' 2>/dev/null
  exit 1
fi
