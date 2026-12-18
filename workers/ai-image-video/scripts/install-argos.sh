#!/bin/bash
# LEGACY. No image installs Argos any more: boxes translate with the app's
# browser models (scripts/install-translate.sh, src/translate-box.mjs). This
# file and translate-script.py stay for boxes on an image built before the
# switch, whose load-after-boot.sh (from the runtime pack) still calls this
# when install-translate.sh is not on the image. Delete both once no such box
# is left.
# Kokoro languages, into and out of English. Same packs as the Lightning studio.
# translate-script.py pivots a non-English pair through English. No API key.
# The Comfy image runs this on first boot. The browser-editor and
# browser-editor-vision images bake the same packs into one directory.
# A later repair only downloads packs that are not already installed.
set -euo pipefail

# Both editor images read this path. The .pth below sets it for the worker's
# python3 child when an older image did not bake the variable.
export ARGOS_PACKAGES_DIR="${ARGOS_PACKAGES_DIR:-/opt/argos-translate/packages}"
export ARGOS_DEVICE_TYPE="${ARGOS_DEVICE_TYPE:-cpu}"
export ARGOS_COMPUTE_TYPE="${ARGOS_COMPUTE_TYPE:-float32}"
mkdir -p "$ARGOS_PACKAGES_DIR"

# faster-whisper already picked a ctranslate2. Argos will move it if we let it,
# and the viseme aligner then fails to load.
CT=""
if python3 -c "import ctranslate2" >/dev/null 2>&1; then
	CT="$(python3 -c "import ctranslate2; print(ctranslate2.__version__)")"
fi

# Pinned to 1.10.0: 1.11 makes MiniSBD (AGPL-3.0) a hard dependency and
# imports it on every run, whatever splitter is chosen. 1.10.0 splits with
# spaCy or Stanza only. stanza==1.10.1 is a hard dep and pulls current CUDA
# torch (cuDNN, NCCL, cuBLAS, and the rest), a few gigabytes that overflowed
# the browser-editor image export, so a stub satisfies `import stanza` in
# argostranslate/sbd.py and sentences are split by spaCy (ARGOS_CHUNK_TYPE=SPACY).
python3 -m pip install --break-system-packages --no-cache-dir --no-deps "argostranslate==1.10.0"
if [ -n "$CT" ]; then
	CT2="ctranslate2==${CT}"
else
	CT2="ctranslate2>=4.0,<5"
fi
python3 -m pip install --break-system-packages --no-cache-dir \
	"$CT2" \
	"sentencepiece>=0.2.0,<0.3" \
	"sacremoses>=0.0.53,<0.2" \
	packaging \
	spacy

python3 - <<'PY'
import sysconfig
from pathlib import Path

pure = Path(sysconfig.get_path("purelib"))
# The language packs ship a Stanza tokenizer. Installing stanza pulls CUDA
# torch, so the import is a stub and sentence splits go through spaCy.
if not (pure / "stanza").exists() and not (pure / "stanza.py").exists():
    (pure / "stanza.py").write_text(
        '"""Import stub. Argos sentence splits use spaCy, not Stanza or torch."""\n'
    )
# .pth runs at interpreter startup, so the worker's python3 child sees it
# without a restart. CTranslate2 "auto" quantizes these packs to int8, and the
# Spanish-to-English model then repeats one token. float32 stays on CPU.
lines = [
    'import os; os.environ.setdefault("ARGOS_PACKAGES_DIR", "/opt/argos-translate/packages")',
    'import os; os.environ.setdefault("ARGOS_DEVICE_TYPE", "cpu")',
    'import os; os.environ.setdefault("ARGOS_COMPUTE_TYPE", "float32")',
    'import os; os.environ.setdefault("ARGOS_CHUNK_TYPE", "SPACY")',
]
(pure / "argos-chunk.pth").write_text("\n".join(lines) + "\n")
PY

# Argos's spaCy mode loads its multilingual model from its cache, downloading
# xx_sent_ud_sm on first import when the cache is empty. That model is trained
# on Universal Dependencies treebanks under CC BY-SA 3.0 (share-alike), and it
# splits Hindi worse than the rule-based sentencizer alone (Japanese and
# Chinese come out the same either way). So the cache holds a blank
# multilingual pipeline instead: Argos adds spaCy's rule-based "sentencizer"
# (MIT, no model data) to it. "senter/model" is the file Argos checks for.
python3 - <<'PY'
import spacy
from argostranslate import settings

cache = settings.cache_dir / "spacy"
cache.mkdir(parents=True, exist_ok=True)
spacy.blank("xx").to_disk(cache)
(cache / "senter").mkdir(exist_ok=True)
(cache / "senter" / "model").write_text("blank xx pipeline; see install-argos.sh\n")
print(f"[argos] spaCy sentencizer cache at {cache}", flush=True)
PY

python3 - <<'PY'
import argostranslate.package

argostranslate.package.update_package_index()
available = argostranslate.package.get_available_packages()
installed = {(p.from_code, p.to_code) for p in argostranslate.package.get_installed_packages()}
need = []
for code in ("es", "fr", "it", "pt", "ja", "zh", "hi"):
    need.append(("en", code))
    need.append((code, "en"))
for pkg in available:
    pair = (pkg.from_code, pkg.to_code)
    if pair in need and pair not in installed:
        print(f"[argos] install {pair[0]}->{pair[1]}", flush=True)
        argostranslate.package.install_from_path(pkg.download())
        installed.add(pair)
missing = [f"{a}->{b}" for a, b in need if (a, b) not in installed]
if missing:
    raise SystemExit("[argos] missing packs: " + ", ".join(missing))
print("[argos] ready", flush=True)
PY
