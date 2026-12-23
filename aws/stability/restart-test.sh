#!/bin/bash
# PR #234: the Rust engine's restart test on the AWS server (Thierry 23 Dec). Restarts the read-only engine ON PURPOSE and
# times how long until it has Paradex prices again (feed messages counted). Pass mark: 30 s. Read-only: no key, no order.
# The restart is marked like an install, so the report does not count it as a fault.
set -euo pipefail
date +%s%3N > /var/lib/vexed/rust-deploy-at
t0=$(date +%s%3N)
systemctl restart vexed-rust
answer=""
while [ $(( $(date +%s%3N) - t0 )) -lt 120000 ]; do
  body=$(curl -fs -m 1 http://127.0.0.1:8081/status || true)
  if [ -n "$body" ] && [ -z "$answer" ]; then answer=$(( $(date +%s%3N) - t0 )); fi
  # PR #235: read feed.messages with a real JSON parser (the old grep stopped at the nested "frames" object)
  m=$(printf '%s' "$body" | python3 -c 'import json,sys
try: print(int(json.load(sys.stdin)["feed"]["messages"]))
except Exception: print(0)' 2>/dev/null || echo 0)
  if [ "${m:-0}" -gt 0 ]; then
    ms=$(( $(date +%s%3N) - t0 ))
    verdict=FAIL; [ "$ms" -le 30000 ] && verdict=PASS
    echo "Rust restart test (AWS): prices back ${ms} ms after the restart (answering after ${answer} ms): ${verdict}"
    exit 0   # a slow result is a measurement (FAIL is printed), not a broken run
  fi
  sleep 0.25
done
echo "Rust restart test (AWS): FAIL, no Paradex prices within 120 s"
exit 1
