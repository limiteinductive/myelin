#!/bin/bash
# Starts Myelin in its container: Caddy for HTTPS in front of the Node server.
set -euo pipefail

: "${MYELIN_DOMAIN:?MYELIN_DOMAIN must name the domain to get a certificate for}"

mkdir -p /data/myelin "$HOME" "$XDG_CONFIG_HOME"
chmod 700 /data "$HOME"

caddy run --config /app/deploy/Caddyfile --adapter caddyfile &
caddy=$!
node /app/packages/cli/dist/main.js up --host 127.0.0.1 --port 4317 --name "${MYELIN_NAME:-me}" &
server=$!

stopping=0
trap 'stopping=1; kill -TERM "$caddy" "$server" 2>/dev/null || true' TERM INT
# When either stops, stop both. Docker starts the container again.
wait -n "$caddy" "$server" || true
kill -TERM "$caddy" "$server" 2>/dev/null || true
wait || true
[ "$stopping" = 1 ] && exit 0
echo "myelin: a server stopped; the container stops too" >&2
exit 1
