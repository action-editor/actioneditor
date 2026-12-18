#!/usr/bin/env tsx
/**
 * Backfill built-in ShotStack templates so their caption assets use the
 * `rich-caption` shape sourced from a per-word SRT file.
 *
 * For every `is_builtin = true` template:
 *   1. Find caption assets (`caption` / `rich-caption`) and their word timings
 *      (from the inert `__CFS_CAPTION_*` merge metadata, or legacy inline words).
 *   2. Generate a per-word SRT and upload it to the shared HighLevel location
 *      (the site's sharedGhlLocationId setting).
 *   3. Set the asset `src` + a `CAPTION_SRT_<n>` merge fallback, migrate the
 *      asset type to `rich-caption`, and stash words in `__CFS_CAPTION_*`.
 *   4. Write back `edit` + `caption_srt_assets`.
 *
 * Idempotent: unchanged captions (matching `srtHash`) reuse the stored URL and
 * skip the upload, so the script is safe to re-run.
 *
 * Required env:
 *   PUBLIC_SUPABASE_URL
 *   SUPABASE_SERVICE_ROLE_KEY
 *
 * Usage:
 *   pnpm dotenv -e .env.local -- tsx scripts/migrate-builtin-captions-to-srt.ts
 *   pnpm dotenv -e .env.local -- tsx scripts/migrate-builtin-captions-to-srt.ts --dry-run
 *   pnpm dotenv -e .env.local -- tsx scripts/migrate-builtin-captions-to-srt.ts --slug=ad-apple-notes
 */

import {
	hashCaptionWords,
	hashString,
	readCaptionMeta,
	textToSrtSingleCue,
	wordsToSrtPerWord,
	writeCaptionMeta,
	writeCaptionSrtFallback,
	type CaptionWord,
} from "@/lib/caption/srt";
import { uploadCaptionSrtShared } from "@/lib/caption/srt-storage";
import type { CaptionSrtAsset } from "@/lib/caption/srt-sync";
import { getServiceSupabase } from "@/lib/supabase/service";

const DRY_RUN = process.argv.includes("--dry-run");
const SLUG_ARG = process.argv.find((a) => a.startsWith("--slug="));
const SLUG_FILTER = SLUG_ARG ? SLUG_ARG.slice("--slug=".length) : null;

interface AssetLike {
	type?: string;
	src?: string;
	text?: string;
	words?: unknown;
	[key: string]: unknown;
}

function resolveLength(val: unknown): number {
	if (typeof val === "number" && Number.isFinite(val)) return val;
	if (typeof val === "string") {
		const n = Number(val);
		if (Number.isFinite(n)) return n;
	}
	return 5;
}

/** Process one template's edit. Returns updated assets + whether it changed. */
async function processTemplate(
	edit: Record<string, unknown>,
): Promise<{ captionAssets: CaptionSrtAsset[]; changed: boolean }> {
	const out: { captionAssets: CaptionSrtAsset[]; changed: boolean } = { captionAssets: [], changed: false };
	const timeline = edit?.timeline as { tracks?: unknown } | undefined;
	const tracks = timeline && Array.isArray(timeline.tracks) ? (timeline.tracks as Array<{ clips?: unknown }>) : [];
	if (tracks.length === 0) return out;

	let srtIndex = 0;
	for (let ti = 0; ti < tracks.length; ti++) {
		const clips = Array.isArray(tracks[ti]?.clips)
			? (tracks[ti].clips as Array<{ asset?: AssetLike; length?: unknown }>)
			: [];
		for (let ci = 0; ci < clips.length; ci++) {
			const clip = clips[ci];
			const asset = clip?.asset;
			const type = typeof asset?.type === "string" ? asset.type.toLowerCase() : "";
			if (!asset || (type !== "caption" && type !== "rich-caption")) continue;

			const meta = readCaptionMeta(edit, ti, ci);
			let words: CaptionWord[] = [];
			if (Array.isArray(meta?.words) && meta!.words!.length > 0) {
				words = meta!.words as CaptionWord[];
			} else if (Array.isArray(asset.words) && (asset.words as unknown[]).length > 0) {
				words = asset.words as CaptionWord[];
			}

			const text = typeof asset.text === "string" ? asset.text : "";
			const clipLen = resolveLength(clip.length);
			const srt = words.length > 0 ? wordsToSrtPerWord(words) : textToSrtSingleCue(text, clipLen);
			if (!srt) continue;

			const wordHash = words.length > 0 ? hashCaptionWords(words) : hashString(`${text}|${Math.round(clipLen * 1000)}`);

			// De-dupe: caption already uploaded with the same content.
			if (meta?.srtHash === wordHash && meta?.srtUrl) {
				if (asset.src !== meta.srtUrl) {
					asset.src = meta.srtUrl;
					out.changed = true;
				}
				asset.type = "rich-caption";
				delete asset.words;
				srtIndex += 1;
				out.captionAssets.push({
					trackIndex: ti,
					clipIndex: ci,
					srtUrl: meta.srtUrl,
					ghlMediaId: null,
					storageType: "reused",
					wordHash,
				});
				continue;
			}

			if (DRY_RUN) {
				console.log(`    [dry-run] would upload SRT for track ${ti} clip ${ci} (${words.length} words, hash ${wordHash})`);
				srtIndex += 1;
				continue;
			}

			const upload = await uploadCaptionSrtShared({ srt, hash: wordHash });

			asset.type = "rich-caption";
			asset.src = upload.url;
			delete asset.words;
			writeCaptionMeta(edit as { merge?: Array<{ find: string; replace: unknown }> }, ti, ci, {
				...(meta ?? {}),
				words,
				srtHash: wordHash,
				srtUrl: upload.url,
			});
			writeCaptionSrtFallback(edit as { merge?: Array<{ find: string; replace: unknown }> }, srtIndex, upload.url);
			srtIndex += 1;

			out.changed = true;
			out.captionAssets.push({
				trackIndex: ti,
				clipIndex: ci,
				srtUrl: upload.url,
				ghlMediaId: upload.ghlMediaId,
				storageType: upload.storageType,
				wordHash,
			});
			console.log(`    ↑ uploaded SRT for track ${ti} clip ${ci} (${upload.storageType}) → ${upload.url}`);
		}
	}

	return out;
}

async function main() {
	const supabase = getServiceSupabase();

	let query = supabase
		.from("shotstack_templates")
		.select("id, source_path, name, edit, caption_srt_assets")
		.eq("is_builtin", true);
	if (SLUG_FILTER) query = query.eq("source_path", SLUG_FILTER);

	const { data: rows, error } = await query;
	if (error) {
		console.error("[migrate-captions] Failed to load built-in templates:", error.message);
		process.exit(1);
	}
	if (!rows || rows.length === 0) {
		console.log("[migrate-captions] No built-in templates found.");
		return;
	}

	console.log(`[migrate-captions] ${DRY_RUN ? "(dry-run) " : ""}Processing ${rows.length} built-in templates…`);

	let updated = 0;
	for (const row of rows as Array<{ id: string; source_path: string | null; name: string | null; edit: unknown }>) {
		const label = row.source_path || row.name || row.id;
		const edit = (row.edit && typeof row.edit === "object" ? row.edit : {}) as Record<string, unknown>;
		console.log(`  • ${label}`);

		let result: { captionAssets: CaptionSrtAsset[]; changed: boolean };
		try {
			result = await processTemplate(edit);
		} catch (err) {
			console.error(`    ✖ caption processing failed for ${label}:`, err);
			continue;
		}

		if (result.captionAssets.length === 0) {
			console.log("    (no captions)");
			continue;
		}

		if (DRY_RUN) {
			console.log(`    [dry-run] ${result.captionAssets.length} caption asset(s) would be linked.`);
			continue;
		}

		if (!result.changed) {
			console.log(`    ✓ already up to date (${result.captionAssets.length} caption asset(s)).`);
			continue;
		}

		const { error: updateErr } = await supabase
			.from("shotstack_templates")
			.update({ edit, caption_srt_assets: result.captionAssets, updated_at: new Date().toISOString() })
			.eq("id", row.id);
		if (updateErr) {
			console.error(`    ✖ update failed for ${label}:`, updateErr.message);
			continue;
		}
		updated += 1;
		console.log(`    ✔ updated (${result.captionAssets.length} caption asset(s)).`);
	}

	console.log(`[migrate-captions] Done. Updated ${updated}/${rows.length} templates.`);
}

main().catch((err) => {
	console.error("[migrate-captions] Fatal:", err);
	process.exit(1);
});
