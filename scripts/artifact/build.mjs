#!/usr/bin/env node
/**
 * Builds Action Editor as a Claude artifact: the editor page and its files,
 * ready to publish, in .artifact/.
 *
 *   node scripts/artifact/build.mjs               the whole chain
 *   node scripts/artifact/build.mjs --skip-build  reuse the editor's build (bridge and page only)
 *   node scripts/artifact/build.mjs --skip-sync   public/ assets already synced
 *
 * The editor is built by Vite (scripts/artifact/vite-client.mjs,
 * vite.artifact.config.mts, src/artifact/main.tsx), into .artifact-vite.
 *
 *   AE_ARTIFACT_ACCESS=shared   the copy to share outside our organization:
 *       its manifest does not ask for full access (see PERMISSIONS below),
 *       and its large files are inside the artifact (ae-store/), not in asset
 *       storage, which a publicly shared artifact cannot use for zips.
 *   AE_ARTIFACT_OUT=<folder>   write there, not .artifact (its assets and
 *       batches beside it: <folder>-assets, <folder>-batches.json)
 *
 * The artifact is the desktop app's bundled editor (the guest editor built
 * with PUBLIC_DESKTOP=1, scripts/desktop/build-web.mjs) served as static
 * files, plus:
 *   ae-bridge/bridge.js   window.actionEditorDesktop and the page's patches
 *                         (desktop/src/artifact/page-bridge.ts), first in <head>
 *   ae-bridge/sidecar.js  the helper the page starts with full access: the
 *                         app's main-process code under Node
 *                         (desktop/src/artifact/sidecar.ts)
 *
 * An artifact is served from a folder that changes with each version
 * (/_f/<version>/), so the page's own root paths are made relative here (the
 * HTML, CSS url()s) and at run time (bridge.js). The editor's files are built
 * under /ae.
 *
 * publish-batches.json splits the files into publishes the artifact server
 * takes (at most 250 files and 60 MB each, no file over 15 MB, 512 files in
 * all). The page
 * itself is in the last one, so a version never shows a page whose files are
 * not there yet.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import zlib from "node:zlib";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { buildClient, copyBuilt, pageHtml } from "./vite-client.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
/** "full" (ours: asks for full access) or "shared" (for people outside our organization: never asks). */
const ACCESS = process.env.AE_ARTIFACT_ACCESS || "full";
if (ACCESS !== "full" && ACCESS !== "shared") {
	console.error(`[artifact:build] AE_ARTIFACT_ACCESS is "full" or "shared", not "${ACCESS}"`);
	process.exit(1);
}
const SHARED = ACCESS === "shared";
const DIST = path.join(ROOT, ".artifact-vite");
const OUT = process.env.AE_ARTIFACT_OUT ? path.resolve(ROOT, process.env.AE_ARTIFACT_OUT) : path.join(ROOT, ".artifact");
const skipBuild = process.argv.includes("--skip-build");

/** The publish tool's limit for one binary file (15 MB; text files may be 16 MB). */
const MAX_FILE = 15 * 1000 * 1000;
/** Files over this are published in parts, which bridge.js puts back together on fetch. */
const PART = 14 * 1024 * 1024;
const MAX_FILES = 512;
const MAX_TOTAL = (Number(process.env.AE_ARTIFACT_MAX_TOTAL_MIB) || 256) * 1024 * 1024;
const BATCH_FILES = 250;
const BATCH_BYTES = 60 * 1024 * 1024;

function say(line) {
	console.log(`[artifact:build] ${line}`);
}

// 1. The editor, built as the desktop app's bundled copy, under /ae: browser
// code only, with the same public switches and the same check that nothing private is in it.
if (!skipBuild) buildClient({ root: ROOT, dist: DIST, skipSync: process.argv.includes("--skip-sync") });
if (!fs.existsSync(path.join(DIST, ".vite", "manifest.json"))) {
	console.error(`[artifact:build] no build at ${DIST}: run without --skip-build`);
	process.exit(1);
}

fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(path.join(OUT, "ae-bridge"), { recursive: true });

/**
 * What the installed app may ask for. Claude allows "full-access" (files,
 * programs) only to people in the organization that made the artifact, so the
 * build for our own use declares it and the one to share (AE_ARTIFACT_ACCESS=
 * shared) does not: it installs for anyone and runs the browser editor in its
 * window (desktop/src/artifact/page-bridge.ts reads this tag to say which).
 */
const WITHOUT_ACCESS = ["notifications", "shortcuts", "overlay"]; // desktop/src/artifact/floating.ts uses the last two
const PERMISSIONS = SHARED ? WITHOUT_ACCESS : ["full-access", ...WITHOUT_ACCESS];
const MANIFEST = `<script type="application/json" id="claude-artifacts-manifest">${JSON.stringify({ permissions: PERMISSIONS })}</script>`;
const BRIDGE = '<script src="ae-bridge/bridge.js"></script>';

// 2. The page. No server to ask: it is written here, around the built entry, with relative addresses.
const html = pageHtml({ root: ROOT, dist: DIST, head: `${MANIFEST}${BRIDGE}` });
fs.writeFileSync(path.join(OUT, "index.html"), html);
say(`index.html: ${(html.length / 1024).toFixed(0)} KB`);

// 3. The built files under ae/, and public/ at the root.
copyBuilt({ dist: DIST, out: OUT });
const PUBLIC = path.join(ROOT, "public");
const skipped = [];
fs.cpSync(PUBLIC, OUT, {
	recursive: true,
	filter(src) {
		const rel = path.relative(PUBLIC, src);
		if (!rel) return true;
		const parts = rel.split(path.sep);
		// Development model weights stay out (the app's copy has its own), and names the artifact server reserves.
		if (parts[0] === "models" && fs.statSync(src).isFile() && !["README.md", "manifest.json"].includes(parts.at(-1))) return false;
		// Pages and pictures the editor never loads, and the PDF character maps
		// (only CJK PDFs need them): an artifact holds at most 512 files.
		if (/^(landing|fleet-fixtures)$/.test(parts[0]) || (parts[0] === "pdfjs-dist" && parts[1] === "cmaps") || rel.endsWith(".map")) {
			return false;
		}
		// The local LLM engine: in the shared copy Claude answers every model question (lib/llm/engine.ts).
		if (SHARED && parts[0] === "wllama") return false;
		// The built-in presenters: their models never fit, and the artifact lists none (lib/video-template/avatar.ts).
		if (SHARED && parts[0] === "avatars") return false;
		// MediaPipe's build for browsers without WebAssembly SIMD (every current one has it): 10 MiB.
		if (SHARED && /^lib\/mediapipe\/wasm\/vision_wasm_nosimd_internal\./.test(parts.join("/"))) return false;
		if (parts[0].startsWith("_") || parts[0].startsWith(".")) {
			skipped.push(rel);
			return false;
		}
		return true;
	},
});
if (skipped.length) say(`left out of public/: ${skipped.join(", ")}`);

// 3b. Large files the editor fetches (WebAssembly, models, dictionaries)
// stay out of the artifact, which may hold 256 MiB in all: the helper serves
// them from the copy of Action Editor.app it runs from, whose
// Resources/server/public is this same folder. bridge.js sends a request for
// one through the helper (https://ae-app.invalid/<path>), and the helper
// answers only when the file there is the size recorded here, so an older
// app copy cannot mix its WebAssembly with this page's code.
const LOCAL_EXT = new Set(["wasm", "tflite", "task", "gz", "vrm", "json", "txt", "onnx", "bin", "data"]);
const LOCAL_MIN = 1024 * 1024;
const local = {};
// The same files for the browser editor (no helper, no app copy): each in a
// one-entry zip, which the artifact's asset storage takes and which bridge.js
// opens with DecompressionStream. publish-assets is uploaded separately
// (upload_asset), and ae-bridge/assets.json then maps each path to its asset.
const ASSETS = `${OUT}-assets`;
fs.rmSync(ASSETS, { recursive: true, force: true });
fs.mkdirSync(ASSETS, { recursive: true });
const assetPlan = [];
// The copy shared outside our organization: before an artifact can be shared
// publicly each of its files is reviewed, and a file that is not what its name
// says (a zip or a part of a file named .wasm) cannot be. So that copy keeps
// WebAssembly and text as they are, and goes without the files an artifact
// cannot hold under their own names: those over 15 MB (FFmpeg) and those of a
// type it does not serve (.vrm avatars, .gz dictionaries, MediaPipe models,
// .pfb fonts). The features that need them fail as they do on a missing file.
const PLAIN = new Set(["wasm", "json", "txt"]);
const leftOut = [];
// What the shared copy carries in parts anyway: asking the person for these stops everyday work
// (transcribing reads a video's sound with lib/ffmpeg; the editor decodes with ffmpeg-core/st,
// since the artifact's frame is not cross-origin isolated and never takes the mt build).
// pdf.js's standard fonts (Foxit Type 1, 0.19 MiB in all): a type the artifact does not serve under its own name.
const inParts = (rel) => SHARED_IN_PARTS.has(rel) || /^pdfjs-dist\/standard_fonts\/[^/]+\.pfb$/.test(rel);
const SHARED_IN_PARTS = new Set([
	"lib/ffmpeg-core/st/ffmpeg-core.wasm",
	// MediaPipe's models (12.9 MiB in all), a type the artifact does not serve under its own name:
	// face finding (reframe follows the speaker), person cut-out, body pose, object finding.
	"lib/mediapipe/blaze_face_short_range.tflite",
	"lib/mediapipe/selfie_segmenter.tflite",
	"lib/mediapipe/pose_landmarker_lite.task",
	"lib/mediapipe/efficientdet_lite0.tflite",
]);
// Files the shared copy answers with another, byte-identical one it carries (bridge.js: ALIAS).
// lib/ffmpeg's core is the same build as ffmpeg-core/st's; carrying both cost 24 MB of the 256 MiB.
const SHARED_ALIASES = SHARED ? { "lib/ffmpeg/ffmpeg-core.wasm": "lib/ffmpeg-core/st/ffmpeg-core.wasm" } : {};
function zipOne(file, rel) {
	const data = fs.readFileSync(file);
	const packed = zlib.deflateRawSync(data, { level: 9 });
	const name = Buffer.from(path.basename(rel));
	const crc = zlib.crc32(data) >>> 0;
	const local = Buffer.alloc(30);
	local.writeUInt32LE(0x04034b50, 0);
	local.writeUInt16LE(20, 4);
	local.writeUInt16LE(0, 6);
	local.writeUInt16LE(8, 8);
	local.writeUInt32LE(0, 10);
	local.writeUInt32LE(crc, 14);
	local.writeUInt32LE(packed.length, 18);
	local.writeUInt32LE(data.length, 22);
	local.writeUInt16LE(name.length, 26);
	local.writeUInt16LE(0, 28);
	const central = Buffer.alloc(46);
	central.writeUInt32LE(0x02014b50, 0);
	central.writeUInt16LE(20, 4);
	central.writeUInt16LE(20, 6);
	central.writeUInt16LE(0, 8);
	central.writeUInt16LE(8, 10);
	central.writeUInt32LE(0, 12);
	central.writeUInt32LE(crc, 16);
	central.writeUInt32LE(packed.length, 20);
	central.writeUInt32LE(data.length, 24);
	central.writeUInt16LE(name.length, 28);
	central.writeUInt32LE(0, 42);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0);
	end.writeUInt16LE(1, 8);
	end.writeUInt16LE(1, 10);
	end.writeUInt32LE(46 + name.length, 12);
	end.writeUInt32LE(30 + name.length + packed.length, 16);
	const out = path.join(ASSETS, `${assetPlan.length}.zip`);
	fs.writeFileSync(out, Buffer.concat([local, name, packed, central, name, end]));
	if (fs.statSync(out).size > MAX_FILE) throw new Error(`${rel} is over 15 MB even zipped`);
	return out;
}
(function walk(dir) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		const rel = path.relative(OUT, file).split(path.sep).join("/");
		if (entry.isDirectory()) {
			if (rel !== "ae" && rel !== "ae-bridge") walk(file);
			continue;
		}
		const ext = entry.name.split(".").pop().toLowerCase();
		const size = fs.statSync(file).size;
		if (size >= LOCAL_MIN && LOCAL_EXT.has(ext)) {
			if (SHARED) {
				// The shared copy holds only files that are what their names say
				// (see below): this one stays as it is, or is left out.
				if (inParts(rel)) continue; // stored in parts in step 5b
				if (SHARED_ALIASES[rel]) {
					fs.rmSync(file); // served from its twin
					continue;
				}
				if (PLAIN.has(ext) && size <= MAX_FILE) {
					// The publisher refuses text with U+FFFD in it: HeadTTS's dictionary has one such line (a mis-encoded word).
					if (ext === "txt") {
						const text = fs.readFileSync(file, "utf8");
						if (text.includes("\uFFFD")) fs.writeFileSync(file, text.split("\n").filter((line) => !line.includes("\uFFFD")).join("\n"));
					}
					continue;
				}
				leftOut.push(rel);
				local[rel] = size; // bridge.js knows it as a file this copy lacks, and says where the feature works
				fs.rmSync(file);
				continue;
			}
			local[rel] = size;
			assetPlan.push({ rel, file: zipOne(file, rel) });
			fs.rmSync(file);
		}
	}
})(OUT);
fs.writeFileSync(path.join(ASSETS, "plan.json"), JSON.stringify(assetPlan, null, 1));
// Where those zips are in the artifact's asset storage, once uploaded: scripts/artifact/assets.json
// (path → {url, size}). A file whose size changed needs uploading again; until then the browser editor lacks it.
{
	const mapFile = path.join(ROOT, "scripts", "artifact", "assets.json");
	if (SHARED) {
		fs.writeFileSync(path.join(OUT, "ae-bridge", "assets.json"), "{}");
	} else {
	const known = fs.existsSync(mapFile) ? JSON.parse(fs.readFileSync(mapFile, "utf8")) : {};
	const urls = {};
	const stale = [];
	for (const [rel, size] of Object.entries(local)) {
		if (known[rel]?.size === size) urls[rel] = known[rel].url;
		else stale.push(rel);
	}
	fs.writeFileSync(path.join(OUT, "ae-bridge", "assets.json"), JSON.stringify(urls));
	if (stale.length) say(`not in asset storage yet (upload .artifact-assets, then update scripts/artifact/assets.json): ${stale.join(", ")}`);
	}
}
say(`${Object.keys(local).length} large files (${(Object.values(local).reduce((a, b) => a + b, 0) / 1048576).toFixed(0)} MB) left to the helper's app copy`);

// 4. CSS: url(/…) relative to each stylesheet.
let cssFixed = 0;
(function walk(dir) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) walk(file);
		else if (entry.name.endsWith(".css")) {
			const up = path.relative(path.dirname(file), OUT).split(path.sep).join("/") || ".";
			const text = fs.readFileSync(file, "utf8");
			const next = text.replace(/url\((['"]?)\/(?!\/)/g, (_m, q) => `url(${q}${up}/`);
			if (next !== text) {
				fs.writeFileSync(file, next);
				cssFixed++;
			}
		}
	}
})(path.join(OUT, "ae"));
say(`${cssFixed} stylesheets made relative`);

// 4b. Scripts that import() modules by addresses they build from
// location.origin ("…/cfs-web/kokoro-engine.js"). A dynamic import cannot be
// redirected the way fetch and script src are (page-bridge.ts), and the
// artifact serves nothing at its root, so these read the app's root from
// __AE_ROOT__ (set by bridge.js on the page and in workers) instead.
const ROOT_IMPORTERS = ["cfs-web"];
let rootFixed = 0;
for (const dir of ROOT_IMPORTERS) {
	const full = path.join(OUT, dir);
	if (!fs.existsSync(full)) continue;
	for (const name of fs.readdirSync(full)) {
		if (!/\.m?js$/.test(name)) continue;
		const file = path.join(full, name);
		const text = fs.readFileSync(file, "utf8");
		const next = text
			// global.location.origin, self.location?.origin, location.origin …
			.replace(/\b(?:(?:global|self|globalThis|window)\.)?location(\?)?\.origin\b/g, (m) => `(globalThis.__AE_ROOT__||${m})`)
			// new URL("/x", ORIGIN) drops ORIGIN's path; the root has one here.
			.replace(/new URL\((["'`])\/([^"'`]+)\1,\s*ORIGIN\)/g, (_m, q, rest) => `new URL(${q}${rest}${q}, ORIGIN + "/")`);
		if (next !== text) {
			fs.writeFileSync(file, next);
			rootFixed++;
		}
	}
}
// Anywhere else: location.origin + "/path", the form the editor's own workers use (decode-worker: mediabunny).
(function walk(dir) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			if (!ROOT_IMPORTERS.includes(path.relative(OUT, file))) walk(file);
		} else if (/\.m?js$/.test(entry.name)) {
			const text = fs.readFileSync(file, "utf8");
			if (!text.includes("location.origin")) continue;
			const next = text
				// Also `(assetOrigin || location.origin) + "/…"`: the closing bracket may come first.
				.replace(/\b((?:(?:global|self|globalThis|window)\.)?location\.origin)(\)?\s*\+\s*["'`]\/)/g, (_m, origin, plus) => `(globalThis.__AE_ROOT__||${origin})${plus}`)
				// The same address written as a template: `${location.origin}/…`.
				.replace(/\$\{((?:(?:global|self|globalThis|window)\.)?location\.origin)\}\//g, (_m, origin) => `\${(globalThis.__AE_ROOT__||${origin})}/`);
			if (next !== text) {
				fs.writeFileSync(file, next);
				rootFixed++;
			}
		}
	}
})(OUT);
say(`${rootFixed} scripts made to import from the app's root`);

// 5. Scripts the artifact server takes. Vite's chunks are modules, which
// import each other by relative address and stay files
// (vite.artifact.config.mts keeps their number down).
// The artifact server refuses a text file holding U+FFFD (it reads as a
// broken encoding) or a control character such as ESC. In a script these
// only appear in strings, regular expressions and comments, where the \uXXXX
// escape means the same, so every script is written with escapes.
const refusedChar = (code) => (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) || code === 0x7f || code === 0xfffd;
const escapeForArtifact = (text) => {
	let out = "";
	let from = 0;
	for (let i = 0; i < text.length; i++) {
		const code = text.charCodeAt(i);
		if (!refusedChar(code)) continue;
		out += `${text.slice(from, i)}\\u${code.toString(16).toUpperCase().padStart(4, "0")}`;
		from = i + 1;
	}
	return from ? out + text.slice(from) : text;
};
// Every script: the page's chunks, workers, public/ scripts.
(function walk(dir) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			walk(file);
			continue;
		}
		if (!/\.(js|mjs)$/.test(entry.name)) continue;
		const text = fs.readFileSync(file, "utf8");
		const next = escapeForArtifact(text);
		if (next !== text) fs.writeFileSync(file, next);
	}
})(OUT);

// 5b. Files the artifact cannot serve as they are: over its 15 MB limit
// (WebAssembly: FFmpeg, ONNX), or of a type it does not serve (.vrm avatars,
// .gz dictionaries, .pfb fonts, MediaPipe models). Each is stored in parts
// named <file>.ae<n>.wasm; bridge.js fetches the parts and answers with the
// original file and its own type.
const SERVED = new Set("htm html css cjs js jsx mjs wasm csv cts geojson json map md mts ts tsx txt webmanifest xml avif gif ico jpeg jpg png svg webp otf ttf woff woff2 mp3 mp4 ogg wav webm pdf".split(" "));
const stored = {};
(function walk(dir) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) {
			walk(file);
			continue;
		}
		const rel = path.relative(OUT, file).split(path.sep).join("/");
		// Licence texts beside vendored files and stray system files: not served, not needed.
		if (entry.name === ".DS_Store" || /^LICENSE/.test(entry.name)) {
			fs.rmSync(file);
			continue;
		}
		const ext = entry.name.includes(".") ? entry.name.split(".").pop().toLowerCase() : "";
		const size = fs.statSync(file).size;
		if (SERVED.has(ext) && size <= MAX_FILE) continue;
		if (SHARED && !inParts(rel)) {
			leftOut.push(rel);
			local[rel] = size;
			fs.rmSync(file);
			continue;
		}
		const bytes = fs.readFileSync(file);
		let n = 0;
		for (let i = 0; i < Math.max(bytes.length, 1); i += PART, n++) fs.writeFileSync(`${file}.ae${n}.wasm`, bytes.subarray(i, i + PART));
		fs.rmSync(file);
		stored[rel] = n;
	}
})(OUT);
if (leftOut.length) say(`${leftOut.length} files left out of the shared copy: ${leftOut.join(", ")}`);
// Where each left-out file can be downloaded in a browser (ae-bridge/sources.json): the artifact
// cannot fetch it, so it asks the person to download it and add it (desktop/src/artifact/added-files.ts).
// The address the asset sync got it from, or this repository's copy on GitHub.
if (SHARED) {
	const sync = fs.readFileSync(path.join(ROOT, "scripts", "sync-extension-assets.mjs"), "utf8");
	const vars = Object.fromEntries([...sync.matchAll(/const (\w+) = "([^"]+)";/g)].map((m) => [m[1], m[2]]));
	try {
		vars.ORT_WEBGPU_VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, "node_modules/onnxruntime-web/package.json"), "utf8")).version;
	} catch {
		/* left unresolved: that file gets the GitHub address or none */
	}
	const synced = {};
	for (const m of sync.matchAll(/out:\s*"public\/([^"]+)",\s*url:\s*[`"]([^`"]+)[`"]/g)) {
		const url = m[2].replace(/\$\{(\w+)\}/g, (_, k) => vars[k] ?? "\u0000");
		if (!url.includes("\u0000")) synced[m[1]] = url;
	}
	const tracked = new Set(
		execFileSync("git", ["ls-files", "public"], { cwd: ROOT, encoding: "utf8" })
			.split("\n")
			.filter(Boolean)
			.map((f) => f.slice("public/".length)),
	);
	const SOURCE_REPO = "https://raw.githubusercontent.com/action-editor/actioneditor/main/public/";
	// Japanese speech's dictionary: scripts/build-speech-g2p.mjs copies kuromoji's own files unchanged,
	// and jsDelivr serves them as downloads (application/gzip), not pages.
	let kuromojiVersion = null;
	try {
		kuromojiVersion = JSON.parse(fs.readFileSync(path.join(ROOT, "node_modules/kuromoji/package.json"), "utf8")).version;
	} catch {
		/* no address: Japanese speech says it works on the site */
	}
	const sources = {};
	for (const rel of leftOut) {
		// pdf.js falls back to other fonts without these: asking for them would only interrupt.
		if (rel.startsWith("pdfjs-dist/") || rel.startsWith("shared/")) continue;
		const kuromoji = rel.match(/^generated\/speech-g2p\/kuromoji\/([^/]+\.dat\.gz)$/);
		if (kuromoji && kuromojiVersion) sources[rel] = `https://cdn.jsdelivr.net/npm/kuromoji@${kuromojiVersion}/dict/${kuromoji[1]}`;
		else if (synced[rel]) sources[rel] = synced[rel];
		else if (tracked.has(rel)) sources[rel] = SOURCE_REPO + rel.split("/").map(encodeURIComponent).join("/");
	}
	fs.writeFileSync(path.join(OUT, "ae-bridge", "sources.json"), JSON.stringify(sources));
	say(`${Object.keys(sources).length} of them can be added by the person (ae-bridge/sources.json)`);
}
// 5a. The small Hugging Face files of the models the shared copy runs (configs and tokenizers). The
// artifact cannot fetch them, and asking the person does not work for them: the hub serves a small
// (non-LFS) file inline even with ?download=true, so a browser shows it instead of saving it. The
// copy carries them under hf/<repo>/<revision>/<path>, and ae-bridge/hf-files.json maps each hub
// address the app requests to it (page-bridge.ts: bundledHubFile). Big weights (LFS) download as
// files, so those are still asked for. Fetched once into node_modules/.cache.
if (SHARED) {
	const HF_MODELS = [
		// Kokoro's configs only: the model and each voice (27 MiB for all 55) are added by the person,
		// so the voice separator's models fit (below).
		{ repo: "onnx-community/Kokoro-82M-v1.0-ONNX", revision: "main" },
		// Who is talking from the sound alone (services/local-speakers.ts): the separator's two models
		// (44 MiB) at the commits lib/source/vision/shared/speakers-models.ts pins.
		{ repo: "csukuangfj/sherpa-onnx-pyannote-segmentation-3-0", revision: "9403a6902bb58e3d5ae8c7e77c3422de279db2e0", also: (p) => p === "model.onnx" },
		{ repo: "csukuangfj/speaker-embedding-models", revision: "0743f301363dec56491a490f6d6cbc9d67f9a3bf", also: (p) => p === "nemo_en_titanet_small.onnx" },
		// The shared copy transcribes with Whisper base only (small, small.en and tiny.en are never loaded there) (timestamped, every language), weights and all
		// (22 + 51 MiB in parts): small's 238 MiB does not fit the 256 MiB an artifact may hold.
		// public/cfs-web/stt-model.js loads it on the processor there (forceWasm, repo).
		{
			repo: "onnx-community/whisper-base_timestamped",
			revision: "main",
			also: (p) => p === "onnx/encoder_model_quantized.onnx" || p === "onnx/decoder_model_merged_quantized.onnx",
		},
		{ repo: "Xenova/clip-vit-base-patch32", revision: "6b7c523703ae26e39be4b03774966f8571c7f523" },
		// Voice cloning's configs and tokenizer only (30 KB): its weights (about 1.5 GB) are added by the
		// person the first time (desktop/src/artifact/added-files.ts lists them together).
		{ repo: "onnx-community/chatterbox-ONNX", revision: "main" },
		{ repo: "Snowflake/snowflake-arctic-embed-m-v2.0", revision: "95c2741480856aa9666782eb4afe11959938017f" },
	];
	// What transformers.js asks a repository for besides the weights.
	const WANTED = new Set(["config.json", "tokenizer.json", "tokenizer_config.json", "preprocessor_config.json", "generation_config.json"]);
	const CACHE = path.join(ROOT, "node_modules", ".cache", "ae-artifact-hf");
	const map = {};
	// Every file each repository holds, so the bridge answers a request for one it lacks as the hub
	// does (404): transformers.js probes for optional files (Chatterbox asked for onnx/model.onnx),
	// which the artifact would otherwise ask the person to download (added-files.ts: hubFileMissing).
	const trees = {};
	for (const { repo, revision, also } of HF_MODELS) {
		const listFile = path.join(CACHE, repo, revision, ".tree.json");
		if (!fs.existsSync(listFile)) {
			const res = await fetch(`https://huggingface.co/api/models/${repo}/tree/${revision}?recursive=true`);
			if (!res.ok) throw new Error(`hub file list ${repo}@${revision}: ${res.status}`);
			fs.mkdirSync(path.dirname(listFile), { recursive: true });
			fs.writeFileSync(listFile, await res.text());
		}
		const tree = JSON.parse(fs.readFileSync(listFile, "utf8")).filter((f) => f.type === "file");
		trees[`${repo}@${revision}`] = tree.map((f) => f.path);
		const files = tree.filter((f) => (!f.lfs && WANTED.has(f.path)) || also?.(f.path));
		for (const f of files) {
			const cached = path.join(CACHE, repo, revision, f.path);
			if (!fs.existsSync(cached)) {
				const res = await fetch(`https://huggingface.co/${repo}/resolve/${revision}/${f.path}`);
				if (!res.ok) throw new Error(`hub file ${repo}@${revision}/${f.path}: ${res.status}`);
				fs.mkdirSync(path.dirname(cached), { recursive: true });
				fs.writeFileSync(cached, Buffer.from(await res.arrayBuffer()));
			}
			// A type the artifact does not serve (the voices' .bin) is stored as <file>.ae.wasm; the
			// bridge answers with the bytes as a plain binary file (added-files.ts: carriedResponse).
			const ext = f.path.split(".").pop().toLowerCase();
			const key = `https://huggingface.co/${repo}/resolve/${revision}/${f.path}`;
			fs.mkdirSync(path.dirname(path.join(OUT, `hf/${repo}/${revision}/${f.path}`)), { recursive: true });
			if (fs.statSync(cached).size > MAX_FILE) {
				// Over the per-file limit: <file>.ae<n>.wasm parts, listed in order (added-files.ts joins them).
				const bytes = fs.readFileSync(cached);
				const parts = [];
				for (let i = 0, n = 0; i < bytes.length; i += PART, n++) {
					const part = `hf/${repo}/${revision}/${f.path}.ae${n}.wasm`;
					fs.writeFileSync(path.join(OUT, part), bytes.subarray(i, i + PART));
					parts.push(part);
				}
				map[key] = parts;
				continue;
			}
			const rel = `hf/${repo}/${revision}/${f.path}${SERVED.has(ext) ? "" : ".ae.wasm"}`;
			fs.copyFileSync(cached, path.join(OUT, rel));
			map[key] = rel;
		}
	}
	fs.writeFileSync(path.join(OUT, "ae-bridge", "hf-files.json"), JSON.stringify(map));
	fs.writeFileSync(path.join(OUT, "ae-bridge", "hf-trees.json"), JSON.stringify(trees));
	say(`${Object.keys(map).length} Hugging Face files carried (ae-bridge/hf-files.json)`);
}
if (Object.keys(stored).length) say(`${Object.keys(stored).length} files stored in parts: ${Object.entries(stored).map(([f, n]) => `${f}${n > 1 ? ` (${n})` : ""}`).join(", ")}`);

// 5b. Google Fonts for the canvas (lib/fonts/web-fonts.ts: artifactFontSheet). The editor loads a
// template's font from fonts.googleapis.com, which an artifact cannot reach, so captions and titles
// fell back to another face in the preview and the export. The shared copy carries the fonts the
// font picker offers (lib/fonts/categories.ts; SIL Open Font License or Apache 2.0), Latin only, in
// one stylesheet (fonts/google/fonts.css) with each font file inside it as a data: address, so the
// fonts cost one of the artifact's 512 files. A browser downloads none until a text uses it.
// Fetched once into node_modules/.cache.
if (SHARED) {
	const cats = fs.readFileSync(path.join(ROOT, "lib", "fonts", "categories.ts"), "utf8");
	const system = new Set((/System:\s*\[([^\]]*)\]/.exec(cats)?.[1] ?? "").match(/"[^"]+"/g)?.map((q) => q.slice(1, -1)) ?? []);
	// The picker's fonts, then the free families an imported PowerPoint's Office fonts are drawn with
	// (lib/fonts/office-stand-ins.ts: Calibri is Carlito, Cambria is Caladea…). lib/fonts/web-fonts.ts
	// sends both lists to this stylesheet in the artifact.
	const pptx = fs.readFileSync(path.join(ROOT, "lib", "fonts", "office-stand-ins.ts"), "utf8");
	const standIns = (/FONT_STAND_INS[^[]*\[([\s\S]*?)\]\);/.exec(pptx)?.[1] ?? "").match(/,\s*"[^"]+"\]/g)?.map((m) => m.replace(/^,\s*"|"\]$/g, "")) ?? [];
	if (!standIns.length) throw new Error("artifact build: no PowerPoint font stand-ins read from lib/fonts/office-stand-ins.ts");
	const families = [...new Set([...(cats.match(/"[^"]+"(?=,|\s*\])/g)?.map((q) => q.slice(1, -1)) ?? []), ...standIns])].filter((f) => !system.has(f));
	const CACHE = path.join(ROOT, "node_modules", ".cache", "ae-artifact-fonts-v2");
	fs.mkdirSync(CACHE, { recursive: true });
	// A browser's agent, so Google answers with woff2.
	const UA = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36";
	const slug = (f) => f.toLowerCase().replace(/[^a-z0-9]+/g, "-");
	const sheets = [];
	// Each family's own license (its copyright line and the SIL Open Font License, Apache 2.0 or the
	// Ubuntu Font Licence), from the Google Fonts repository as scripts/desktop/fetch-fonts.mjs gets
	// them, all in fonts/google/LICENSES.txt: the fonts may be bundled only with their licenses. A
	// family whose license cannot be found is left out.
	const licenses = [];
	const licenseOf = async (family) => {
		const file = path.join(CACHE, `${slug(family)}.license.txt`);
		if (fs.existsSync(file)) return fs.readFileSync(file, "utf8");
		const dir = family.toLowerCase().replace(/[^a-z0-9]/g, "");
		// Families Google Fonts has since delisted: the last commit that had them (as scripts/desktop/fetch-fonts.mjs).
		const ref = { "Fredoka One": "be2838a23fd2918408e22b25c54135da76525ff6" }[family] ?? "main";
		for (const [kind, name] of [["ofl", "OFL.txt"], ["apache", "LICENSE.txt"], ["ufl", "UFL.txt"]]) {
			const r = await fetch(`https://raw.githubusercontent.com/google/fonts/${ref}/${kind}/${dir}/${name}`).catch(() => null);
			if (r?.ok) {
				const text = await r.text();
				fs.writeFileSync(file, text);
				return text;
			}
		}
		return null;
	};
	for (const family of families) {
		const license = await licenseOf(family);
		if (!license) {
			say(`font ${family}: no license file in the Google Fonts repository; the shared copy goes without it`);
			continue;
		}
		licenses.push(`${"=".repeat(78)}\n${family}\n${"=".repeat(78)}\n\n${license.trim()}\n`);
		const cssFile = path.join(CACHE, `${slug(family)}.css`);
		if (!fs.existsSync(cssFile)) {
			const q = encodeURIComponent(family).replace(/%20/g, "+");
			let css = "";
			for (const axis of [":wght@100..900", ":wght@400;700", ""]) {
				const r = await fetch(`https://fonts.googleapis.com/css2?family=${q}${axis}&display=swap`, { headers: { "user-agent": UA } }).catch(() => null);
				if (r?.ok) {
					css = await r.text();
					break;
				}
			}
			if (!css) {
				say(`font ${family}: Google Fonts did not answer; the shared copy goes without it`);
				continue;
			}
			const out = [];
			for (const block of css.split(/(?=\/\*)/).filter((b) => /\/\* latin \*\//.test(b))) {
				const url = /url\((https:[^)]+\.woff2)\)/.exec(block)?.[1];
				if (!url) continue;
				const r = await fetch(url, { headers: { "user-agent": UA } });
				if (!r.ok) continue;
				out.push(block.replace(url, `data:font/woff2;base64,${Buffer.from(await r.arrayBuffer()).toString("base64")}`));
			}
			fs.writeFileSync(cssFile, out.join(""));
		}
		sheets.push(fs.readFileSync(cssFile, "utf8"));
	}
	fs.mkdirSync(path.join(OUT, "fonts", "google"), { recursive: true });
	const all = sheets.join("");
	fs.writeFileSync(path.join(OUT, "fonts", "google", "fonts.css"), all);
	fs.writeFileSync(
		path.join(OUT, "fonts", "google", "LICENSES.txt"),
		`The font families bundled in fonts.css, each under its own license below. They are not under Action Editor's MIT license.\n\n${licenses.join("\n")}`,
	);
	say(`${sheets.length} of ${families.length} Google font families in fonts/google/fonts.css (${(all.length / 1048576).toFixed(1)} MB)`);
}

// 5b2. The licenses: Action Editor's own and THIRD-PARTY-LICENSES.txt (pnpm licenses:generate, from
// third-party/assets.json), which names every library, model and font the artifact carries, so the
// copies it hands out go with their notices. The page links to them (components/developed-by.tsx).
// Named so the walk above, which drops LICENSE* files, would keep them.
fs.mkdirSync(path.join(OUT, "licenses"), { recursive: true });
fs.copyFileSync(path.join(ROOT, "THIRD-PARTY-LICENSES.txt"), path.join(OUT, "licenses", "THIRD-PARTY-LICENSES.txt"));
fs.copyFileSync(path.join(ROOT, "LICENSE"), path.join(OUT, "licenses", "action-editor-license.txt"));

// 5c. Room in the shared copy. Kokoro's English dictionaries (14.7 MiB of text) are kept gzipped as
// <path>.ae0.wasm and unpacked as they are read (page-bridge.ts: GZIP); moved out, they could not be
// added, as a browser opens a text file instead of saving it. The whiteboard hands' pictures are only
// the picker's thumbnails (SVGSection.tsx; the animation draws the .svg files): 1536 px wide, 14 MiB.
const SHARED_GZIP = [];
if (SHARED) {
	for (const rel of [
		"generated/speech-g2p/misaki/us_gold.json",
		"generated/speech-g2p/misaki/us_silver.json",
		"generated/speech-g2p/misaki/gb_gold.json",
		"generated/speech-g2p/misaki/gb_silver.json",
		"generated/speech-g2p/headtts/en-us.txt",
	]) {
		const file = path.join(OUT, rel);
		if (!fs.existsSync(file)) continue;
		fs.writeFileSync(`${file}.ae0.wasm`, zlib.gzipSync(fs.readFileSync(file), { level: 9 }));
		fs.rmSync(file);
		stored[rel] = 1;
		SHARED_GZIP.push(rel);
	}
	const hands = path.join(OUT, "whiteboard-hands");
	if (fs.existsSync(hands)) {
		const sharp = (await import("sharp")).default;
		for (const name of fs.readdirSync(hands).filter((n) => n.endsWith(".png"))) {
			const file = path.join(hands, name);
			const small = await sharp(file).resize({ width: 256, withoutEnlargement: true }).png({ compressionLevel: 9 }).toBuffer();
			fs.writeFileSync(file, small);
		}
	}
}

// 6. The bridge (with the pack index) and the helper.
const version = JSON.parse(fs.readFileSync(path.join(ROOT, "desktop", "package.json"), "utf8")).version;
await build({
	entryPoints: [path.join(ROOT, "desktop/src/artifact/sidecar.ts")],
	bundle: true,
	platform: "node",
	format: "cjs",
	target: "node22",
	// The desktop main code it shares is bundled as scripts/desktop/build-main.mjs
	// bundles it: our ComfyUI node pack as text, the box helpers' onnxruntime-node
	// on the WebAssembly shim, and the bundle's own address for import.meta.url.
	alias: {
		electron: path.join(ROOT, "desktop/src/artifact/electron-shim.ts"),
		"onnxruntime-node": path.join(ROOT, "desktop/src/ort-node-shim.ts"),
		"onnxruntime-web": path.join(ROOT, "node_modules/onnxruntime-web/dist/ort.node.min.js"),
	},
	loader: { ".py": "text", ".txt": "text" },
	define: { "import.meta.url": "__importMetaUrl" },
	banner: { js: 'const __importMetaUrl = require("node:url").pathToFileURL(__filename).href;' },
	outfile: path.join(OUT, "ae-bridge/sidecar.js"),
	logLevel: "warning",
});
// The helper is built first: the bridge carries its SHA-256 and refuses to
// start a helper whose bytes differ (desktop/src/artifact/page-bridge.ts).
const sidecarSha256 = createHash("sha256").update(fs.readFileSync(path.join(OUT, "ae-bridge/sidecar.js"))).digest("hex");
await build({
	entryPoints: [path.join(ROOT, "desktop/src/artifact/page-bridge.ts")],
	bundle: true,
	platform: "browser",
	format: "iife",
	target: "chrome120",
	minify: true,
	define: { __AE_VERSION__: JSON.stringify(version), __AE_VFS__: "{}", __AE_STORED__: JSON.stringify(stored), __AE_ALIAS__: JSON.stringify(SHARED_ALIASES), __AE_GZIP__: JSON.stringify(SHARED_GZIP), __AE_LOCAL__: JSON.stringify(local), __AE_SIDECAR_SHA256__: JSON.stringify(sidecarSha256) },
	outfile: path.join(OUT, "ae-bridge/bridge.js"),
	logLevel: "warning",
});
fs.copyFileSync(path.join(ROOT, "public/icon.svg"), path.join(OUT, "ae-bridge/icon.svg"));
say("bridge.js and sidecar.js built");

// 7. Publish batches.
const files = [];
(function walk(dir) {
	for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
		const file = path.join(dir, entry.name);
		if (entry.isDirectory()) walk(file);
		else files.push({ as: path.relative(OUT, file).split(path.sep).join("/"), path: file, size: fs.statSync(file).size });
	}
})(OUT);
if (files.reduce((n, f) => n + f.size, 0) > MAX_TOTAL) {
	console.error(`[artifact:build] ${(files.reduce((n, f) => n + f.size, 0) / 1048576).toFixed(0)} MB: an artifact may hold at most ${MAX_TOTAL / 1048576} MiB`);
	process.exit(1);
}
if (files.length > MAX_FILES) {
	console.error(`[artifact:build] ${files.length} files: an artifact may hold at most ${MAX_FILES}`);
	process.exit(1);
}
const last = new Set(["index.html", "ae-bridge/bridge.js", "ae-bridge/sidecar.js", "ae-bridge/icon.svg"]);
const assets = files.filter((f) => !last.has(f.as)).sort((a, b) => a.as.localeCompare(b.as));
const batches = [];
let cur = [];
let bytes = 0;
for (const f of assets) {
	if (f.size > MAX_FILE) throw new Error(`${f.as} is over 15 MB`);
	if (cur.length >= BATCH_FILES || bytes + f.size > BATCH_BYTES) {
		batches.push(cur);
		cur = [];
		bytes = 0;
	}
	cur.push(f);
	bytes += f.size;
}
if (cur.length) batches.push(cur);
batches.push(files.filter((f) => last.has(f.as)));
fs.writeFileSync(
	`${OUT}-batches.json`,
	JSON.stringify(
		batches.map((b) => b.map(({ as, path: p }) => ({ as, path: p }))),
		null,
		1,
	),
);
const total = files.reduce((n, f) => n + f.size, 0);
say(`${files.length} files, ${(total / 1048576).toFixed(0)} MB, in ${batches.length} publishes (${path.relative(ROOT, `${OUT}-batches.json`)})`);
