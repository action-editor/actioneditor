/**
 * Writes scripts/tanstack/browser-model-files.json: the model files the browser loads from
 * the `models` bucket of the site's own Supabase (PUBLIC_SUPABASE_URL), each with its source
 * on Hugging Face, size and SHA-256. /api/setup/models copies them (src/routes/api/setup/models.ts).
 *
 *   - Talking portraits: the flat pack `_packs/browser-talking-portrait/<file>` that
 *     packages/actioneditor-editor/services/browser-ai/model-bases.ts asks for, from the pinned
 *     repo in workers/ai-image-video/src/stack-plan.mjs (FLAT_PACKS).
 *   - The nudity check: NSFW_MODEL (lib/vision/nudenet-policy.ts) at its Hugging Face path.
 *
 * Only what the browser needs: the worker machines' models stay in the full mirror
 * (.github/workflows/mirror-models.yml). Run after either pin changes:
 *
 *   pnpm exec tsx scripts/tanstack/browser-model-files.mts
 */
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { basename } from "node:path";
import { fileURLToPath } from "node:url";
import * as nudenetPolicy from "../../lib/vision/nudenet-policy.ts";
// @ts-expect-error plain .mjs without types
import { FLAT_PACKS } from "../../workers/ai-image-video/src/stack-plan.mjs";

// The repo is CommonJS, so a .ts module arrives as a default export here.
const policy = ((nudenetPolicy as { default?: unknown }).default ?? nudenetPolicy) as typeof import("../../lib/vision/nudenet-policy.ts");
const NSFW_MODEL = policy.NSFW_MODEL;

const HF = "https://huggingface.co";
const OUT = fileURLToPath(new URL("./browser-model-files.json", import.meta.url));

type TreeEntry = { type: string; path: string; size: number; lfs?: { oid: string; size: number } };
type Pack = { repo: string; revision: string; pack: string; pathPrefixAllow?: string[]; rename?: Record<string, string> };
export type BrowserModelFile = { path: string; source: string; size: number; sha256: string };

async function tree(repo: string, revision: string): Promise<TreeEntry[]> {
	const res = await fetch(`${HF}/api/models/${repo}/tree/${revision}?recursive=1`);
	if (!res.ok) throw new Error(`list ${repo}@${revision}: ${res.status}`);
	return ((await res.json()) as TreeEntry[]).filter((e) => e.type === "file");
}

const resolveUrl = (repo: string, revision: string, path: string) =>
	`${HF}/${repo}/resolve/${revision}/${path.split("/").map(encodeURIComponent).join("/")}`;

/** Hugging Face gives the SHA-256 of large files; small ones are hashed here. */
async function sha256Of(entry: TreeEntry, url: string): Promise<string> {
	if (entry.lfs?.oid) return entry.lfs.oid;
	const res = await fetch(url);
	if (!res.ok) throw new Error(`fetch ${url}: ${res.status}`);
	return createHash("sha256").update(Buffer.from(await res.arrayBuffer())).digest("hex");
}

async function main() {
	const files: BrowserModelFile[] = [];
	for (const pack of FLAT_PACKS as Pack[]) {
		const entries = (await tree(pack.repo, pack.revision)).filter((e) =>
			pack.rename ? pack.rename[e.path] : (pack.pathPrefixAllow ?? []).some((p) => e.path.startsWith(p)),
		);
		const seen = new Set<string>();
		for (const e of entries) {
			const flat = pack.rename?.[e.path] ?? basename(e.path);
			if (seen.has(flat)) throw new Error(`_packs/${pack.pack}: two files named ${flat}`);
			seen.add(flat);
			const source = resolveUrl(pack.repo, pack.revision, e.path);
			files.push({ path: `_packs/${pack.pack}/${flat}`, source, size: e.size, sha256: await sha256Of(e, source) });
		}
	}

	const nsfw = (await tree(NSFW_MODEL.repo, NSFW_MODEL.revision)).find((e) => e.path === NSFW_MODEL.hfPath);
	if (!nsfw) throw new Error(`${NSFW_MODEL.repo}@${NSFW_MODEL.revision} has no ${NSFW_MODEL.hfPath}`);
	const nsfwSource = resolveUrl(NSFW_MODEL.repo, NSFW_MODEL.revision, NSFW_MODEL.hfPath);
	const nsfwSha = await sha256Of(nsfw, nsfwSource);
	if (nsfwSha !== NSFW_MODEL.sha256) throw new Error(`${NSFW_MODEL.hfPath}: SHA-256 differs from NSFW_MODEL.sha256`);
	files.push({
		path: `${NSFW_MODEL.repo}/resolve/${NSFW_MODEL.revision}/${NSFW_MODEL.hfPath}`,
		source: nsfwSource,
		size: nsfw.size,
		sha256: nsfwSha,
	});

	const body = { $comment: "Written by scripts/tanstack/browser-model-files.mts. Do not edit.", files };
	await writeFile(OUT, `${JSON.stringify(body, null, "\t")}\n`);
	const bytes = files.reduce((n, f) => n + f.size, 0);
	console.log(`${files.length} files, ${(bytes / 1e6).toFixed(0)} MB -> ${OUT}`);
}

await main();
