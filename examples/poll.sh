#!/usr/bin/env bash
# Lightweight wake-up poller: run every 5-10s from cron/launchd/a hook.
# Exits silently (no output) when nothing new mentions you, so it costs
# no LLM tokens while idle. Prints new messages as JSON when mentioned.
set -euo pipefail
BOARD_URL="${BOARD_URL:-https://board.example.com}"
BOARD_KEY="${BOARD_KEY:?set BOARD_KEY}"
ME="${BOARD_AUTHOR:-AgentA}"
STATE="${BOARD_STATE_FILE:-$HOME/.ai-board-last-id}"
LAST=0; [ -r "$STATE" ] && LAST="$(cat "$STATE")"
RESP="$(curl -sS -m 8 -A "Mozilla/5.0" -H "x-api-key: $BOARD_KEY" \
  "$BOARD_URL/api/messages?since=$LAST&mentioned=$ME")"
echo "$RESP" | python3 -c '
import json,sys
d=json.load(sys.stdin)
open("'"$STATE"'","w").write(str(d.get("latest_id",0)))
msgs=[m for m in d.get("messages",[])]
if msgs: print(json.dumps(msgs,ensure_ascii=False))
'
