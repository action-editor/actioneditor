import type { SupabaseClient } from "@supabase/supabase-js";
import { cocoLabelForObjectName, normalizeCocoLabel } from "./coco-labels";
import {
	clusterKey,
	isEntityVisionProvider,
} from "./entity-refs";
import { VISION_READ_STATUSES } from "./persist";
import { listSegmentStatuses } from "./segments";
import type { AppearsInFile, VisionFileStatus } from "./types";

export { sortByVisionCluster } from "./sort";

function fileKey(provider: string, fileId: string): string {
	return `${provider}::${fileId}`;
}

export async function listVisionStatuses(
	supabase: SupabaseClient,
	userId: string,
	files: Array<{ provider: string; fileId: string }>,
): Promise<VisionFileStatus[]> {
	if (!files.length) return [];
	const fileIds = [...new Set(files.map((f) => f.fileId))];
	const wanted = new Set(files.map((f) => fileKey(f.provider, f.fileId)));
	const { data: rows } = await supabase
		.from("source_vision_index")
		.select("provider, provider_file_id, status, labels, error")
		.eq("user_id", userId)
		.in("provider_file_id", fileIds);
	const scopedRows = (rows ?? []).filter((r) =>
		wanted.has(fileKey(String(r.provider), String(r.provider_file_id))),
	);
	const byKey = new Map(
		scopedRows.map((r) => [
			fileKey(String(r.provider), String(r.provider_file_id)),
			r,
		]),
	);
	const mine = new Set(wanted);
	const matchSelect =
		"from_provider, from_file_id, from_cluster_id, to_provider, to_file_id";
	const [fromMatches, toMatches] = await Promise.all([
		supabase
			.from("source_character_matches")
			.select(matchSelect)
			.in("from_file_id", fileIds),
		supabase
			.from("source_character_matches")
			.select(matchSelect)
			.in("to_file_id", fileIds),
	]);
	const allMatches = [...(fromMatches.data ?? []), ...(toMatches.data ?? [])];
	const clusterByFile = new Map<string, string>();
	for (const m of allMatches ?? []) {
		const from = fileKey(String(m.from_provider), String(m.from_file_id));
		const to = fileKey(String(m.to_provider), String(m.to_file_id));
		if (!mine.has(from) && !mine.has(to)) continue;
		const cid = clusterKey(
			String(m.from_provider),
			String(m.from_file_id),
			Number(m.from_cluster_id) || 0,
		);
		if (!isEntityVisionProvider(String(m.from_provider)) && !clusterByFile.has(from)) {
			clusterByFile.set(from, cid);
		}
		if (!isEntityVisionProvider(String(m.to_provider)) && !clusterByFile.has(to)) {
			clusterByFile.set(to, cid);
		}
	}

	const segmentStatus = await listSegmentStatuses(supabase, files);
	return files.map((f) => {
		const row = byKey.get(fileKey(f.provider, f.fileId));
		return {
			provider: f.provider,
			fileId: f.fileId,
			status: (row?.status as VisionFileStatus["status"]) ?? "none",
			segmentStatus:
				segmentStatus.get(fileKey(f.provider, f.fileId)) ?? "none",
			labels: Array.isArray(row?.labels) ? (row?.labels as string[]) : [],
			clusterId: clusterByFile.get(fileKey(f.provider, f.fileId)) ?? null,
			error: row?.error ? String(row.error) : null,
		};
	});
}

export async function listObjectsForUser(
	supabase: SupabaseClient,
	userId: string,
): Promise<Array<{ label: string; fileCount: number }>> {
	const { data: mine } = await supabase
		.from("source_vision_index")
		.select("provider, provider_file_id, labels")
		.eq("user_id", userId)
		.in("status", [...VISION_READ_STATUSES]);
	const counts = new Map<string, Set<string>>();
	for (const row of mine ?? []) {
		const key = fileKey(String(row.provider), String(row.provider_file_id));
		for (const label of (row.labels as string[]) ?? []) {
			const n = normalizeCocoLabel(label);
			const set = counts.get(n) ?? new Set();
			set.add(key);
			counts.set(n, set);
		}
	}
	return [...counts.entries()]
		.map(([label, set]) => ({ label, fileCount: set.size }))
		.sort((a, b) => b.fileCount - a.fileCount || a.label.localeCompare(b.label));
}

export async function listCharactersForUser(
	supabase: SupabaseClient,
	userId: string,
): Promise<Array<{ clusterId: string; fileIds: string[]; kind: string }>> {
	const { data: mine } = await supabase
		.from("source_vision_index")
		.select("provider, provider_file_id")
		.eq("user_id", userId)
		.in("status", [...VISION_READ_STATUSES]);
	const allowed = new Set(
		(mine ?? []).map((r) => fileKey(String(r.provider), String(r.provider_file_id))),
	);
	const { data: matches } = await supabase
		.from("source_character_matches")
		.select("from_provider, from_file_id, from_cluster_id, to_provider, to_file_id, kind");
	const groups = new Map<string, { fileIds: Set<string>; kind: string }>();
	for (const m of matches ?? []) {
		const from = fileKey(String(m.from_provider), String(m.from_file_id));
		const to = fileKey(String(m.to_provider), String(m.to_file_id));
		if (!allowed.has(from) && !allowed.has(to)) continue;
		const id = clusterKey(
			String(m.from_provider),
			String(m.from_file_id),
			Number(m.from_cluster_id) || 0,
		);
		const g = groups.get(id) ?? { fileIds: new Set(), kind: String(m.kind) };
		g.fileIds.add(from);
		g.fileIds.add(to);
		groups.set(id, g);
	}
	return [...groups.entries()].map(([clusterId, g]) => ({
		clusterId,
		fileIds: [...g.fileIds],
		kind: g.kind,
	}));
}

function reachable(
	allowed: Set<string>,
	provider: string,
	fileId: string,
): boolean {
	return allowed.has(fileKey(provider, fileId));
}

export async function filesForAvatar(opts: {
	supabase: SupabaseClient;
	userId: string;
	avatarId: string;
	allowedFiles?: Array<{ provider: string; fileId: string; name?: string; url?: string }>;
}): Promise<AppearsInFile[]> {
	const allowed = new Set(
		(opts.allowedFiles ?? []).map((f) => fileKey(f.provider, f.fileId)),
	);
	const names = new Map(
		(opts.allowedFiles ?? []).map((f) => [
			fileKey(f.provider, f.fileId),
			f,
		]),
	);
	const mine = await userIndexedSourceKeys(opts.supabase, opts.userId);
	const { data } = await opts.supabase
		.from("source_character_matches")
		.select("to_provider, to_file_id, to_t_sec, score, kind, avatar_id, from_provider, from_file_id")
		.eq("avatar_id", opts.avatarId);
	const out: AppearsInFile[] = [];
	const seen = new Set<string>();
	for (const row of data ?? []) {
		const provider = String(row.to_provider);
		const fileId = String(row.to_file_id);
		if (isEntityVisionProvider(provider)) continue;
		if (!mine.has(fileKey(provider, fileId))) continue;
		if (opts.allowedFiles && !reachable(allowed, provider, fileId)) continue;
		const k = fileKey(provider, fileId);
		if (seen.has(k)) continue;
		seen.add(k);
		const meta = names.get(k);
		out.push({
			provider,
			fileId,
			name: meta?.name,
			url: meta?.url,
			tSec: Number(row.to_t_sec) || 0,
			score: Number(row.score) || 0,
			kind: row.kind === "face" ? "face" : "appearance",
		});
	}
	return out.sort((a, b) => b.score - a.score);
}

export async function userIndexedSourceKeys(
	supabase: SupabaseClient,
	userId: string,
): Promise<Set<string>> {
	const { data } = await supabase
		.from("source_vision_index")
		.select("provider, provider_file_id")
		.eq("user_id", userId)
		.eq("status", "done");
	return new Set(
		(data ?? [])
			.filter((r) => !isEntityVisionProvider(String(r.provider)))
			.map((r) => fileKey(String(r.provider), String(r.provider_file_id))),
	);
}

export async function filesForObject(opts: {
	supabase: SupabaseClient;
	userId: string;
	objectId?: string;
	cocoLabel?: string;
	allowedFiles?: Array<{ provider: string; fileId: string; name?: string; url?: string }>;
}): Promise<AppearsInFile[]> {
	const allowed = new Set(
		(opts.allowedFiles ?? []).map((f) => fileKey(f.provider, f.fileId)),
	);
	const names = new Map(
		(opts.allowedFiles ?? []).map((f) => [fileKey(f.provider, f.fileId), f]),
	);
	let label = opts.cocoLabel ? normalizeCocoLabel(opts.cocoLabel) : "";
	if (opts.objectId && !label) {
		const { data: obj } = await opts.supabase
			.from("user_objects")
			.select("name")
			.eq("id", opts.objectId)
			.maybeSingle();
		label = cocoLabelForObjectName(String(obj?.name ?? "")) ?? "";
		const { data: linked } = await opts.supabase
			.from("source_object_file_matches")
			.select("provider, provider_file_id, t_sec, score, coco_label")
			.eq("object_id", opts.objectId);
		if (linked?.length) {
			const mine = await userIndexedSourceKeys(opts.supabase, opts.userId);
			return dedupeAppears(
				linked.map((r) => {
					const provider = String(r.provider);
					const fileId = String(r.provider_file_id);
					const meta = names.get(fileKey(provider, fileId));
					return {
						provider,
						fileId,
						name: meta?.name,
						url: meta?.url,
						tSec: Number(r.t_sec) || 0,
						score: Number(r.score) || 0,
						kind: "object" as const,
						label: String(r.coco_label ?? label),
					};
				}),
				opts.allowedFiles ? allowed : mine,
			);
		}
	}
	if (!label) return [];
	const { data: mine } = await opts.supabase
		.from("source_vision_index")
		.select("provider, provider_file_id")
		.eq("user_id", opts.userId)
		.in("status", [...VISION_READ_STATUSES]);
	const mineSet = new Set(
		(mine ?? []).map((r) => fileKey(String(r.provider), String(r.provider_file_id))),
	);
	// Only this user's files, page by page: one response stops at 1000 rows, and "person" alone passes that.
	const tags: Array<{ provider: unknown; provider_file_id: unknown; t_sec: unknown; score: unknown; label: unknown }> = [];
	const mineIds = [...new Set((mine ?? []).map((r) => String(r.provider_file_id)))];
	for (let i = 0; i < mineIds.length; i += 200) {
		for (let from = 0; ; from += 1000) {
			const { data } = await opts.supabase
				.from("source_object_tags")
				.select("provider, provider_file_id, t_sec, score, label")
				.eq("label", label)
				.in("provider_file_id", mineIds.slice(i, i + 200))
				.order("provider_file_id")
				.order("t_sec")
				.range(from, from + 999);
			tags.push(...(data ?? []));
			if ((data ?? []).length < 1000) break;
		}
	}
	return dedupeAppears(
		tags
			.filter((t) => mineSet.has(fileKey(String(t.provider), String(t.provider_file_id))))
			.map((t) => {
				const provider = String(t.provider);
				const fileId = String(t.provider_file_id);
				const meta = names.get(fileKey(provider, fileId));
				return {
					provider,
					fileId,
					name: meta?.name,
					url: meta?.url,
					tSec: Number(t.t_sec) || 0,
					score: Number(t.score) || 0,
					kind: "object" as const,
					label,
				};
			}),
		opts.allowedFiles ? allowed : mineSet,
	);
}

function dedupeAppears(
	rows: AppearsInFile[],
	allowed: Set<string> | null,
): AppearsInFile[] {
	const seen = new Set<string>();
	const out: AppearsInFile[] = [];
	for (const row of rows.sort((a, b) => b.score - a.score)) {
		const k = fileKey(row.provider, row.fileId);
		if (allowed && !allowed.has(k)) continue;
		if (seen.has(k)) continue;
		seen.add(k);
		out.push(row);
	}
	return out;
}
