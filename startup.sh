#!/usr/bin/env bash
# Startup untuk Pterodactyl: install dependensi (idempotent) lalu jalanin server.
# Startup Command di panel:  bash startup.sh
set -e
cd "$(dirname "$0")"
if [ ! -d node_modules ]; then
  echo "[startup] node_modules belum ada — npm install..."
fi
npm install --omit=dev
echo "[startup] Menjalankan server..."
exec node server.js
