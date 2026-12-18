#!/usr/bin/env node
/**
 * The language and picture models the AWS editor runs on the machine
 * (llama-server through the desktop bridge), put where the desktop asset
 * server looks for them: <resources>/models/<mirror path of the URL>
 * (lib/desktop/model-mirror-map.ts). Apache-2.0 models only.
 *
 *   pnpm exec tsx workers/aws/editor/fetch-models.ts <resources dir>
 */
import fs from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { mirrorPathFor } from "../../../lib/desktop/model-mirror-map";

/** Each is in lib/llm/backends/model-catalog.ts (the 9B is the one exception); the editor asks for it by this exact address. */
export const EDITOR_MODELS = [
	// Qwen 3 0.6B and 1.7B, Qwen 3.5 4B, Qwen2.5 Coder 1.5B: Apache-2.0.
	"https://huggingface.co/unsloth/Qwen3-0.6B-GGUF/resolve/main/Qwen3-0.6B-Q4_K_M.gguf",
	"https://huggingface.co/unsloth/Qwen3-1.7B-GGUF/resolve/main/Qwen3-1.7B-Q4_K_M.gguf",
	"https://huggingface.co/unsloth/Qwen3.5-4B-GGUF/resolve/main/Qwen3.5-4B-Q4_K_M.gguf",
	// Qwen 3.5 9B: Apache-2.0. Not in the catalogue: machines with a 10 GB+ card run it in
	// place of the Director's 4B (lib/llm/backends/director-9b.ts).
	"https://huggingface.co/unsloth/Qwen3.5-9B-GGUF/resolve/main/Qwen3.5-9B-Q4_K_M.gguf",
	"https://huggingface.co/bartowski/Qwen2.5-Coder-1.5B-Instruct-GGUF/resolve/main/Qwen2.5-Coder-1.5B-Instruct-Q4_K_M.gguf",
	// Qwen3-VL 2B and its projector: Apache-2.0.
	"https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF/resolve/main/Qwen3VL-2B-Instruct-Q4_K_M.gguf",
	"https://huggingface.co/Qwen/Qwen3-VL-2B-Instruct-GGUF/resolve/main/mmproj-Qwen3VL-2B-Instruct-Q8_0.gguf",
];

async function main() {
	const root = process.argv[2];
	if (process.argv.includes("--dry")) {
		for (const url of EDITOR_MODELS) console.log(mirrorPathFor(url));
		return;
	}
	if (!root) throw new Error("usage: fetch-models.mjs <resources dir>");
	for (const url of EDITOR_MODELS) {
		const relative = mirrorPathFor(url);
		if (!relative) throw new Error(`no mirror path for ${url}`);
		const dest = path.join(root, "models", ...relative.split("/"));
		if (fs.existsSync(dest) && fs.statSync(dest).size > 1_000_000) {
			console.log(`have ${relative}`);
			continue;
		}
		fs.mkdirSync(path.dirname(dest), { recursive: true });
		console.log(`fetching ${url}`);
		const res = await fetch(url, { redirect: "follow" });
		if (!res.ok || !res.body) throw new Error(`${url}: ${res.status}`);
		await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(`${dest}.partial`));
		fs.renameSync(`${dest}.partial`, dest);
		console.log(`  ${(fs.statSync(dest).size / 2 ** 20).toFixed(0)} MB`);
	}
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exit(1);
});
