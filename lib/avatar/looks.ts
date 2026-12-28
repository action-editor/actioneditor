/**
 * Look tags on avatar stills (clothes, build, activity, action, location).
 *
 * Distinct from physique. A look-tag job must never carry
 * APPEARANCE_JOB_AVATAR_ARG — that writeback would store this JSON in
 * appearance_description.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
	type AvatarMediaRef,
	mergeAvatarSourceImages,
	parseMediaRefs,
} from "./types";
import { APPEARANCE_JOB_AVATAR_ARG } from "./appearance";
import { isAvatarMeshRef } from "./meshes";
import { OMIT_MINOR_ARG } from "../vision/understand";

export const AVATAR_LOOKS_JOB_ARG = "__avatarLooksTagFor";

/** Silhouette-glued garments do not recolor; pick a still that already has them. */
export function garmentBlocksRecolor(garment: string): boolean {
	return /wrap|corset|fishnet/i.test(garment);
}

export const AVATAR_LOOKS_QUESTION = [
	"Reply with JSON only, no markdown.",
	'{"top":"garment","topColor":"color","bottom":"garment","bottomColor":"color","build":0,"activity":"","action":"","location":""}',
	"top and bottom are the garment only (t-shirt, leggings), not the color.",
	"topColor and bottomColor are one lowercase color word.",
	"build is 0 (thinnest) to 100 (heaviest). Overstate an extreme build; do not round toward an average adult.",
	"action is the pose (standing, walking, sitting, lying).",
	"activity and location are where they are and what they are doing.",
	"Omit a key you cannot see.",
].join(" ");

export type AvatarLooksTarget = { avatarId: string; stillUrl: string };

export function looksTargetFromArgs(args: Record<string, unknown> | null | undefined): AvatarLooksTarget | null {
	const raw = args?.[AVATAR_LOOKS_JOB_ARG];
	if (!raw || typeof raw !== "object") return null;
	const o = raw as Record<string, unknown>;
	const avatarId = typeof o.avatarId === "string" ? o.avatarId.trim() : "";
	const stillUrl = typeof o.stillUrl === "string" ? o.stillUrl.trim() : "";
	if (!avatarId || !stillUrl.startsWith("http")) return null;
	if (args?.[APPEARANCE_JOB_AVATAR_ARG]) return null;
	return { avatarId, stillUrl };
}

function answerText(result: unknown): string {
	if (!result || typeof result !== "object") return "";
	const obj = result as Record<string, unknown>;
	const structured =
		obj.structured && typeof obj.structured === "object"
			? (obj.structured as Record<string, unknown>)
			: obj;
	if (typeof structured.answer === "string" && structured.answer.trim()) return structured.answer;
	if (typeof obj.text === "string") return obj.text;
	return "";
}

/** Pull look fields out of a vision `ask` answer. */
export function looksTagsFromVisionResult(result: unknown): Partial<AvatarMediaRef> | null {
	const text = answerText(result).trim();
	if (!text) return null;
	const fenced = text.match(/\{[\s\S]*\}/);
	if (!fenced) return null;
	let parsed: unknown;
	try {
		parsed = JSON.parse(fenced[0]);
	} catch {
		return null;
	}
	const refs = parseMediaRefs([{ ...((parsed ?? {}) as object), url: "https://looks.local/probe" }]);
	const row = refs[0];
	if (!row) return null;
	const tags: Partial<AvatarMediaRef> = {};
	if (row.top) tags.top = row.top;
	if (row.topColor) tags.topColor = row.topColor;
	if (row.bottom) tags.bottom = row.bottom;
	if (row.bottomColor) tags.bottomColor = row.bottomColor;
	if (row.build !== undefined) tags.build = row.build;
	if (row.activity) tags.activity = row.activity;
	if (row.action) tags.action = row.action;
	if (row.location) tags.location = row.location;
	if (Object.keys(tags).length === 0) return null;
	return tags;
}

/** Pinned still wins. Otherwise the URL stored on the most templates, then the earliest row. */
export function markByteDuplicates(
	refs: AvatarMediaRef[],
	urlHits: ReadonlyMap<string, number> = new Map(),
): AvatarMediaRef[] {
	const groups = new Map<string, AvatarMediaRef[]>();
	for (const ref of refs) {
		if (!ref.contentHash) continue;
		const list = groups.get(ref.contentHash) ?? [];
		list.push(ref);
		groups.set(ref.contentHash, list);
	}
	const canonicalByHash = new Map<string, string>();
	for (const [hash, list] of groups) {
		if (list.length < 2) continue;
		const pinned = list.find((row) => row.pinned);
		const ranked = [...list].sort(
			(a, b) => (urlHits.get(b.url) ?? 0) - (urlHits.get(a.url) ?? 0),
		);
		const popular = ranked.find((row) => (urlHits.get(row.url) ?? 0) > 0);
		canonicalByHash.set(hash, (pinned ?? popular ?? list[0]).url);
	}
	return refs.map((ref) => {
		if (!ref.contentHash) return ref;
		const canonical = canonicalByHash.get(ref.contentHash);
		if (!canonical || canonical === ref.url) {
			if (!ref.duplicateOf) return ref;
			const { duplicateOf: _drop, ...rest } = ref;
			return rest;
		}
		return { ...ref, duplicateOf: canonical };
	});
}

export function countExactUrls(value: unknown, counts: Map<string, number>): void {
	if (typeof value === "string") {
		if (!value.startsWith("http")) return;
		counts.set(value, (counts.get(value) ?? 0) + 1);
		return;
	}
	if (Array.isArray(value)) {
		for (const item of value) countExactUrls(item, counts);
		return;
	}
	if (value && typeof value === "object") {
		for (const child of Object.values(value as Record<string, unknown>)) countExactUrls(child, counts);
	}
}
export function aliasMapFromRefs(refs: AvatarMediaRef[]): Map<string, string> {
	const aliases = new Map<string, string>();
	for (const ref of refs) {
		if (ref.duplicateOf && ref.url && ref.url !== ref.duplicateOf) aliases.set(ref.url, ref.duplicateOf);
	}
	return aliases;
}

/** Follow duplicateOf links. A missed template rewrite still plays the canonical still. */
export function resolveMediaUrl(url: string, aliases: ReadonlyMap<string, string>): string {
	const seen = new Set<string>();
	let current = url;
	while (aliases.has(current) && !seen.has(current)) {
		seen.add(current);
		current = aliases.get(current) ?? current;
	}
	return current;
}

/** Replace string values that equal a duplicate URL. Does not substring-replace. */
export function rewriteExactUrls(value: unknown, aliases: ReadonlyMap<string, string>): unknown {
	if (typeof value === "string") return resolveMediaUrl(value, aliases);
	if (Array.isArray(value)) return value.map((item) => rewriteExactUrls(item, aliases));
	if (value && typeof value === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
			out[key] = rewriteExactUrls(child, aliases);
		}
		return out;
	}
	return value;
}

export function nextUntaggedLooks(
	refs: AvatarMediaRef[],
	inFlight: ReadonlySet<string>,
	limit: number,
): AvatarMediaRef[] {
	const out: AvatarMediaRef[] = [];
	const cap = Math.max(0, Math.min(100, Math.floor(limit)));
	for (const ref of refs) {
		if (out.length >= cap) break;
		if (!ref.url.startsWith("http")) continue;
		// The character GLB is not a still. ffmpeg cannot read it, so it never gets tagged.
		if (isAvatarMeshRef(ref)) continue;
		if (ref.duplicateOf) continue;
		if (ref.inspectedAt) continue;
		if (inFlight.has(ref.url)) continue;
		out.push(ref);
	}
	return out;
}

export function inFlightLookUrls(
	jobs: Array<{ args?: unknown; status?: unknown }>,
	avatarId: string,
): Set<string> {
	const urls = new Set<string>();
	for (const job of jobs) {
		const status = job.status;
		if (status !== "pending" && status !== "running") continue;
		const args = job.args && typeof job.args === "object" ? (job.args as Record<string, unknown>) : null;
		const target = looksTargetFromArgs(args);
		if (!target || target.avatarId !== avatarId) continue;
		urls.add(target.stillUrl);
	}
	return urls;
}

type ServiceSupabase = SupabaseClient;

export async function syncAvatarLooksFromJob(opts: {
	supabase: ServiceSupabase;
	args: Record<string, unknown>;
	result: unknown;
	status: "done" | "error";
}): Promise<boolean> {
	const target = looksTargetFromArgs(opts.args);
	if (!target) return false;
	if (opts.status !== "done") return false;
	const tags = looksTagsFromVisionResult(opts.result);
	if (!tags) return false;
	const { data, error } = await opts.supabase
		.from("user_avatars")
		.select("source_images")
		.eq("id", target.avatarId)
		.maybeSingle();
	if (error || !data) return false;
	const existing = parseMediaRefs(data.source_images);
	if (!existing.some((row) => row.url === target.stillUrl)) return false;
	const incoming = existing.map((row) =>
		row.url === target.stillUrl
			? { ...row, ...tags, inspectedAt: new Date().toISOString() }
			: row,
	);
	const merged = mergeAvatarSourceImages(existing, incoming).map((row) => {
		if (row.url !== target.stillUrl || !row.looksSkipped) return row;
		const { looksSkipped: _drop, ...rest } = row;
		return rest;
	});
	const { error: writeErr } = await opts.supabase
		.from("user_avatars")
		.update({ source_images: merged })
		.eq("id", target.avatarId);
	return !writeErr;
}

export async function enqueueAvatarLooksInspect(opts: {
	supabase: ServiceSupabase;
	userId: string;
	avatarId: string;
	limit: number;
	/** The pipeline whose run asks: its account may then tag an avatar one of its editors put there. */
	pipelineId?: string;
	/** Extra args on the last queued still, so a wake can continue after pose tags land. */
	after?: Record<string, unknown>;
}): Promise<{ jobIds: string[]; queued: number }> {
	const limit =
		opts.limit === 100 ? 100 : opts.limit === 50 ? 50 : Math.max(1, Math.min(8, Math.floor(opts.limit) || 1));
	const { data } = await opts.supabase
		.from("user_avatars")
		.select("source_images")
		.eq("id", opts.avatarId)
		.maybeSingle();
	const refs = parseMediaRefs(data?.source_images);
	const { data: jobs } = await opts.supabase
		.from("mcp_jobs")
		.select("args,status")
		.eq("user_id", opts.userId)
		.eq("tool", "media_understand")
		.in("status", ["pending", "running"])
		.limit(400);
	const inFlight = inFlightLookUrls(jobs ?? [], opts.avatarId);
	const picks = nextUntaggedLooks(refs, inFlight, limit);
	const jobIds: string[] = [];
	for (let i = 0; i < picks.length; i++) {
		const still = picks[i];
		const last = i === picks.length - 1;
		const { data: job, error } = await opts.supabase
			.from("mcp_jobs")
			.insert({
				user_id: opts.userId,
				tool: "media_understand",
				args: {
					mode: "ask",
					question: AVATAR_LOOKS_QUESTION,
					images: [still.url],
					__workerOnly: true,
					__sidecarJob: true,
					[OMIT_MINOR_ARG]: true,
					[AVATAR_LOOKS_JOB_ARG]: {
						avatarId: opts.avatarId,
						stillUrl: still.url,
						...(opts.pipelineId ? { pipelineId: opts.pipelineId } : {}),
					},
					...(last && opts.after ? opts.after : {}),
				},
				status: "pending",
				attempts: 0,
			})
			.select("id")
			.maybeSingle();
		if (error || !job?.id) continue;
		jobIds.push(job.id as string);
	}
	return { jobIds, queued: jobIds.length };
}
