#!/usr/bin/env bash
# Runs the browser tests in Microsoft's Playwright image (Chromium and its system libraries
# included, the same on every machine), on the e2e stack's network, where the portal is at
# http://gateway:8080. Started by tools/e2e/run.sh once the stack is up.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../../.." && pwd)
VERSION=$(node -p "require('$ROOT/node_modules/@playwright/test/package.json').version")

mkdir -p "$ROOT/dist/e2e-browser"
exec docker run --rm --init --ipc=host \
  --network dmp-e2e_default \
  --user "$(id -u):$(id -g)" -e HOME=/tmp \
  -e E2E_PORTAL_URL=http://gateway:8080 -e CI="${CI:-}" \
  -v "$ROOT:/work" -w /work \
  "mcr.microsoft.com/playwright:v$VERSION-noble" \
  node node_modules/@playwright/test/cli.js test -c tools/e2e/browser/playwright.config.ts "$@"
