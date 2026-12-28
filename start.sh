#!/bin/sh
cd "$(dirname "$0")"
export PORT="${PORT:-3456}"
(sleep 1; (xdg-open "http://localhost:$PORT" || open "http://localhost:$PORT") >/dev/null 2>&1) &
node --no-warnings server/server.js
