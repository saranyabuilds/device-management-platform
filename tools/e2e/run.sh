#!/usr/bin/env bash
# Runs the end-to-end tests: starts the platform from tools/e2e/compose.yaml (Docker Compose
# project "dmp-e2e"), runs the API suite (Jest, tools/e2e/src) and the browser suite
# (Playwright, tools/e2e/browser) against it, and removes it again.
#
#   pnpm e2e                 build, start, test, tear down
#   E2E_KEEP=1 pnpm e2e      leave the stack running afterwards, to look around
#   E2E_SKIP_BUILD=1 ...     reuse images built earlier
#
# On failure the containers' logs are written to dist/e2e-logs/, and the browser suite's
# traces and screenshots to dist/e2e-browser/. The browser tests run in the Playwright
# Docker image (tools/e2e/browser/run.sh), so nothing needs installing for them.
set -euo pipefail

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
COMPOSE=(docker compose -f "$ROOT/tools/e2e/compose.yaml" -p dmp-e2e)
LOG_DIR="$ROOT/dist/e2e-logs"

cleanup() {
  local status=$?
  if [ "$status" -ne 0 ]; then
    mkdir -p "$LOG_DIR"
    for service in $("${COMPOSE[@]}" config --services); do
      "${COMPOSE[@]}" logs --no-color "$service" >"$LOG_DIR/$service.log" 2>&1 || true
    done
    "${COMPOSE[@]}" ps -a >"$LOG_DIR/ps.txt" 2>&1 || true
    echo "e2e: failed; container logs are in ${LOG_DIR#"$ROOT"/}" >&2
  fi
  if [ "${E2E_KEEP:-0}" = "1" ]; then
    echo "e2e: stack left running; remove it with: ${COMPOSE[*]} down -v"
  else
    "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  fi
  exit "$status"
}
trap cleanup EXIT

rm -rf "$LOG_DIR"
build=(--build)
[ "${E2E_SKIP_BUILD:-0}" = "1" ] && build=()
echo "e2e: starting the platform"
"${COMPOSE[@]}" up -d "${build[@]}" --wait

echo "e2e: running the tests"
cd "$ROOT"
npx nx run e2e:e2e-tests --skip-nx-cache --outputStyle=stream

echo "e2e: running the browser tests"
npx nx run e2e:e2e-browser --skip-nx-cache --outputStyle=stream
