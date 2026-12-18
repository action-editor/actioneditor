#!/usr/bin/env python3
"""First-boot model download for the AWS "Fast Start" image.

The image ships without its model weights. This fetches them from our S3 bucket in
the instance's region, through short-lived signed links that aws/model-links hands
out after checking the instance's AWS-signed identity document. The panel
(workers/gpu-panel/model-download.mjs) reads .status.json and asks for the groups
its queued jobs need in .wanted.json; those download first. While a job runs the
panel keeps .busy.json fresh and the download waits (see wait_while_held).

Standard library only: it runs on the host, before and beside the panel container.
"""

import hashlib
import json
import os
import shutil
import sys
import threading
import time
import urllib.error
import urllib.request

ROOT = os.environ.get("EC_MODELS_DIR", "/var/lib/ec-models")
MANIFEST = os.environ.get("EC_MODELS_MANIFEST", "/opt/ec-panel/models-manifest.json")
CONFIG = os.environ.get("EC_MODELS_CONFIG", "/opt/ec-panel/models-s3.json")
IMDS = os.environ.get("EC_IMDS", "http://169.254.169.254")
CHUNK = int(os.environ.get("EC_MODELS_CHUNK", str(64 << 20)))
WORKERS = int(os.environ.get("EC_MODELS_WORKERS", "8"))
GROUP_ORDER = ["image", "edit", "cutout", "voice", "mesh", "video", "talking", "t2v", "edit-2511", "video-5b", "other"]
SPARE_BYTES = 2 << 30
# The instance's EBS link is shared: on a g6.2xlarge about 640 MB/s, and the download
# alone writes 300-450 MB/s. A first image took 377 s with the download running and
# 135 s on a quiet disk (2026-11-28), so the download waits while the panel runs a job
# (whose own models are already in), at most HOLD_MAX seconds per job.
HOLD_FILE = os.path.join(ROOT, ".busy.json")
HOLD_FRESH = 60
HOLD_MAX = int(os.environ.get("EC_MODELS_HOLD_MAX", "900"))


class Fatal(Exception):
    """A problem a retry will not fix: shown to the owner, the service stops."""


def read_json(path, default=None):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def write_json(path, data):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(data, f)
    os.replace(tmp, path)


def imds(path, token=None, method="GET", headers=None):
    req = urllib.request.Request(IMDS + path, method=method, headers=headers or {})
    if token:
        req.add_header("X-aws-ec2-metadata-token", token)
    with urllib.request.urlopen(req, timeout=5) as r:
        return r.read().decode()


def identity():
    token = imds("/latest/api/token", method="PUT", headers={"X-aws-ec2-metadata-token-ttl-seconds": "300"})
    return imds("/latest/dynamic/instance-identity/document", token), imds("/latest/dynamic/instance-identity/signature", token)


def get_links(config, manifest, paths):
    document, signature = identity()
    body = json.dumps({"document": document, "signature": signature, "version": manifest["version"], "paths": paths}).encode()
    req = urllib.request.Request(config["linkUrl"], data=body, method="POST", headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=30) as r:
            out = json.loads(r.read().decode())
    except urllib.error.HTTPError as err:
        detail = err.read().decode(errors="replace")[:300]
        if err.code in (401, 403):
            raise Fatal(f"the model service did not accept this machine ({detail})")
        raise RuntimeError(f"model service HTTP {err.code}: {detail}")
    return out


class Status:
    def __init__(self, manifest):
        self.lock = threading.Lock()
        self.data = {
            "state": "starting",
            "version": manifest["version"],
            "totalBytes": manifest["totalBytes"],
            "doneBytes": 0,
            "groups": {},
            "current": None,
            "error": None,
            "region": None,
            "startedAt": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        }
        self.last = 0

    def update(self, force=False, **kw):
        with self.lock:
            self.data.update(kw)
            now = time.time()
            if force or now - self.last > 2:
                self.last = now
                write_json(os.path.join(ROOT, ".status.json"), self.data)

    def add(self, n):
        with self.lock:
            self.data["doneBytes"] += n
        self.update()


class Hold:
    """Waits while the panel's .busy.json is fresh, up to HOLD_MAX per job id."""

    def __init__(self, status, path=HOLD_FILE, now=time.time, sleep=time.sleep):
        self.status, self.path, self.now, self.sleep = status, path, now, sleep
        self.lock = threading.Lock()
        self.job = None
        self.since = None

    def held(self):
        try:
            age = self.now() - os.stat(self.path).st_mtime
            job = (read_json(self.path, {}) or {}).get("jobId")
        except OSError:
            age, job = None, None
        with self.lock:
            if age is None or age > HOLD_FRESH or not job:
                self.job = self.since = None
                return False
            if job != self.job:
                self.job, self.since = job, self.now()
            return self.now() - self.since < HOLD_MAX

    def wait(self):
        if not self.held():
            return
        self.status.update(force=True, held=True)
        while self.held():
            self.sleep(2)
        self.status.update(force=True, held=False)


def fetch_range(url, start, end):
    req = urllib.request.Request(url, headers={"Range": f"bytes={start}-{end}"})
    with urllib.request.urlopen(req, timeout=120) as r:
        data = r.read()
    if len(data) != end - start + 1:
        raise RuntimeError(f"short read {len(data)} of {end - start + 1}")
    return data


def download(entry, url_for, status, hold=None):
    """One file: ranged GETs in parallel, hashed and written in order, then renamed into place.

    Workers only take a piece inside a window just ahead of the writer, so the piece
    the writer waits for always has room (a fixed-size buffer filled with later pieces
    once deadlocked here) and memory stays near WINDOW pieces.
    """
    dest = os.path.join(ROOT, entry["path"])
    part = dest + ".part"
    os.makedirs(os.path.dirname(dest), exist_ok=True)
    size = entry["size"]
    ranges = [(o, min(o + CHUNK, size) - 1) for o in range(0, size, CHUNK)]
    window = WORKERS * 2
    results = {}
    cond = threading.Condition()
    state = {"take": 0, "write": 0}
    errors = []

    def worker():
        while True:
            with cond:
                while not errors and state["take"] < len(ranges) and state["take"] >= state["write"] + window:
                    cond.wait(1)
                if errors or state["take"] >= len(ranges):
                    return
                i = state["take"]
                state["take"] += 1
            if hold:
                hold.wait()
            a, b = ranges[i]
            data = None
            for attempt in range(6):
                try:
                    data = fetch_range(url_for(entry["path"]), a, b)
                    break
                except urllib.error.HTTPError as err:
                    if err.code == 403:
                        try:
                            url_for(entry["path"], refresh=True)
                        except Exception:
                            pass
                    last = err
                except Exception as err:  # network: retry with backoff
                    last = err
                time.sleep(min(30, 2 ** attempt))
            with cond:
                if data is None:
                    errors.append(last)
                else:
                    results[i] = data
                cond.notify_all()
                if data is None:
                    return

    threads = [threading.Thread(target=worker, daemon=True) for _ in range(min(WORKERS, max(1, len(ranges))))]
    for t in threads:
        t.start()
    digest = hashlib.sha256()
    fd = os.open(part, os.O_CREAT | os.O_TRUNC | os.O_WRONLY, 0o644)
    written = 0
    try:
        for i in range(len(ranges)):
            with cond:
                while i not in results and not errors:
                    cond.wait(1)
                if errors:
                    raise RuntimeError(f"{entry['path']}: {errors[0]}")
                data = results.pop(i)
            digest.update(data)
            os.write(fd, data)
            written += len(data)
            status.add(len(data))
            with cond:
                state["write"] = i + 1
                cond.notify_all()
        os.fsync(fd)
    except Exception:
        status.add(-written)
        raise
    finally:
        os.close(fd)
        with cond:
            if len(errors) == 0 and state["write"] < len(ranges):
                errors.append(RuntimeError("stopped"))
            cond.notify_all()
        for t in threads:
            t.join(timeout=1)
    if digest.hexdigest() != entry["sha256"]:
        os.unlink(part)
        status.add(-size)
        raise RuntimeError(f"{entry['path']}: checksum does not match")
    os.replace(part, dest)


def main():
    config = read_json(CONFIG)
    manifest = read_json(MANIFEST)
    if not config or not manifest:
        print("no models-s3.json or manifest: nothing to download", file=sys.stderr)
        return 0
    os.makedirs(ROOT, exist_ok=True)
    write_json(os.path.join(ROOT, ".manifest.json"), manifest)
    done_path = os.path.join(ROOT, ".done.json")
    done = set(read_json(done_path, []) or [])
    files = manifest["files"]
    status = Status(manifest)
    hold = Hold(status)
    groups = sorted({f["group"] for f in files}, key=lambda g: GROUP_ORDER.index(g) if g in GROUP_ORDER else 99)

    def group_state():
        out = {}
        for g in groups:
            out[g] = "done" if all(f["path"] in done for f in files if f["group"] == g) else "waiting"
        return out

    status.data["doneBytes"] = sum(f["size"] for f in files if f["path"] in done)
    if len(done) == len(files):
        status.update(force=True, state="done", groups=group_state())
        return 0

    need = sum(f["size"] for f in files if f["path"] not in done)
    free = shutil.disk_usage(ROOT).free
    if free < need + SPARE_BYTES:
        gb = lambda n: round(n / 1e9)
        status.update(force=True, state="error", groups=group_state(),
                      error=f"The disk is too small for the models: {gb(need)} GB to download, {gb(free)} GB free. Launch with a larger root volume (200 GB covers every model).")
        return 2

    for link in manifest.get("links", []):
        path = os.path.join(ROOT, link["path"])
        os.makedirs(os.path.dirname(path), exist_ok=True)
        if not os.path.islink(path):
            if os.path.exists(path):
                os.unlink(path)
            os.symlink(link["link"], path)

    links = {"urls": {}, "at": 0}
    links_lock = threading.Lock()

    def url_for(path, refresh=False):
        """The signed link for a file; new links when asked, after 3 hours, or when one is missing."""
        with links_lock:
            if refresh or time.time() - links["at"] > 3 * 3600 or path not in links["urls"]:
                refresh_links()
            return links["urls"][path]

    def refresh_links():
        out = get_links(config, manifest, [f["path"] for f in files if f["path"] not in done])
        links["urls"] = out.get("urls", {})
        links["at"] = time.time()
        status.update(force=True, region=out.get("region"))

    attempts = 0
    while True:
        try:
            with links_lock:
                refresh_links()
            while True:
                wanted = (read_json(os.path.join(ROOT, ".wanted.json"), {}) or {}).get("groups", [])
                order = [g for g in wanted if g in groups] + [g for g in groups if g not in wanted]
                pending = [f for g in order for f in files if f["group"] == g and f["path"] not in done]
                if not pending:
                    break
                entry = pending[0]
                status.update(force=True, state="downloading", current=entry["path"], groups=group_state(), error=None)
                download(entry, url_for, status, hold)
                done.add(entry["path"])
                write_json(done_path, sorted(done))
                status.update(force=True, groups=group_state())
            status.update(force=True, state="done", current=None, groups=group_state())
            return 0
        except Fatal as err:
            status.update(force=True, state="error", error=str(err), groups=group_state())
            return 2
        except Exception as err:
            attempts += 1
            status.update(force=True, state="retrying", error=f"{err} (retrying)", groups=group_state())
            time.sleep(min(300, 10 * attempts))


if __name__ == "__main__":
    sys.exit(main())
