#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
if ! command -v node >/dev/null 2>&1; then
  echo 'Please install Node.js 22.15 or newer.'
  exit 1
fi
node -e 'const [a,b]=process.versions.node.split(".").map(Number);if(a<22||(a===22&&b<15)){console.error("Requires Node.js 22.15 or newer");process.exit(1)}'
if [ ! -d node_modules ]; then npm ci --no-audit --no-fund; fi
kart_ai_resource_root=$(node --import ./src/bootstrap.mjs --input-type=module -e 'const { KARTSIM } = await import("./src/config.mjs"); console.log(KARTSIM);')
if [ ! -d "$kart_ai_resource_root/client/node_modules" ]; then
  echo 'KartSim/client/node_modules does not exist. Please run npm ci in KartSim/client first.'
  exit 1
fi
exec npm start
