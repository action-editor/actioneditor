"""Blender on this Space's CPU, for rooms and object bakes.

Blender needs no GPU here: the two scripts (set-cuboid.py, object-bake.py, the same files as
workers/ai-image-video/scripts) build geometry, map photos and export a GLB with no rendering. So a
room or a bake costs the caller no ZeroGPU minutes. The wall photo edits that make a room look right
are ordinary `edit` jobs on this Space, sent by whoever drives the room before it asks for Blender.

Blender 4.2.9 (the GPU boxes' version) is downloaded once, in the background, when the Space starts;
a job that comes first waits for it. Each run is its own process with factory settings, its user
config in a scratch folder, and a deadline. At most two run at once: everyone shares this CPU.

Blender is GPL-3.0 and runs here as a separate program. Its source: https://download.blender.org/source/
"""

from __future__ import annotations

import logging
import os
import shutil
import subprocess
import tarfile
import tempfile
import threading
import time
import urllib.request

log = logging.getLogger("studio.blender")

VERSION = "4.2.9"
URL = f"https://download.blender.org/release/Blender4.2/blender-{VERSION}-linux-x64.tar.xz"
HERE = os.path.dirname(os.path.abspath(__file__))
HOME = os.path.join(HERE, "blender")
BIN = os.path.join(HOME, "blender")
ROOM_SCRIPT = os.path.join(HERE, "set-cuboid.py")
BAKE_SCRIPT = os.path.join(HERE, "object-bake.py")
DEADLINE_S = 5 * 60  # the boxes give a room 5 minutes (set-cuboid.mjs)
AT_ONCE = threading.BoundedSemaphore(2)
WAIT_FOR_DOWNLOAD_S = 15 * 60

STATE = {"ready": False, "error": None, "seconds": None}
_READY = threading.Event()


def _download():
    t = time.time()
    try:
        if not os.access(BIN, os.X_OK):
            part = HOME + ".part"
            shutil.rmtree(part, ignore_errors=True)
            os.makedirs(part)
            req = urllib.request.Request(URL, headers={"User-Agent": "action-editor-studio"})
            with urllib.request.urlopen(req, timeout=120) as r, tarfile.open(fileobj=r, mode="r|xz") as tar:
                for member in tar:
                    # The archive's one top folder (blender-4.2.9-linux-x64/) is dropped.
                    parts = member.name.split("/", 1)
                    if len(parts) < 2 or not parts[1] or ".." in parts[1].split("/"):
                        continue
                    member.name = parts[1]
                    tar.extract(member, part, filter="tar")
            shutil.rmtree(HOME, ignore_errors=True)
            os.rename(part, HOME)
        out = subprocess.run([BIN, "--version"], capture_output=True, text=True, timeout=120)
        if out.returncode != 0:
            raise RuntimeError((out.stderr or out.stdout).strip()[-400:] or f"blender --version exited {out.returncode}")
        STATE.update(ready=True, error=None)
        log.info("blender ready: %s", out.stdout.splitlines()[0] if out.stdout else VERSION)
    except Exception as err:  # noqa: BLE001
        STATE["error"] = f"{type(err).__name__}: {str(err)[-400:]}"
        log.error("blender download failed: %s", STATE["error"])
    finally:
        STATE["seconds"] = round(time.time() - t, 1)
        _READY.set()


def start_download():
    """Called once when the Space starts; returns at once."""
    threading.Thread(target=_download, name="blender-download", daemon=True).start()


def wait_ready(timeout_s=WAIT_FOR_DOWNLOAD_S):
    """Raises when Blender is not ready: still downloading past the timeout, or the download failed."""
    if not _READY.wait(timeout_s):
        raise RuntimeError("Blender is still downloading on this Space. Try again in a few minutes.")
    if not STATE["ready"]:
        raise RuntimeError(f"Blender could not be set up on this Space: {STATE['error']}")


def run(script, spec_path, out_path, deadline_s=DEADLINE_S):
    """One `blender --background` run of a locked script; raises with Blender's own error on failure."""
    wait_ready()
    with AT_ONCE:
        home = tempfile.mkdtemp(prefix="blender-home-")
        try:
            env = {**os.environ, "BLENDER_USER_CONFIG": home, "BLENDER_USER_SCRIPTS": os.path.join(home, "scripts"),
                   "CUDA_VISIBLE_DEVICES": ""}
            args = [BIN, "--factory-startup", "--background", "--python-exit-code", "1", "--python", script,
                    "--", "--spec", spec_path, "--out", out_path]
            try:
                done = subprocess.run(args, capture_output=True, text=True, timeout=deadline_s, env=env)
            except subprocess.TimeoutExpired as err:
                raise RuntimeError(f"Blender took longer than {deadline_s // 60} minutes and was stopped.") from err
            if done.returncode != 0:
                raise RuntimeError((done.stderr or done.stdout).strip()[-600:] or f"blender exited {done.returncode}")
            if not os.path.isfile(out_path) or os.path.getsize(out_path) == 0:
                raise RuntimeError("Blender made no GLB.")
        finally:
            shutil.rmtree(home, ignore_errors=True)
