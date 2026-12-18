/**
 * "Set up ComfyUI for me" (the desktop ComfyUI plan, stage 2): the pins
 * and choices in lib/desktop/comfy/managed-install.ts, and the source-level
 * anchors that keep desktop/src/comfy-managed.ts to them.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
	COMFYUI_SHA256,
	COMFYUI_TAG,
	COMFYUI_URL,
	folderUsable,
	INSTALL_STEPS,
	installGb,
	MANAGED_MARKER,
	managedComfyArgs,
	managedPaths,
	torchFor,
	UV_ASSETS,
	uvAssetFor,
} from "../lib/desktop/comfy/managed-install";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("Torch follows the card: CUDA on NVIDIA, ROCm on AMD Linux, Metal on a Mac, else the processor", () => {
	assert.deepEqual(torchFor("darwin", "apple"), { indexUrl: null, label: "mps" });
	assert.equal(torchFor("darwin", "amd").label, "mps", "an Intel Mac with an AMD card still takes PyPI's build");
	assert.equal(torchFor("win32", "nvidia").indexUrl, "https://download.pytorch.org/whl/cu128");
	assert.equal(torchFor("linux", "nvidia").label, "cuda");
	assert.equal(torchFor("linux", "amd").label, "rocm");
	// Windows AMD and Intel are "prove first" in the platform matrix.
	assert.equal(torchFor("win32", "amd").label, "cpu");
	assert.equal(torchFor("linux", "intel").label, "cpu");
	assert.equal(torchFor("linux", "none").indexUrl, "https://download.pytorch.org/whl/cpu");
	assert.ok(installGb(torchFor("linux", "nvidia")) > installGb(torchFor("darwin", "apple")));
});

test("uv and ComfyUI are pinned with checksums for every desktop platform", () => {
	for (const target of ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "win32-x64", "win32-arm64"]) {
		const asset = UV_ASSETS[target];
		assert.ok(asset, target);
		assert.match(asset.sha256, /^[0-9a-f]{64}$/, target);
	}
	assert.match(uvAssetFor("win32", "x64")?.url ?? "", /\/releases\/download\/[0-9.]+\/uv-x86_64-pc-windows-msvc\.zip$/);
	assert.equal(uvAssetFor("freebsd", "x64"), null);
	assert.match(COMFYUI_TAG, /^v\d+\.\d+\.\d+$/);
	assert.match(COMFYUI_SHA256, /^[0-9a-f]{64}$/);
	assert.ok(COMFYUI_URL.endsWith(`/refs/tags/${COMFYUI_TAG}`));
});

test("the app's ComfyUI listens on this computer only, on its own port, reading our paths file", () => {
	const args = managedComfyArgs(51234, "/data/comfy-extra-model-paths.yaml");
	assert.deepEqual(args.slice(0, 5), ["main.py", "--listen", "127.0.0.1", "--port", "51234"]);
	assert.ok(args.includes("--disable-auto-launch"));
	assert.equal(args[args.indexOf("--extra-model-paths-config") + 1], "/data/comfy-extra-model-paths.yaml");
	assert.ok(!args.includes("0.0.0.0"));
});

test("paths under the install folder, on both kinds of system", () => {
	const mac = managedPaths("/Users/a/Library/Application Support/Action Editor/comfyui/", "darwin");
	assert.equal(mac.python, "/Users/a/Library/Application Support/Action Editor/comfyui/venv/bin/python");
	assert.equal(mac.uv, "/Users/a/Library/Application Support/Action Editor/comfyui/bin/uv");
	assert.equal(mac.marker.endsWith(MANAGED_MARKER), true);
	const win = managedPaths("C:\\Users\\a\\AppData\\Roaming\\Action Editor\\comfyui", "win32");
	assert.equal(win.python, "C:\\Users\\a\\AppData\\Roaming\\Action Editor\\comfyui\\venv\\Scripts\\python.exe");
	assert.equal(win.uv, "C:\\Users\\a\\AppData\\Roaming\\Action Editor\\comfyui\\bin\\uv.exe");
});

test("a picked folder must be empty or already ours", () => {
	assert.equal(folderUsable([]), true);
	assert.equal(folderUsable([".DS_Store"]), true);
	assert.equal(folderUsable([MANAGED_MARKER, "ComfyUI", "venv"]), true, "carrying on a half-finished set up");
	assert.equal(folderUsable(["Photos", "notes.txt"]), false);
});

test("the main process keeps to the plan: checksums, its own Python, Remove only what it made", () => {
	const managed = read("desktop/src/comfy-managed.ts");
	assert.deepEqual([...INSTALL_STEPS], ["uv", "python", "comfyui", "torch", "packages", "start"]);
	for (const step of INSTALL_STEPS) assert.match(managed, new RegExp(`step\\("${step}"\\)`), step);
	assert.match(managed, /await fetchChecked\(asset\.url, archive, asset\.sha256,/);
	assert.match(managed, /await fetchChecked\(COMFYUI_URL, archive, COMFYUI_SHA256,/);
	assert.match(managed, /UV_PYTHON_PREFERENCE: "only-managed"/, "never a system Python");
	assert.match(managed, /UV_NO_CONFIG: "1"/);
	assert.match(managed, /if \(!fs\.existsSync\(managedPaths\(target, process\.platform\)\.marker\)\) return \{ ok: false/);
	assert.match(managed, /app\.on\("will-quit", stopManaged\)/);
	const comfy = read("desktop/src/comfy.ts");
	// D7: set up, like Connect, is the person switching it on; the address is never saved for ours.
	assert.match(comfy, /onReady: \(\) => writeSettings\(\{ origin: null, on: true, folder: null, managed: folder, smallMac: readSettings\(\)\.smallMac \}\)/);
	assert.match(comfy, /JSON\.stringify\(next\.managed \? \{ \.\.\.next, origin: null \} : next, null, 2\)/);
	assert.match(comfy, /linkModelFolder\(managedModelPathsFile\(\)\);\n\tconst origin = await startManaged\(folder\);/);
	const assets = JSON.parse(read("third-party/assets.json")) as { assets: { id: string; version?: string }[] };
	assert.equal(assets.assets.find((a) => a.id === "desktop-comfyui")?.version, COMFYUI_TAG, "the licence entry names the pinned tag");
});
