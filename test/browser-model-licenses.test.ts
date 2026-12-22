/**
 * Every model a browser downloads (the website, the Claude artifact, the
 * desktop app's editor) has an entry in third-party/assets.json whose
 * `models` names its Hugging Face repository, so /licenses lists it.
 * scripts/licenses/check.mjs covers files under public/ only; models come
 * from Hugging Face at run time and were missed until 21 December 2026.
 *
 * The scan reads the code for Hugging Face repository names (owner/repo),
 * from huggingface.co addresses and from the owners models come from.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import test from "node:test";

const ROOT = new URL("..", import.meta.url).pathname;
/** Browser code and the desktop app (its ComfyUI models go into the person's own ComfyUI, and are listed all the same). */
const DIRS = ["lib", "packages/actioneditor-editor", "components", "src", "scripts/artifact", "desktop/src"];
const OWNERS =
	"Xenova|onnx-community|opencv|fal|Snowflake|csukuangfj|mlc-ai|microsoft|Qwen|HuggingFaceTB|ICIJ|SWHL|unsloth|bartowski|BAAI|ResembleAI|hexgrad|pyannote|Marqo|nvidia|openai|hustvl|Wan-AI|Comfy-Org|QuantStack|city96|lightx2v|black-forest-labs|stabilityai|ggerganov";
/** owner/repo names in the code that are not models. */
const NOT_MODELS = new Set(["mlc-ai/web-llm", "openai/whisper", "PaddlePaddle/PaddleOCR"]);

function globMatch(glob: string, value: string): boolean {
	const re = new RegExp(`^${glob.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}$`, "i");
	return re.test(value);
}

function reposInCode(): string[] {
	const out = execFileSync(
		"git",
		["grep", "-hoE", `(huggingface\\.co/[A-Za-z0-9_-]+/[A-Za-z0-9._-]+|(^|[^A-Za-z0-9_/-])(${OWNERS})/[A-Za-z0-9._-]+)`, "--", ...DIRS, ":!*.test.ts", ":!*.md"],
		{ cwd: ROOT, encoding: "utf8", maxBuffer: 1e8 },
	);
	const repos = new Set<string>();
	for (const line of out.split("\n")) {
		const m = /^[^A-Za-z0-9_/-]?(?:huggingface\.co\/)?([A-Za-z0-9_-]+)\/([A-Za-z0-9._-]+?)\.?$/.exec(line.trim());
		if (!m) continue;
		const repo = `${m[1]}/${m[2]}`;
		// Paths inside a repository (resolve/, api/, a file name) and route names are not repositories.
		if (/^(api|spaces|datasets|docs|oauth|settings)\//.test(repo) || /\.(ts|tsx|mjs|js|json|onnx|gguf)$/.test(m[2])) continue;
		// ComfyUI node packs are GitHub code with their own entries (desktop-comfy-*), not models.
		if (NOT_MODELS.has(repo) || /^ComfyUI-/.test(m[2])) continue;
		repos.add(repo);
	}
	return [...repos].sort();
}

test("every Hugging Face model the code loads has a license entry", () => {
	const assets = JSON.parse(fs.readFileSync(`${ROOT}third-party/assets.json`, "utf8")).assets as Array<{
		id: string;
		models?: string[];
	}>;
	const globs = assets.flatMap((a) => a.models ?? []);
	const repos = reposInCode();
	assert.ok(repos.includes("onnx-community/Kokoro-82M-v1.0-ONNX"), `the scan finds no models: ${repos.join(", ")}`);
	const missing = repos.filter((r) => !globs.some((g) => globMatch(g, r)));
	assert.deepEqual(missing, [], "add an entry (with `models`) to third-party/assets.json for each of these");
});

test("every model file the desktop app's Local AI checklist downloads has a license entry", async () => {
	const { LOCAL_AI_FEATURES, VISION_MODEL_FILES } = await import("../lib/desktop/comfy/features");
	const { GGUF_SWAPS } = await import("../lib/desktop/comfy/variants");
	const assets = JSON.parse(fs.readFileSync(`${ROOT}third-party/assets.json`, "utf8")).assets as Array<{ models?: string[] }>;
	const globs = assets.flatMap((a) => a.models ?? []);
	const urls = [
		...LOCAL_AI_FEATURES.flatMap((f) => f.files.map((m) => m.url)),
		...VISION_MODEL_FILES.map((m) => m.url),
		...Object.values(GGUF_SWAPS).map((s) => s.file.url),
	].filter((u): u is string => !!u);
	const repos = [...new Set(urls.map((u) => /huggingface\.co\/([^/]+\/[^/]+)\/resolve\//.exec(u)?.[1]).filter((r): r is string => !!r))].sort();
	assert.ok(repos.length > 8, `the desktop checklist names too few models: ${repos.join(", ")}`);
	const missing = repos.filter((r) => !globs.some((g) => globMatch(g, r)));
	assert.deepEqual(missing, [], "add an entry (with `models`) to third-party/assets.json for each of these");
});
