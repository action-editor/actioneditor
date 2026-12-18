#!/bin/bash
# Print a Python 3.11 executable, for the venvs that cannot
# share Comfy's 3.12 + Torch 2.6. Installs uv if needed.
set -euo pipefail
write_path() {
  mkdir -p /opt
  printf '%s\n' "$1" > /opt/python311-path
  echo "$1"
}

if [ -f /opt/python311-path ]; then
  p=$(cat /opt/python311-path)
  if [ -x "$p" ] && "$p" -c 'import sys; raise SystemExit(0 if sys.version_info[:2]==(3,11) else 1)' 2>/dev/null; then
    write_path "$p"
    exit 0
  fi
fi

for c in \
  "${PYTHON311:-}" \
  python3.11 \
  /usr/bin/python3.11 \
  /root/.local/share/uv/python/cpython-3.11.16-linux-x86_64-gnu/bin/python3.11
do
  if [ -n "$c" ] && command -v "$c" >/dev/null 2>&1; then
    if "$c" -c 'import sys; raise SystemExit(0 if sys.version_info[:2]==(3,11) else 1)' 2>/dev/null; then
      write_path "$(command -v "$c" 2>/dev/null || echo "$c")"
      exit 0
    fi
  fi
  if [ -n "$c" ] && [ -x "$c" ]; then
    if "$c" -c 'import sys; raise SystemExit(0 if sys.version_info[:2]==(3,11) else 1)' 2>/dev/null; then
      write_path "$c"
      exit 0
    fi
  fi
done

found=$(find /root/.local/share/uv/python /opt -name python3.11 -type f 2>/dev/null | head -1 || true)
if [ -n "$found" ] && [ -x "$found" ]; then
  write_path "$found"
  exit 0
fi

export PATH="${HOME}/.local/bin:${PATH}"
if ! command -v uv >/dev/null 2>&1; then
  curl -LsSf https://astral.sh/uv/install.sh | sh
  export PATH="${HOME}/.local/bin:${PATH}"
fi
command -v uv >/dev/null 2>&1 || { echo "[python311] uv install failed" >&2; exit 1; }
uv python install 3.11
p=$(uv python find 3.11)
[ -x "$p" ] || { echo "[python311] uv python find 3.11 failed" >&2; exit 1; }
"$p" -c 'import sys; raise SystemExit(0 if sys.version_info[:2]==(3,11) else 1)'
write_path "$p"
