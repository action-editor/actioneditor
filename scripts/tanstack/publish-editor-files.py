#!/usr/bin/env python3
"""
Publishes the editor's heavy files (scripts/tanstack/remote-assets.json) to
the public Hugging Face dataset actioneditor/editor-files, the source an
install's /setup page copies them from into its own storage
(src/routes/api/setup/assets.ts, DEFAULT_SOURCE).

Every file is read from public/ and checked against the manifest's SHA-256
first; nothing that differs is published. The repo also gets the manifest,
a README, the licence notices (THIRD-PARTY-LICENSES.txt, the FFmpeg licence
texts) and FFmpeg's build recipe, which the LGPL asks to travel with the
WebAssembly build. Files gone from the manifest are removed from the repo.

    python3 -m venv /tmp/hf && /tmp/hf/bin/pip install huggingface_hub
    /tmp/hf/bin/python scripts/tanstack/publish-editor-files.py

Needs a write token for the actioneditor account (`hf auth login`, or
HF_TOKEN). Run it after scripts/tanstack/ai-studio-export.mjs changes the
manifest, before pushing the export.
"""

import hashlib
import json
import os
import shutil
import sys
import tempfile

from huggingface_hub import HfApi

REPO = "actioneditor/editor-files"
ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
MANIFEST = os.path.join(ROOT, "scripts/tanstack/remote-assets.json")

README = """---
license: other
license_name: mixed-open-licences
license_link: https://huggingface.co/datasets/actioneditor/editor-files/blob/main/THIRD-PARTY-LICENSES.txt
pretty_name: Action Editor editor files
tags:
- action-editor
---

# Action Editor: editor files

The heavy files Action Editor's in-browser video editor loads at run time
(video tools, AI runtimes, PDF fonts, avatars, previews), too big for a site's
build. A self-hosted install on HighLevel AI Studio copies them from here into
its own storage on its `/setup` page, checking each file against the SHA-256 in
`manifest.json`.

{count} files, {mb} MB. Paths are as the editor requests them under its asset
address.

## Licences

Every file is open source or open content; each one's source and licence is in
`THIRD-PARTY-LICENSES.txt`. Among them:

- pdf.js assets, MediaPipe, transformers.js, sherpa-onnx, misaki: Apache-2.0
- onnxruntime-web, wllama, HeadTTS: MIT
- 100Avatars VRM avatars: CC0-1.0
- mecab-ipadic dictionary: NAIST-2003
- mediabunny: MPL-2.0
- FFmpeg compiled to WebAssembly (`lib/ffmpeg*`): LGPL-2.1-or-later, built
  without GPL or non-free parts. The licence texts are in `licenses/` and the
  complete build recipe, with every library pinned, is in
  `sources/ffmpeg-wasm-lgpl/`. The cores are separate files, so you can swap in
  your own build.
- Graphic previews, whiteboard hands and the app's own workers: MIT, Action
  Editor's own work.
"""


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def main():
    manifest = json.load(open(MANIFEST))
    files = manifest["files"]
    bad = []
    for f in files:
        src = os.path.join(ROOT, "public", f["path"])
        if not os.path.isfile(src) or sha256(src) != f["sha256"]:
            bad.append(f["path"])
    if bad:
        sys.exit(f"Not published: {len(bad)} file(s) missing or different from the manifest, e.g. {bad[:3]}")

    stage = tempfile.mkdtemp(prefix="editor-files-")
    try:
        for f in files:
            dest = os.path.join(stage, f["path"])
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            shutil.copy2(os.path.join(ROOT, "public", f["path"]), dest)
        shutil.copy2(MANIFEST, os.path.join(stage, "manifest.json"))
        shutil.copy2(os.path.join(ROOT, "THIRD-PARTY-LICENSES.txt"), os.path.join(stage, "THIRD-PARTY-LICENSES.txt"))
        shutil.copytree(os.path.join(ROOT, "third-party/licenses/vendored/ffmpeg-wasm-lgpl"), os.path.join(stage, "licenses/ffmpeg-wasm-lgpl"))
        shutil.copy2(os.path.join(ROOT, "third-party/licenses/texts/LGPL-2.1.txt"), os.path.join(stage, "licenses/LGPL-2.1.txt"))
        shutil.copytree(os.path.join(ROOT, "scripts/ffmpeg-wasm-lgpl"), os.path.join(stage, "sources/ffmpeg-wasm-lgpl"))
        mb = sum(f["size"] for f in files) / 1048576
        with open(os.path.join(stage, "README.md"), "w") as out:
            out.write(README.format(count=len(files), mb=f"{mb:.1f}"))

        api = HfApi()
        api.create_repo(REPO, repo_type="dataset", private=False, exist_ok=True)
        info = api.upload_folder(
            repo_id=REPO,
            repo_type="dataset",
            folder_path=stage,
            commit_message=f"Editor files: {len(files)} files ({mb:.1f} MB)",
            delete_patterns=["**"],
        )
        print(f"Published {len(files)} files to https://huggingface.co/datasets/{REPO} ({info.oid if hasattr(info, 'oid') else info})")
    finally:
        shutil.rmtree(stage, ignore_errors=True)


if __name__ == "__main__":
    main()
