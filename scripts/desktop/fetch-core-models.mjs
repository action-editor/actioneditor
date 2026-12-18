#!/usr/bin/env node
/**
 * Downloads the models the desktop app ships with into
 * desktop/resources/models, so captions and voices work with no network from
 * the first launch:
 *
 *   - Kokoro voices (the model and every voice file)
 *   - whisper.cpp small and base, the captions models for the native
 *     program, multilingual (--no-whisper-cpp leaves them out)
 *
 * Left out unless asked for with --whisper: Whisper small.en for the window
 * (ONNX, 801 MB, in both forms the editor asks for: full precision for a
 * graphics card, quantized for the processor). The app captions with its own
 * program; the window's model is only what the editor falls back to when that
 * program or its model is missing, and it then comes from the network on
 * first use, as in a browser (desktop/src/main.ts lets a model the app does
 * not hold through). Shipping it would make that fallback work offline.
 *
 * The files and their layout are what the editor requests from Hugging Face:
 * `<repo>/resolve/<revision>/<path>` (lib/desktop/model-mirror-map.ts), and
 * which large files each model needs comes from the worker's own inventory
 * (workers/ai-image-video/src/stack-plan.mjs, read only here).
 *
 *   node scripts/desktop/fetch-core-models.mjs               download what is missing
 *   node scripts/desktop/fetch-core-models.mjs --verify      fail unless every file is present at its size
 *   node scripts/desktop/fetch-core-models.mjs --whisper     also the window's Whisper (801 MB)
 *   (--no-whisper is still accepted and changes nothing: it is the default)
 *
 * A download is written to `<file>.partial` and renamed when its size
 * matches, so a stopped run resumes and never leaves a short file in place.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { STACK } from "../../workers/ai-image-video/src/stack-plan.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DIR = path.join(ROOT, "desktop/resources/models");
const HF = "https://huggingface.co";
const verifyOnly = process.argv.includes("--verify");
const noWhisper = !process.argv.includes("--whisper");

/** Files this small come along whole (configs, tokenizers, voices); larger ones only when listed. */
const SMALL_FILE_BYTES = 8 * 1024 * 1024;

const wanted = ["kokoro", ...(noWhisper ? [] : ["whisper-small"])].map((id) => {
	const row = STACK.find((entry) => entry.id === id);
	if (!row) throw new Error(`workers/ai-image-video/src/stack-plan.mjs has no "${id}" row`);
	return row;
});

async function listRepo(repo, revision) {
	const res = await fetch(`${HF}/api/models/${repo}/tree/${revision}?recursive=1`);
	if (!res.ok) throw new Error(`listing ${repo}: ${res.status} ${res.statusText}`);
	const rows = await res.json();
	return rows.filter((row) => row.type === "file").map((row) => ({ path: row.path, size: row.lfs?.size ?? row.size }));
}

/** The files of one model the app keeps: the large ones its row names, and every small one. */
function filesToKeep(row, files) {
	const big = new Set(row.bigAllow ?? []);
	return files.filter((file) => {
		if (big.has(file.path)) return true;
		if (file.path.startsWith(".")) return false;
		// Other weights (other precisions of the same model) stay behind.
		if (/\.(onnx|onnx_data|gguf|safetensors|pth|pt)$/i.test(file.path)) return false;
		return file.size <= SMALL_FILE_BYTES;
	});
}

async function download(url, dest, size) {
	fs.mkdirSync(path.dirname(dest), { recursive: true });
	const partial = `${dest}.partial`;
	let have = 0;
	try {
		have = fs.statSync(partial).size;
	} catch {
		/* nothing yet */
	}
	if (have > size) {
		fs.rmSync(partial);
		have = 0;
	}
	if (have < size) {
		const res = await fetch(url, { headers: have > 0 ? { range: `bytes=${have}-` } : {} });
		if (!res.ok || !res.body) throw new Error(`${url}: ${res.status} ${res.statusText}`);
		// A server that ignores the range sends the whole file: start over.
		const append = have > 0 && res.status === 206;
		await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(partial, { flags: append ? "a" : "w" }));
	}
	const got = fs.statSync(partial).size;
	if (got !== size) throw new Error(`${url}: expected ${size} bytes, have ${got}`);
	fs.renameSync(partial, dest);
}

/**
 * The captions models for the native program (whisper.cpp reads its own
 * format, not the ONNX files above), multilingual so captions hear every
 * language the voices speak, pinned to one commit and a checksum each: small
 * (465 MB), which a computer in the top hardware tier uses, and base (141 MB)
 * for the rest (lib/desktop/hardware-tier.ts; desktop/src/native/stt.ts takes
 * the plan's size when its file is here). Nothing in the app downloads one
 * later, so a size not listed here is never used. They are kept under
 * `resolve/main`, the address the app asks for. The English-only files this
 * script fetched before (ggml-*.en.bin) are deleted, so a build does not
 * carry them.
 */
const WHISPER_CPP = {
	repo: "ggerganov/whisper.cpp",
	commit: "5359861c739e955e79d9a303bcbc70fb988958b1",
	files: [
		{ name: "ggml-base.bin", size: 147951465, sha256: "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe" },
		{ name: "ggml-small.bin", size: 487601967, sha256: "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b" },
	],
	/** Fetched by earlier versions of this script; nothing uses them now. */
	retired: ["ggml-base.en.bin", "ggml-small.en.bin"],
};

async function sha256Of(file) {
	const hash = createHash("sha256");
	await pipeline(fs.createReadStream(file), hash);
	return hash.digest("hex");
}

let total = 0;
let fetched = 0;
const missing = [];
if (!process.argv.includes("--no-whisper-cpp")) {
	for (const name of WHISPER_CPP.retired) {
		const old = path.join(DIR, ...WHISPER_CPP.repo.split("/"), "resolve", "main", name);
		if (!verifyOnly && fs.existsSync(old)) {
			fs.rmSync(old);
			process.stdout.write(`[desktop:models] removed ${WHISPER_CPP.repo}/${name} (English only, replaced)\n`);
		}
	}
	for (const file of WHISPER_CPP.files) {
		const dest = path.join(DIR, ...WHISPER_CPP.repo.split("/"), "resolve", "main", file.name);
		total += file.size;
		let present = false;
		try {
			present = fs.statSync(dest).size === file.size;
		} catch {
			/* not there */
		}
		if (present) continue;
		if (verifyOnly) {
			missing.push(`${WHISPER_CPP.repo}/${file.name}`);
			continue;
		}
		process.stdout.write(`[desktop:models] ${WHISPER_CPP.repo}/${file.name} (${(file.size / 1048576).toFixed(1)} MB)\n`);
		await download(`${HF}/${WHISPER_CPP.repo}/resolve/${WHISPER_CPP.commit}/${file.name}`, dest, file.size);
		const sum = await sha256Of(dest);
		if (sum !== file.sha256) {
			fs.rmSync(dest, { force: true });
			throw new Error(`${file.name}: checksum ${sum} is not the pinned ${file.sha256}; the file was deleted`);
		}
		fetched += file.size;
	}
}
for (const row of wanted) {
	const files = filesToKeep(row, await listRepo(row.repo, row.revision));
	for (const name of row.bigAllow ?? []) {
		if (!files.some((file) => file.path === name)) throw new Error(`${row.repo} has no ${name}`);
	}
	for (const file of files) {
		const dest = path.join(DIR, ...row.repo.split("/"), "resolve", row.revision, ...file.path.split("/"));
		total += file.size;
		let present = false;
		try {
			present = fs.statSync(dest).size === file.size;
		} catch {
			/* not there */
		}
		if (present) continue;
		if (verifyOnly) {
			missing.push(`${row.repo}/${file.path}`);
			continue;
		}
		process.stdout.write(`[desktop:models] ${row.repo}/${file.path} (${(file.size / 1048576).toFixed(1)} MB)\n`);
		await download(`${HF}/${row.repo}/resolve/${row.revision}/${file.path}`, dest, file.size);
		fetched += file.size;
	}
}

if (verifyOnly && missing.length) {
	console.error(`[desktop:models] ${missing.length} files missing or short:\n  ${missing.slice(0, 20).join("\n  ")}`);
	process.exit(1);
}
console.log(
	`[desktop:models] ${wanted.map((row) => row.label).join(" + ")}: ${(total / 1048576).toFixed(0)} MB in ${path.relative(ROOT, DIR)}${verifyOnly ? " (verified)" : `, ${(fetched / 1048576).toFixed(0)} MB downloaded now`}`,
);
