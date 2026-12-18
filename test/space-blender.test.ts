/**
 * Blender on the Studio Space (workers/zerogpu-studio/blender.py):
 * the scripts are the boxes' own, the kinds run on the CPU, and blender.py's download, run, failure
 * and deadline work (against a stand-in Blender in a local archive: the real one is Linux only).
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

const SPACE = "workers/zerogpu-studio";
const read = (p: string) => fs.readFileSync(p, "utf8");

test("the Space's Blender scripts are the GPU boxes' own, byte for byte", () => {
	for (const name of ["set-cuboid.py", "object-bake.py"]) {
		assert.equal(read(`${SPACE}/${name}`), read(`workers/ai-image-video/scripts/${name}`), `${name} differs from the box's copy`);
	}
});

test("room and object_bake are API kinds that run on the CPU", () => {
	const app = read(`${SPACE}/app.py`);
	assert.match(app, /CPU_KINDS = \{"upscale", "room", "object_bake"\}/);
	assert.match(app, /if kind == "room":\s*return make_room\(p\.get\("room"\), run\)/);
	assert.match(app, /if kind == "object_bake":\s*return bake_object\(_fetch_for\(run, p\.get\("source"\), "model"\), p\.get\("ops"\), run\)/);
	assert.match(app, /BLENDER\.start_download\(\)/);
	// A Blender job makes no GPU call: it must not go through run.gpu.
	const room = app.slice(app.indexOf("def make_room("), app.indexOf("def bake_object("));
	assert.doesNotMatch(room, /run\.gpu/);
	// The API doc lists both, with format() braces doubled.
	assert.match(app, /\| `room` \| `room`: `sizeMeters` \{\{x, y, z\}\}/);
	assert.match(app, /\| `object_bake` \|/);
	assert.match(read(`${SPACE}/packages.txt`), /libxi6/);
	// The same Blender as the boxes.
	assert.match(read(`${SPACE}/blender.py`), /VERSION = "4\.2\.9"/);
	assert.match(read("workers/ai-image-video/scripts/install-comfy.sh"), /blender-4\.2\.9-linux-x64\.tar\.xz/);
});

const HARNESS = String.raw`
import importlib.util, io, json, os, sys, tarfile, time
space, work = sys.argv[1], sys.argv[2]
spec = importlib.util.spec_from_file_location("blender", os.path.join(space, "blender.py"))
B = importlib.util.module_from_spec(spec); spec.loader.exec_module(B)

fake = """#!/bin/sh
if [ "$1" = "--version" ]; then echo "Blender 4.2.9"; exit 0; fi
out=""; specf=""
while [ $# -gt 0 ]; do
  case "$1" in --out) out="$2"; shift;; --spec) specf="$2"; shift;; esac; shift
done
if grep -q fail "$specf"; then echo "bpy error: bad room" >&2; exit 1; fi
if grep -q slow "$specf"; then sleep 5; fi
printf 'glTF' > "$out"
"""
archive = os.path.join(work, "blender.tar.xz")
with tarfile.open(archive, "w:xz") as tar:
    data = fake.encode()
    info = tarfile.TarInfo("blender-4.2.9-linux-x64/blender"); info.size = len(data); info.mode = 0o755
    tar.addfile(info, io.BytesIO(data))
    evil = tarfile.TarInfo("blender-4.2.9-linux-x64/../../escaped"); evil.size = 1
    tar.addfile(evil, io.BytesIO(b"x"))

B.URL = "file://" + archive
B.HOME = os.path.join(work, "blender")
B.BIN = os.path.join(B.HOME, "blender")
B.start_download()
B.wait_ready(60)
assert B.STATE["ready"], B.STATE
assert not os.path.exists(os.path.join(work, "..", "escaped")), "a path out of the archive was written"

def job(body, deadline=30):
    s = os.path.join(work, "spec.json"); o = os.path.join(work, "out.glb")
    if os.path.exists(o): os.remove(o)
    open(s, "w").write(json.dumps(body))
    B.run("script.py", s, o, deadline_s=deadline)
    return open(o, "rb").read()

assert job({"name": "ok"}) == b"glTF"
try:
    job({"name": "fail"}); raise SystemExit("a failed run did not raise")
except RuntimeError as err:
    assert "bad room" in str(err), err
try:
    job({"name": "slow"}, deadline=1); raise SystemExit("a slow run did not stop")
except RuntimeError as err:
    assert "longer than" in str(err), err
print("ok")
`;

test("blender.py downloads once, runs a script, reports Blender's error and stops a slow run", () => {
	const work = fs.mkdtempSync(path.join(os.tmpdir(), "space-blender-"));
	try {
		const harness = path.join(work, "harness.py");
		fs.writeFileSync(harness, HARNESS);
		const done = spawnSync("python3", [harness, path.resolve(SPACE), work], { encoding: "utf8", timeout: 120_000 });
		assert.equal(done.status, 0, `${done.stdout}\n${done.stderr}`);
		assert.match(done.stdout, /^ok$/m);
	} finally {
		fs.rmSync(work, { recursive: true, force: true });
	}
});
