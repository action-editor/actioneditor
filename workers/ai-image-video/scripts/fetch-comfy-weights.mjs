/**
 * fetch-comfy-weights.mjs — first-boot closed bundles (not the Docker bake).
 *
 * Default skips Wan 14B (tens of GB). Pass --all or --bundle wan-i2v-14b to
 * pull it. The worker prefetch uses --bundle plus --no-compile (kept for
 * older callers; nothing compiles here now). Run on the GPU box:
 *
 *   COMFY_FETCH_WEIGHTS=1 node scripts/fetch-comfy-weights.mjs
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	closeSync,
	copyFileSync,
	existsSync,
	mkdirSync,
	openSync,
	readFileSync,
	readSync,
	rmSync,
	statSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
	destOf,
	entryComplete as complete,
	localSourceOf,
	modelsRoot,
	retiredFilesPresent,
} from "../src/comfy-bundle-status.mjs";
import { fileDownloadUrls } from "../src/model-mirror.mjs";
import { FIRST_BOOT_SKIP_DEFAULT, firstBootFiles } from "../src/stack-plan.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");

/** 8s of quiet brown noise, 24 kHz mono PCM. The image bake has no ffmpeg. */
function writeRoomToneWav(dest) {
	const sampleRate = 24000;
	const n = sampleRate * 8;
	const data = Buffer.alloc(n * 2);
	let y = 0;
	for (let i = 0; i < n; i++) {
		y = y * 0.98 + (Math.random() * 2 - 1) * 0.02;
		const sample = Math.max(-1, Math.min(1, y * 1.2));
		data.writeInt16LE(Math.round(sample * 32767 * 0.15), i * 2);
	}
	const header = Buffer.alloc(44);
	header.write("RIFF", 0);
	header.writeUInt32LE(36 + data.length, 4);
	header.write("WAVE", 8);
	header.write("fmt ", 12);
	header.writeUInt32LE(16, 16);
	header.writeUInt16LE(1, 20);
	header.writeUInt16LE(1, 22);
	header.writeUInt32LE(sampleRate, 24);
	header.writeUInt32LE(sampleRate * 2, 28);
	header.writeUInt16LE(2, 32);
	header.writeUInt16LE(16, 34);
	header.write("data", 36);
	header.writeUInt32LE(data.length, 40);
	writeFileSync(dest, Buffer.concat([header, data]));
}

function pull(url, destPath) {
	mkdirSync(dirname(destPath), { recursive: true });
	const dir = dirname(destPath);
	const name = destPath.split("/").pop();
	if (commandOk("aria2c")) {
		const r = spawnSync(
			"aria2c",
			[
				"-x",
				"8",
				"-s",
				"8",
				"-c",
				"--file-allocation=none",
				"--timeout=60",
				"--max-tries=8",
				"--user-agent=ExtensibleContentApp/1.0 (https://github.com/contentrewardsai/ExtensibleContentApp; ambient-beds)",
				"-d",
				dir,
				"-o",
				name,
				url,
			],
			{ stdio: "inherit" },
		);
		if (r.status !== 0) throw new Error(`aria2c failed for ${url}`);
		return;
	}
	const r = spawnSync(
		"curl",
		[
			"-fL",
			"--retry",
			"8",
			"-A",
			"ExtensibleContentApp/1.0 (https://github.com/contentrewardsai/ExtensibleContentApp; ambient-beds)",
			"-o",
			destPath,
			url,
		],
		{ stdio: "inherit" },
	);
	if (r.status !== 0) throw new Error(`curl failed for ${url}`);
}

function commandOk(bin) {
	return (
		spawnSync("sh", ["-c", `command -v ${bin}`], { encoding: "utf8" })
			.status === 0
	);
}

function hfCli(args, opts = {}) {
	// huggingface_hub ≥0.30 ships `hf`. `huggingface-cli` is a stub that
	// prints "no longer works" and does not download (paint-turbo / sd-vae).
	if (commandOk("hf")) {
		return spawnSync("hf", args, opts);
	}
	if (commandOk("huggingface-cli")) {
		return spawnSync("huggingface-cli", args, opts);
	}
	return spawnSync(
		"python3",
		["-m", "huggingface_hub.commands.huggingface_cli", ...args],
		opts,
	);
}

function destLooksLikeJunk(dest, minBytes) {
	try {
		const size = statSync(dest).size;
		if (size < 1_000_000) return true;
		if (minBytes && size < minBytes / 50) return true;
		return false;
	} catch {
		return true;
	}
}

function discardJunk(dest, minBytes) {
	if (!destLooksLikeJunk(dest, minBytes)) return;
	try {
		unlinkSync(dest);
	} catch {
		// gone
	}
	try {
		unlinkSync(`${dest}.aria2`);
	} catch {
		// no control file
	}
}

/**
 * A file's sha256, read 8 MB at a time: readFileSync refuses anything over
 * 2 GiB, and the Wan text encoder (wan-umt5) is 11.4 GB.
 */
export function sha256File(path) {
	const hash = createHash("sha256");
	const fd = openSync(path, "r");
	const buf = Buffer.allocUnsafe(8 * 1024 * 1024);
	try {
		for (;;) {
			const n = readSync(fd, buf, 0, buf.length, null);
			if (n <= 0) break;
			hash.update(n === buf.length ? buf : buf.subarray(0, n));
		}
	} finally {
		closeSync(fd);
	}
	return hash.digest("hex");
}

/** A row that pins a sha256 (the nudity check's ONNX, the Wan text encoder) keeps only those exact bytes. */
function hashMatches(entry, dest) {
	if (!entry.sha256) return true;
	return sha256File(dest) === entry.sha256;
}

function pullFromUrls(entry, dest) {
	const urls = fileDownloadUrls(entry);
	if (urls.length === 0) {
		throw new Error(`${entry.id}: missing and has no download url`);
	}
	let lastErr;
	for (const url of urls) {
		console.log(`[fetch-comfy-weights] ${entry.id}: ${url}`);
		try {
			pull(url, dest);
		} catch (e) {
			lastErr = e;
			console.warn(`[fetch-comfy-weights] ${entry.id}: ${e.message}`);
		}
		if (complete(entry)) {
			if (hashMatches(entry, dest)) return;
			lastErr = new Error(`${entry.id}: sha256 mismatch from ${url}`);
			console.warn(`[fetch-comfy-weights] ${lastErr.message}`);
			unlinkSync(dest);
			continue;
		}
		// GitHub login HTML is tens of KB. Keep real aria2 -c partials (Qwen).
		if (existsSync(dest)) discardJunk(dest, entry.minBytes);
	}
	throw lastErr || new Error(`${entry.id} still incomplete after download`);
}

function snapshotDir(entry) {
	const dest = destOf(entry);
	if (!dest) throw new Error(`${entry.id} has no dest`);
	mkdirSync(dirname(dest), { recursive: true });
	const tmp = `${dest}.partial`;
	spawnSync("rm", ["-rf", tmp]);
	mkdirSync(tmp, { recursive: true });
	const args = ["download", entry.repo, "--revision", entry.revision || "main"];
	if (entry.hfPath) args.push("--include", `${entry.hfPath}/**`);
	args.push("--local-dir", tmp);
	const r = hfCli(args, { stdio: "inherit" });
	if (r.status !== 0) throw new Error(`huggingface-cli failed for ${entry.id}`);
	const nested = entry.hfPath ? join(tmp, entry.hfPath) : tmp;
	const src = existsSync(nested) ? nested : tmp;
	spawnSync("rm", ["-rf", dest]);
	const mv = spawnSync("mv", [src, dest]);
	if (mv.status !== 0) throw new Error(`mv ${src} -> ${dest} failed`);
	spawnSync("rm", ["-rf", tmp]);
}

function parseArgs(argv) {
	const want = new Set();
	let all = false;
	let noCompile = false;
	for (const a of argv) {
		if (a === "--all") all = true;
		else if (a === "--no-compile") noCompile = true;
		else if (a.startsWith("--bundle=")) want.add(a.slice(9));
		else if (a === "--bundle") continue;
		else if (argv[argv.indexOf(a) - 1] === "--bundle") want.add(a);
	}
	return { all, want, noCompile };
}

function main() {
	const { all, want, noCompile } = parseArgs(process.argv.slice(2));
	const rows = firstBootFiles().filter((e) => {
		const bundles = e.bundles || (e.bundle ? [e.bundle] : []);
		if (want.size > 0) return bundles.some((b) => want.has(b));
		if (all) return true;
		return !bundles.some((b) => FIRST_BOOT_SKIP_DEFAULT.has(b));
	});

	const selected = new Set(
		rows.flatMap((e) => e.bundles || (e.bundle ? [e.bundle] : [])),
	);
	if (selected.has("realesrgan")) {
		const sh = join(ROOT, "scripts", "install-upscale.sh");
		const realesrgan = rows.find((e) =>
			(e.bundles || (e.bundle ? [e.bundle] : [])).includes("realesrgan"),
		);
		const zipUrl = realesrgan ? fileDownloadUrls(realesrgan)[0] : "";
		const r = spawnSync("bash", [sh], {
			stdio: "inherit",
			env: {
				...process.env,
				INCLUDE_COMFY: "1",
				...(zipUrl ? { REALESRGAN_ZIP_URL: zipUrl } : {}),
			},
		});
		if (r.status !== 0) throw new Error("install-upscale.sh failed");
	}

	const seen = new Set();
	for (const entry of rows) {
		if (seen.has(entry.id)) continue;
		seen.add(entry.id);
		if (
			entry.bundle === "realesrgan" ||
			(entry.bundles || []).includes("realesrgan")
		) {
			if (complete(entry)) {
				console.log(`[fetch-comfy-weights] ${entry.id}: already present`);
				continue;
			}
			throw new Error(`${entry.id} still incomplete after install-upscale.sh`);
		}
		if (entry.kind === "derived" && entry.derive === "room-tone") {
			const dest = destOf(entry);
			if (dest && complete({ ...entry, absPath: dest, minBytes: 1000 })) {
				console.log(`[fetch-comfy-weights] ${entry.id}: already present`);
				continue;
			}
			if (!dest) throw new Error(`${entry.id}: no dest`);
			mkdirSync(dirname(dest), { recursive: true });
			console.log(`[fetch-comfy-weights] ${entry.id}: derive room tone`);
			writeRoomToneWav(dest);
			continue;
		}
		// Delete a replaced file first: aria2c -c would resume onto its bytes.
		for (const stale of retiredFilesPresent(entry)) {
			console.log(`[fetch-comfy-weights] ${entry.id}: removing retired ${stale}`);
			rmSync(stale, { recursive: true });
		}
		if (complete(entry)) {
			console.log(`[fetch-comfy-weights] ${entry.id}: already present`);
			continue;
		}
		if (entry.kind === "dir") {
			console.log(`[fetch-comfy-weights] ${entry.id}: snapshot ${entry.repo}`);
			snapshotDir(entry);
			if (!complete(entry)) {
				throw new Error(`${entry.id} still incomplete after snapshot`);
			}
			continue;
		}
		const dest = destOf(entry);
		if (!dest) {
			throw new Error(
				`${entry.id}: missing and has no download url`,
			);
		}
		const local = localSourceOf(entry);
		if (local) {
			mkdirSync(dirname(dest), { recursive: true });
			console.log(`[fetch-comfy-weights] ${entry.id}: copy ${entry.localFile}`);
			copyFileSync(local, dest);
			continue;
		}
		pullFromUrls(entry, dest);
		if (!complete(entry)) {
			throw new Error(`${entry.id} still incomplete after download`);
		}
	}

	console.log("[fetch-comfy-weights] done");
}

try {
	main();
} catch (e) {
	console.error("[fetch-comfy-weights] FAILED:", e.message);
	process.exit(1);
}

// Keep a named export so tests can see SKIP_DEFAULT intent.
export { FIRST_BOOT_SKIP_DEFAULT };
