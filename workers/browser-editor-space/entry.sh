#!/bin/sh
# Link this box to its owner's account, then start the worker.
#
# AE_API_KEY      the user's Action Editor API key (a Space secret / Modal secret)
# OWN_CLOUD_HOST  hf_space | modal (the image sets hf_space)
# AE_APP_URL      the Action Editor site this box links to. The image sets it
#                 when it is built (build arg AE_APP_URL); a Space secret or
#                 variable of the same name overrides it. No built-in default:
#                 an image built from this repo without it refuses to start
#                 rather than send the key to someone else's site.
# SPACE_HOST      set by Hugging Face (<owner>-<space>.hf.space): sent as the
#                 box's public address so the app can call its /control routes
#
# /api/worker/own-cloud-link answers with the box's instance id and its own
# control token; the API key is not kept by the box after this call.
#
# The public port is the control page (node-direct.mjs in front mode), which
# hands every request it does not answer to the worker on AE_WORKER_PORT (7861).
#
# AE_NODE_MODE=direct  instead: no link to our servers at all. The box takes
# jobs straight from the user's own machines, with
# AE_NODE_KEY (secret) and AE_TRUSTED_KEYS; AE_API_KEY is not used.
set -eu

if [ "${AE_NODE_MODE:-}" = "direct" ]; then
	echo "[own-cloud] direct mode: jobs come from your own machines, not through actioneditor.com"
	cd "${WORKER_IMAGE_ROOT:-/app}"
	exec node /app/node-direct.mjs
fi

app="${AE_APP_URL:-}"
app="${app%/}"
host="${OWN_CLOUD_HOST:-hf_space}"
control=""
case "${SPACE_HOST:-}" in
*[!A-Za-z0-9.-]*|"") ;;
*) control=",\"controlUrl\":\"https://$SPACE_HOST\"" ;;
esac

# https only (the API key goes in the request), or a site on this machine.
case "$app" in
https://?* | http://localhost | http://localhost:* | http://127.0.0.1 | http://127.0.0.1:*) ;;
*)
	echo "[own-cloud] AE_APP_URL is not set (or is not https://). Set it to the Action Editor site this machine links to." >&2
	# Keep the port answering so the host shows why, instead of a crash loop.
	exec node -e 'require("http").createServer((q,s)=>{s.writeHead(503);s.end("Set AE_APP_URL to your Action Editor site (https://...), then restart.\n")}).listen(process.env.PORT||7860)'
	;;
esac

if [ -z "${AE_API_KEY:-}" ]; then
	echo "[own-cloud] AE_API_KEY is not set: showing the setup page. Add your Action Editor API key as a secret named AE_API_KEY." >&2
	# No key is the ordinary state of the Space people duplicate, so this is a
	# setup page (200), not an error. Its text carries no quote characters:
	# it sits inside a single-quoted shell string and a double-quoted JS one.
	exec node -e 'const page="<!doctype html><html lang=en><meta charset=utf-8><meta name=viewport content=\"width=device-width,initial-scale=1\"><title>Action Editor worker</title><style>body{font:16px/1.5 system-ui,sans-serif;max-width:40rem;margin:3rem auto;padding:0 1.25rem;color:#16181d;background:#fff}@media(prefers-color-scheme:dark){body{color:#e8eaed;background:#111317}a{color:#8ab4f8}}code{background:rgba(127,127,127,.2);padding:.1em .35em;border-radius:4px}</style><h1>Your own Action Editor machine</h1><p>This Space is ready to be set up. It is not linked to an Action Editor account yet.</p><p><strong>The quick way:</strong> in Action Editor, open Settings, then Your own cloud machine, and press <strong>Set up my Space</strong>. It makes your own copy of this Space in your Hugging Face account, with a new API key already in it, and connects it.</p><p>Or do it by hand:</p><ol><li>Duplicate this Space to your own Hugging Face account (the menu at the top right of this page). Hugging Face runs Docker Spaces for paid accounts.</li><li>In Action Editor, open Settings, then Connect AI apps, and make an API key.</li><li>Your copy sends the key to <code>"+process.env.AE_APP_URL.replace(/[<>&]/g,"")+"</code>. If your Action Editor site has another address, first open Settings in your copy and add a variable named <code>AE_APP_URL</code> with that address (https://...).</li><li>In your copy, open Settings, add a secret named <code>AE_API_KEY</code> and paste the key. The Space restarts.</li><li>Paste the address of your copy in Action Editor, under Settings, Your own cloud machine.</li></ol><p>After that, this page becomes the control page of your machine.</p>";require("http").createServer((q,s)=>{s.writeHead(200,{"content-type":"text/html; charset=utf-8","cache-control":"no-store"});s.end(page)}).listen(process.env.PORT||7860)'
fi

# A site that is restarting, or has a moment's trouble, answers with a 5xx or not at all: asked again for about two
# minutes. A refused key (401) is final.
answer="$(curl -fsS --retry 8 --retry-delay 15 --retry-connrefused -X POST "$app/api/worker/own-cloud-link" \
	-H "authorization: Bearer $AE_API_KEY" \
	-H "content-type: application/json" \
	--data "{\"host\":\"$host\"$control}")" || {
	echo "[own-cloud] linking failed: $app refused AE_API_KEY or could not be reached" >&2
	# Keep the port answering so the host shows why, instead of a crash (as for a missing key above).
	exec node -e 'require("http").createServer((q,s)=>{s.writeHead(503);s.end(process.env.AE_APP_URL+" did not accept this machine. If your Action Editor site has another address, set it as the variable AE_APP_URL. Then make a new API key on your site, set it as the secret AE_API_KEY, and restart.\n")}).listen(process.env.PORT||7860)'
}

field() {
	printf '%s' "$answer" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{const v=JSON.parse(s)[process.argv[1]];if(!v)process.exit(1);process.stdout.write(String(v))})' "$1"
}

WORKER_INSTANCE_ID="$(field instanceId)"
SALAD_CONTROL_TOKEN="$(field controlToken)"
WORKER_APP_BASE_URL="$(field appBaseUrl)"
export WORKER_INSTANCE_ID SALAD_CONTROL_TOKEN WORKER_APP_BASE_URL
unset AE_API_KEY

echo "[own-cloud] linked as $WORKER_INSTANCE_ID"
cd "${WORKER_IMAGE_ROOT:-/app}"

# The control page (Hugging Face sign-in, owner only) takes the public port and
# passes every other request to the worker, which listens one port up. The page
# restarts on its own if it stops; the worker is this script's main process.
public_port="${PORT:-7860}"
worker_port="${AE_WORKER_PORT:-7861}"
(
	while :; do
		PORT="$public_port" AE_SPACE_FRONT=1 AE_FRONT_UPSTREAM="http://127.0.0.1:$worker_port" node /app/node-direct.mjs
		echo "[own-cloud] control page stopped; starting it again" >&2
		sleep 2
	done
) &
PORT="$worker_port" exec node src/boot.mjs
