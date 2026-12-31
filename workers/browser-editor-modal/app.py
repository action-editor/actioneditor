"""
A user's own Modal app running the Action Editor browser-editor image for
that user's jobs only (lib/fleet/own-cloud.ts in the Action Editor repo).

It uses the published image as it is (the space variant: non-root safe, CPU
switches on). Nothing here is part of any other build.

Setup, once, on a computer:
    pip install modal
    modal token new
    modal secret create action-editor AE_APP_URL=<https address of your Action Editor site> AE_API_KEY=<an API key of that site> WAKE_SECRET=<any long random text>
    modal deploy app.py              # CPU (default)
    AE_GPU=L4 modal deploy app.py    # a GPU, once Stage 0 has shown WebGPU works on Modal

Without AE_APP_URL the worker sends the key to the site the image was built for, the Action Editor project's own.

Then paste the printed `wake` address and your WAKE_SECRET in Action Editor →
Settings → Your own cloud machine. Action Editor calls `wake` when a job of
yours is waiting; the worker exits after AE_IDLE_MINUTES (default 15) with
nothing to do, so Modal bills only while it works.
"""

import hmac
import os
import subprocess
import time

import modal

IMAGE = os.environ.get(
    "AE_IMAGE",
    "ghcr.io/action-editor/action-editor-browser-editor-space:browser-editor-space",
)
GPU = os.environ.get("AE_GPU") or None
IDLE_MINUTES = int(os.environ.get("AE_IDLE_MINUTES", "15"))

worker_image = modal.Image.from_registry(IMAGE, add_python="3.11").env(
    {
        "OWN_CLOUD_HOST": "modal",
        "PORT": "7860",
        "WORKER_IDLE_EXIT_MS": str(max(5, IDLE_MINUTES) * 60_000),
        **(
            {
                # GPU mode: the same switches as a Clore editor box.
                "WORKER_GPU": "1",
                "REQUIRE_GPU_HARDWARE": "1",
                "WORKER_CPU_EDITOR": "0",
                "WORKER_LLM_TIER": "",
            }
            if GPU
            else {}
        ),
    }
)
wake_image = modal.Image.debian_slim().pip_install("fastapi[standard]")

app = modal.App("action-editor-worker")
secret = modal.Secret.from_name("action-editor")
state = modal.Dict.from_name("action-editor-worker-state", create_if_missing=True)

# A worker that has not checked in for this long is taken as gone.
STALE_S = 120


@app.function(
    image=worker_image,
    secrets=[secret],
    gpu=GPU,
    cpu=4.0,
    memory=16384,
    timeout=24 * 3600,
    max_containers=1,
)
def run_worker() -> int:
    state["running_since"] = time.time()
    env = dict(os.environ)
    proc = subprocess.Popen(["/usr/local/bin/own-cloud-entry.sh"], env=env)
    try:
        while proc.poll() is None:
            state["seen_at"] = time.time()
            time.sleep(30)
    finally:
        state.pop("running_since", None)
        state.pop("seen_at", None)
    return proc.returncode or 0


@app.function(image=wake_image, secrets=[secret])
@modal.asgi_app()
def wake():
    from fastapi import FastAPI, Header, HTTPException

    web = FastAPI()

    @web.post("/")
    def wake_worker(x_wake_secret: str | None = Header(default=None)):
        expected = os.environ.get("WAKE_SECRET") or ""
        # Constant-time; an unset WAKE_SECRET refuses every call.
        if not x_wake_secret or not expected or not hmac.compare_digest(
            x_wake_secret.encode("utf-8"), expected.encode("utf-8")
        ):
            raise HTTPException(status_code=401, detail="bad wake secret")
        seen = state.get("seen_at")
        if seen and time.time() - float(seen) < STALE_S:
            return {"started": False, "running": True}
        run_worker.spawn()
        return {"started": True}

    return web
