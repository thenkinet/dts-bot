#!/bin/bash
# PR #233: installs (or updates) the read-only Rust engine (engine-rs/) on the AWS test server, next to the stand-in.
# Run by the deploy workflow through the server's update rights: install-rust.sh <download url> <sha256>.
# The program is checked against the sha256 the workflow computed when it built it; a mismatch installs nothing.
# It runs as "nobody", listens only on the server itself (port 8081, no inbound rule exists), reads public Paradex
# market data only: no key, no account, no order.
set -euo pipefail
URL="$1"; SUM="$2"
[[ "$URL" == https://github.com/thenkinet/dts-bot/releases/download/* ]] || { echo "refused: not this repository's download"; exit 1; }
[[ "$SUM" =~ ^[0-9a-f]{64}$ ]] || { echo "refused: bad sha256"; exit 1; }
trap 'rm -f /opt/vexed/dts-engine.new' EXIT   # an unchecked download never stays on disk
curl -fsSL --max-time 60 "$URL" -o /opt/vexed/dts-engine.new
echo "$SUM  /opt/vexed/dts-engine.new" | sha256sum -c -
chmod 755 /opt/vexed/dts-engine.new
mv /opt/vexed/dts-engine.new /opt/vexed/dts-engine
cat > /etc/systemd/system/vexed-rust.service <<'EOS'
[Unit]
Description=Vexed read-only Rust engine (test)
After=network-online.target
Wants=network-online.target
[Service]
Environment=PORT=8081
Environment=HOST_KIND=aws
ExecStart=/opt/vexed/dts-engine
Restart=always
RestartSec=2
User=nobody
[Install]
WantedBy=multi-user.target
EOS
systemctl daemon-reload
systemctl enable vexed-rust
date +%s%3N > /var/lib/vexed/rust-deploy-at
systemctl restart vexed-rust
echo "rust engine installed ($SUM)"
