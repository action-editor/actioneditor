#!/bin/bash
# Runs on every Studio start. The catalog cron wakes the studio, so no model
# stays loaded just to keep the machine from sleeping. The worker token is
# fetched from the app; it is not in the template.
set -euo pipefail
ROOT="${HOME}/ec-studio"
LINK="${HOME}/ec-link/worker.env"
# The app this studio links to. No built-in default: a studio set up from this
# repo must not send its key to another operator's site.
APP="${WORKER_APP_BASE_URL:-}"
mkdir -p "$ROOT" "${HOME}/ec-link"
if [[ -f "$(dirname "$0")/worker.mjs" && "$(dirname "$0")/worker.mjs" != "$ROOT/worker.mjs" ]]; then
  cp "$(dirname "$0")/worker.mjs" "$ROOT/worker.mjs"
fi
if [[ -f "$(dirname "$0")/catalog-files.mjs" && "$(dirname "$0")/catalog-files.mjs" != "$ROOT/catalog-files.mjs" ]]; then
  cp "$(dirname "$0")/catalog-files.mjs" "$ROOT/catalog-files.mjs"
fi

fetch_link() {
  local key="${LIGHTNING_API_KEY:-}"
  if [[ -z "$key" ]]; then
    return 1
  fi
  if [[ -z "$APP" ]]; then
    echo "on_start: WORKER_APP_BASE_URL is not set; not linking this studio" >&2
    return 1
  fi
  local teamspace="${LIGHTNING_TEAMSPACE:-}"
  local studio="${LIGHTNING_STUDIO_NAME:-${LIGHTNING_CLOUD_SPACE_NAME:-}}"
  local body
  body=$(EC_TEAMSPACE="$teamspace" EC_STUDIO="$studio" node -e 'const b={apiKey:process.env.LIGHTNING_API_KEY}; if(process.env.EC_TEAMSPACE) b.teamspace=process.env.EC_TEAMSPACE; if(process.env.EC_STUDIO) b.studioName=process.env.EC_STUDIO; process.stdout.write(JSON.stringify(b));')
  local res
  res=$(curl -sf -m 20 -H "Content-Type: application/json" -d "$body" \
    "$APP/api/worker/lightning-bootstrap") || return 1
  umask 077
  LIGHTNING_API_KEY="$key" EC_TEAMSPACE="$teamspace" EC_STUDIO="$studio" node -e '
    let s=""; process.stdin.on("data",d=>s+=d); process.stdin.on("end",()=>{
      const j=JSON.parse(s);
      process.stdout.write(`WORKER_APP_BASE_URL=${j.appBaseUrl}\nWORKER_INSTANCE_ID=${j.instanceId}\nSALAD_CONTROL_TOKEN=${j.controlToken}\n`);
    });
  ' > "$LINK" <<<"$res"
}

if [[ ! -s "$LINK" && -n "$APP" ]]; then
  for _ in 1 2 3 4 5 6 7 8 9 10; do
    fetch_link && break
    sleep 30
  done
fi

start_catalog() {
  if [[ ! -f "$ROOT/catalog-files.mjs" ]]; then
    return 0
  fi
  if [[ -f "$ROOT/catalog-files.pid" ]] && kill -0 "$(cat "$ROOT/catalog-files.pid")" 2>/dev/null; then
    return 0
  fi
  nohup node "$ROOT/catalog-files.mjs" >>"$ROOT/catalog-files.log" 2>&1 &
  echo $! > "$ROOT/catalog-files.pid"
  echo "[ec] catalog pid $(cat "$ROOT/catalog-files.pid")"
}

if [[ ! -s "$LINK" ]]; then
  echo "[ec] link is not ready yet."
  start_catalog
  exit 0
fi

set -a
# shellcheck disable=SC1090
source "$LINK"
set +a
start_catalog
exec node "${ROOT}/worker.mjs"
