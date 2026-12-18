/**
 * The list of model files the "Fast Start" AWS image downloads on its first boot
 * (workers/aws/ai-image-video/ec-models-fetch.py): every file under the model store with its size,
 * SHA-256 and group (workers/gpu-panel/model-download.mjs), and every symlink (the
 * Hugging Face cache's snapshots point into its blobs).
 *
 *   node workers/aws/ai-image-video/models-manifest.mjs /var/lib/ec-models > models-manifest.json
 *
 * workers/aws/ai-image-video/build-ami.sh upload-models runs it, then uploads each file to the models
 * bucket under models/<version>/<path> next to the manifest.
 */

import { createHash } from "node:crypto";
import { createReadStream, lstatSync, readdirSync, readlinkSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { groupForPath } from "../../gpu-panel/model-download.mjs";

/** Every file and symlink under root, sorted; dot files at the top level (the downloader's own) left out. */
export function walk(root, fs = { lstatSync, readdirSync, readlinkSync }) {
	const out = [];
	const visit = (dir) => {
		for (const name of fs.readdirSync(dir).sort()) {
			const full = join(dir, name);
			const rel = relative(root, full);
			if (dir === root && name.startsWith(".")) continue;
			const st = fs.lstatSync(full);
			if (st.isSymbolicLink()) out.push({ path: rel, link: fs.readlinkSync(full) });
			else if (st.isDirectory()) visit(full);
			else if (st.isFile()) out.push({ path: rel, size: st.size });
		}
	};
	visit(root);
	return out;
}

export function sha256File(path) {
	return new Promise((resolve, reject) => {
		const hash = createHash("sha256");
		createReadStream(path, { highWaterMark: 8 << 20 })
			.on("data", (chunk) => hash.update(chunk))
			.on("error", reject)
			.on("end", () => resolve(hash.digest("hex")));
	});
}

/**
 * The manifest for root: files with size, sha256 and group; links as they are.
 * @param {string} root
 * @param {{ version?: string, hash?: (path: string) => Promise<string>, list?: (root: string) => Array<{ path: string, size?: number, link?: string }> }} [options]
 */
export async function buildManifest(root, { version, hash = sha256File, list = walk } = {}) {
	const entries = list(root);
	const files = [];
	const links = [];
	for (const entry of entries) {
		if (entry.link !== undefined) {
			links.push({ path: entry.path, link: entry.link });
			continue;
		}
		files.push({ path: entry.path, size: Number(entry.size), sha256: await hash(join(root, entry.path)), group: groupForPath(entry.path) });
	}
	const totalBytes = files.reduce((n, f) => n + f.size, 0);
	return { version, createdAt: new Date().toISOString(), totalBytes, files, links };
}

const self = fileURLToPath(import.meta.url);
if (process.argv[1] === self) {
	const root = process.argv[2] || "/var/lib/ec-models";
	const version = process.argv[3] || "v1";
	buildManifest(root, { version })
		.then((m) => process.stdout.write(`${JSON.stringify(m, null, 1)}\n`))
		.catch((err) => {
			console.error(err?.message || err);
			process.exit(1);
		});
}
