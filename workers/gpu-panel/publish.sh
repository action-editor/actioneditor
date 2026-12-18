#!/bin/bash
# Publish check. Lightning copies the studio disk. Private files stay on this
# machine and are listed in .lightningignore, so the next studio creates its own.
set -euo pipefail
STUDIO="${HOME:-/teamspace/studios/this_studio}"
ROOT="$(cd "$(dirname "$0")" && pwd)"
IGNORE="$STUDIO/.lightningignore"
LIST="$ROOT/template-private.txt"
touch "$IGNORE"
if [[ -f "$LIST" ]]; then
  while IFS= read -r entry; do
    [[ -z "$entry" || "$entry" == \#* ]] && continue
    if ! grep -qxF "$entry" "$IGNORE"; then
      printf '%s\n' "$entry" >>"$IGNORE"
    fi
  done <"$LIST"
fi
if grep -n -E 'SALAD_CONTROL_TOKEN=|sk-|lt-' "$ROOT"/*.mjs "$ROOT"/*.html "$ROOT"/*.sh "$ROOT"/*.txt 2>/dev/null; then
  echo "Template tree contains a secret-shaped line." >&2
  exit 1
fi
echo "Private files stay on this machine and are left out of the template."
echo "The next studio creates a new panel password. Publish from Lightning."
