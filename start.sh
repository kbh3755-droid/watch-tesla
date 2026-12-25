#!/bin/sh
set -e

mkdir -p /tmp/tesla

# 1. Materialize Tesla ECDSA P-256 private key from env var (supports \n escaped or raw multiline)
if [ -n "$TESLA_PRIVATE_KEY" ]; then
  printf "%b\n" "$TESLA_PRIVATE_KEY" > /tmp/tesla/private-key.pem
  chmod 600 /tmp/tesla/private-key.pem

  # Generate self-signed localhost TLS cert for internal Node -> tesla-http-proxy link
  openssl req -x509 -nodes -newkey ec \
    -pkeyopt ec_paramgen_curve:prime256v1 \
    -keyout /tmp/tesla/tls-key.pem \
    -out /tmp/tesla/tls-cert.pem \
    -subj "/CN=localhost" \
    -days 3650 2>/dev/null

  echo "[start] Starting official tesla-http-proxy on https://127.0.0.1:4443 ..."
  tesla-http-proxy \
    -tls-key /tmp/tesla/tls-key.pem \
    -cert /tmp/tesla/tls-cert.pem \
    -key-file /tmp/tesla/private-key.pem \
    -host 127.0.0.1 \
    -port 4443 \
    -verbose &
  sleep 1
else
  echo "[start] WARNING: TESLA_PRIVATE_KEY not set yet. Running in setup mode (OAuth & public key only)."
fi

exec node /app/server.mjs
