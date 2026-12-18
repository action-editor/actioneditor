/**
 * A Free account's credit follows the file, not its address or the work done
 * on it. The ref is the file's size and sampled fingerprint
 * (lib/source/bundle/fingerprint.ts, the same one an upload records): three
 * megabytes read from the URL the box will process. So the same file is one
 * credit however it is linked (a re-signed link, a download link with a
 * token in its path, a move to another folder), a copy uploaded again is the
 * same credit, and a different file sent under a file id already charged is a
 * new one. Transcription and vision indexing key the same file the same way,
 * and the pool counts a file once across both (consume_trial_credit,
 * supabase/schema.sql): a file
 * transcribed and then indexed, or the other way round, is one credit.
 *
 * Read only for a Free account about to spend a credit: the fleet gate
 * (lib/fleet/entitlement-gate.ts) hands chargesKeyedOnContent to
 * trialCoversJob. The bytes come from the file's host, never our database.
 * When the host does not answer byte ranges, or the read fails, the charge
 * keeps the address ref (lib/job/requirements.ts trialCreditsForJob).
 *
 * Server only: the reads resolve names and open sockets (lib/util/url-bytes.ts).
 */

import type { TrialCharge } from "@/lib/job/requirements";
import { FINGERPRINT_SAMPLE_BYTES, sampledFingerprint } from "@/lib/source/bundle/fingerprint";
import { readUrlRange, type UrlRange } from "@/lib/util/url-bytes";

/** Reads bytes `start`..`end` (inclusive) of `url`. */
export type RangeReader = (url: string, start: number, end: number) => Promise<UrlRange>;

/** Each of the three reads; a host this slow keeps the address ref. */
const RANGE_TIMEOUT_MS = 8_000;

const defaultReader: RangeReader = (url, start, end) => readUrlRange(url, start, end, { timeoutMs: RANGE_TIMEOUT_MS });

/** `content:<size>:<fingerprint>` for the file at `url`, or null when it cannot be read in ranges. */
export async function contentRefOfUrl(url: string, read: RangeReader = defaultReader): Promise<string | null> {
	if (!/^https?:\/\//i.test(url)) return null;
	try {
		const sample = FINGERPRINT_SAMPLE_BYTES;
		const first = await read(url, 0, sample - 1);
		const size = first.total;
		if (!(size > 0)) return null;
		const blob = {
			size,
			slice(start = 0, end = size) {
				const from = Math.min(Math.max(0, start), size);
				const to = Math.min(Math.max(from, end), size);
				return {
					async arrayBuffer(): Promise<ArrayBuffer> {
						if (to <= from) return new ArrayBuffer(0);
						// The head was read already.
						if (from === 0 && to <= first.bytes.byteLength) return first.bytes.slice(0, to);
						const part = await read(url, from, to - 1);
						if (part.total !== size) throw new Error("the file changed between reads");
						return part.bytes;
					},
				} as Blob;
			},
		};
		const fingerprint = await sampledFingerprint(blob);
		return fingerprint ? `content:${size}:${fingerprint}` : null;
	} catch {
		return null;
	}
}

/** Refs already worked out, by URL: the passes of one vision index, and a box asking again, read nothing more. */
const byUrl = new Map<string, { ref: string | null; at: number }>();
const BY_URL_MAX = 500;
const BY_URL_TTL_MS = 15 * 60_000;

/** {@link contentRefOfUrl}, remembered per URL for a while. */
export async function contentRefCached(url: string, read?: RangeReader): Promise<string | null> {
	const hit = byUrl.get(url);
	if (hit && Date.now() - hit.at < BY_URL_TTL_MS) return hit.ref;
	const ref = await contentRefOfUrl(url, read);
	byUrl.delete(url);
	if (byUrl.size >= BY_URL_MAX) byUrl.delete(byUrl.keys().next().value as string);
	byUrl.set(url, { ref, at: Date.now() });
	return ref;
}

/** Files of one vision job read for a content ref; the rest keep the id ref. */
export const CONTENT_REF_MAX_FILES = 10;

const VISION_TOOLS = new Set([
	"source_index_vision",
	"source_index_segments",
	"source_index_moments",
	"source_index_speakers",
	"source_embed_cards",
]);

const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");

/**
 * A job's charges keyed on the files' content: the same file is one credit
 * however it is linked or uploaded again, and whether it is transcribed or
 * indexed. Other jobs, and a file that cannot be read in ranges, keep the
 * charges they came with (lib/job/requirements.ts trialCreditsForJob).
 */
export async function chargesKeyedOnContent(
	job: { id?: string; tool: string; args: Record<string, unknown> },
	charges: TrialCharge[],
	read?: RangeReader,
): Promise<TrialCharge[]> {
	if (job.tool === "source_transcribe") {
		const url = text(job.args.url);
		if (!url) return charges;
		const ref = await contentRefCached(url, read);
		return ref ? charges.map((c) => (c.bucket === "cloud_transcribe" ? { ...c, ref } : c)) : charges;
	}
	if (!VISION_TOOLS.has(job.tool)) return charges;
	const files = (Array.isArray(job.args.files) ? job.args.files : []).map((f) => (f ?? {}) as Record<string, unknown>);
	const reindex = text(job.args.__reindex);
	// The ref trialCreditsForJob gave each file, and the file's content ref.
	const idRef = (f: Record<string, unknown>) => `${text(f.provider)}:${text(f.creditFileId) || text(f.fileId)}`;
	const contentOf = new Map<string, string>();
	let read_ = 0;
	for (const f of files) {
		// A later part of a split upload shares part 1's credit: only part 1 is read.
		if (text(f.creditFileId) || !text(f.fileId)) continue;
		const key = idRef(f);
		const url = text(f.url);
		if (contentOf.has(key) || !url || read_ >= CONTENT_REF_MAX_FILES) continue;
		read_++;
		const ref = await contentRefCached(url, read);
		if (ref) contentOf.set(key, ref);
	}
	if (!contentOf.size) return charges;
	const swap = new Map<string, string>();
	for (const [key, ref] of contentOf) {
		swap.set(reindex ? `reindex:${reindex}:${key}` : key, reindex ? `reindex:${reindex}:${ref}` : ref);
	}
	const out: TrialCharge[] = [];
	const seen = new Set<string>();
	for (const c of charges) {
		const ref = c.bucket === "vision_index" ? (swap.get(c.ref) ?? c.ref) : c.ref;
		const key = `${c.bucket}\u0000${ref}`;
		if (seen.has(key)) continue;
		seen.add(key);
		out.push({ ...c, ref });
	}
	return out;
}
