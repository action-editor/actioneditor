/**
 * When a look plate finishes, enqueue the compose. When the compose finishes,
 * stamp that ratio and render it. An empty plate is never the posted still.
 * Writes merge into the pipeline row so a sibling ratio or avatar is kept.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { createMergeRow } from "@/lib/bulk-generate/merge-data";
import { emptyTemplateGroup, normalizeBulkGenerate, type BulkGenerateConfig } from "@/lib/bulk-generate/types";
import { upsertGroup } from "@/lib/bulk-generate/template-groups";
import { COMPOSE_SIZE_PRESETS, composeUrlFromResult } from "@/lib/image/compose";
import { createTemplateForUser } from "@/lib/editor/template-routes";
import { insertJob } from "@/lib/fleet/job-offer";
import type { LookIdea } from "./look-ideas";
import { LOOK_ANCHOR_KEY } from "./avatar-look-slices";
import { enqueueGenerateRun } from "./enqueue-generate-run";

export const LOOK_COMPOSE_JOB_ARG = "__lookComposeFor";
export const LOOK_PLATE_JOB_ARG = "__lookPlateFor";

export type LookComposeTarget = {
	pipelineId: string;
	groupId: string;
	targetKey: string;
	ratioId?: string;
	avatarId?: string;
	replacesAnchor?: boolean;
	afterLooks: LookIdea[];
	reel?: boolean;
	personUrl?: string;
	composePrompt?: string;
	width?: number;
	height?: number;
};

function readTarget(raw: unknown): LookComposeTarget | null {
	if (!raw || typeof raw !== "object") return null;
	const o = raw as Record<string, unknown>;
	const pipelineId = typeof o.pipelineId === "string" ? o.pipelineId.trim() : "";
	const groupId = typeof o.groupId === "string" ? o.groupId.trim() : "";
	const targetKey = typeof o.targetKey === "string" && o.targetKey.trim() ? o.targetKey.trim() : "CLIP_SRC";
	if (!pipelineId || !groupId.startsWith("slice_look_")) return null;
	const ratioId = typeof o.ratioId === "string" && o.ratioId.trim() ? o.ratioId.trim() : undefined;
	const avatarId = typeof o.avatarId === "string" && o.avatarId.trim() ? o.avatarId.trim() : undefined;
	const personUrl = typeof o.personUrl === "string" && o.personUrl.startsWith("http") ? o.personUrl : undefined;
	const composePrompt = typeof o.composePrompt === "string" ? o.composePrompt : undefined;
	const width = Number(o.width);
	const height = Number(o.height);
	const afterLooks = Array.isArray(o.afterLooks)
		? o.afterLooks.flatMap((item) => {
				if (!item || typeof item !== "object") return [];
				const row = item as Record<string, unknown>;
				const activity = typeof row.activity === "string" ? row.activity.trim() : "";
				const location = typeof row.location === "string" ? row.location.trim() : "";
				if (!activity && !location) return [];
				return [{ activity: activity || location, location, keepClothes: row.keepClothes !== false }];
			})
		: [];
	return {
		pipelineId,
		groupId,
		targetKey,
		ratioId,
		avatarId,
		replacesAnchor: o.replacesAnchor === true,
		afterLooks,
		reel: o.reel === true,
		personUrl,
		composePrompt,
		width: Number.isFinite(width) && width > 0 ? width : undefined,
		height: Number.isFinite(height) && height > 0 ? height : undefined,
	};
}

export function lookComposeTargetFromArgs(
	args: Record<string, unknown> | null | undefined,
): LookComposeTarget | null {
	return readTarget(args?.[LOOK_COMPOSE_JOB_ARG]);
}

export function lookPlateTargetFromArgs(
	args: Record<string, unknown> | null | undefined,
): LookComposeTarget | null {
	return readTarget(args?.[LOOK_PLATE_JOB_ARG]);
}

export function lookCanvasSize(ratioId: string): { width: number; height: number } {
	const preset = COMPOSE_SIZE_PRESETS.find((item) => item.id === ratioId);
	return preset ? { width: preset.width, height: preset.height } : { width: 768, height: 1344 };
}

/** Full-frame still or reel bound to CLIP_SRC, used when the pipeline has no canvas to copy. */
export function lookCanvasEdit(
	width: number,
	height: number,
	reel: boolean,
	src = "",
): Record<string, unknown> {
	return {
		timeline: {
			background: "#000000",
			tracks: [
				{
					clips: [
						{
							asset: {
								type: reel ? "video" : "image",
								src: "{{ CLIP_SRC }}",
								fit: "cover",
							},
							start: 0,
							length: 5,
							fit: "cover",
						},
					],
				},
			],
		},
		output: { format: "mp4", fps: 30, size: { width, height } },
		merge: [{ find: "CLIP_SRC", replace: src }],
	};
}

/** True when a clip is bound to CLIP_SRC. An empty cloned timeline is not a look canvas. */
export function templateBindsClipSrc(edit: unknown): boolean {
	if (!edit || typeof edit !== "object") return false;
	const tracks = (edit as { timeline?: { tracks?: unknown } }).timeline?.tracks;
	if (!Array.isArray(tracks)) return false;
	for (const track of tracks) {
		const clips = (track as { clips?: unknown }).clips;
		if (!Array.isArray(clips)) continue;
		for (const clip of clips) {
			const row = clip as { asset?: { src?: unknown }; openreelMerge?: { key?: unknown } };
			const key = typeof row.openreelMerge?.key === "string" ? row.openreelMerge.key : "";
			if (key.toUpperCase() === "CLIP_SRC") return true;
			const src = row.asset?.src;
			if (typeof src === "string" && /\bCLIP_SRC\b/.test(src)) return true;
		}
	}
	return false;
}

/** Put the finished photo on the template so opening it shows the image. */
export function withLookClipSrc(edit: Record<string, unknown>, src: string): Record<string, unknown> {
	const url = src.trim();
	if (!/^https?:\/\//i.test(url)) return edit;
	const merge = Array.isArray(edit.merge) ? [...edit.merge] : [];
	const clipRows = merge.filter(
		(entry): entry is Record<string, unknown> =>
			!!entry &&
			typeof entry === "object" &&
			String((entry as Record<string, unknown>).find ?? "").trim().toUpperCase() === "CLIP_SRC",
	);
	if (clipRows.some((row) => typeof row.replace === "string" && /^https?:\/\//i.test(row.replace.trim()))) {
		return edit;
	}
	if (clipRows.length === 0) {
		return { ...edit, merge: [{ find: "CLIP_SRC", replace: url }, ...merge] };
	}
	return {
		...edit,
		merge: merge.map((entry) => {
			if (!entry || typeof entry !== "object") return entry;
			const row = entry as Record<string, unknown>;
			if (String(row.find ?? "").trim().toUpperCase() !== "CLIP_SRC") return entry;
			return { ...row, replace: url };
		}),
	};
}

export async function stampLookTemplateClip(
	supabase: SupabaseClient,
	templateId: string,
	src: string,
): Promise<void> {
	if (!/^https?:\/\//i.test(src.trim())) return;
	const { data } = await supabase
		.from("shotstack_templates")
		.select("edit")
		.eq("id", templateId)
		.maybeSingle();
	const edit = data?.edit;
	if (!edit || typeof edit !== "object") return;
	const next = withLookClipSrc(edit as Record<string, unknown>, src);
	if (next === edit) return;
	await supabase
		.from("shotstack_templates")
		.update({ edit: next, updated_at: new Date().toISOString() })
		.eq("id", templateId);
}

export async function createLookCanvasTemplate(opts: {
	userId: string;
	pipelineId: string;
	groupId: string;
	name: string;
	ratioId: string;
	reel: boolean;
	src?: string;
}): Promise<string | null> {
	const size = lookCanvasSize(opts.ratioId);
	try {
		const created = await createTemplateForUser(opts.userId, {
			name: `${opts.name} · ${opts.ratioId}`,
			edit: lookCanvasEdit(size.width, size.height, opts.reel, opts.src ?? ""),
			pipelineId: opts.pipelineId,
			templateGroupId: opts.groupId,
			kind: "master",
		});
		if (created.ok && created.data && typeof created.data.id === "string") return created.data.id;
	} catch {
		return null;
	}
	return null;
}

function dayFolderId(groups: BulkGenerateConfig["groups"], groupId: string): string | undefined {
	const match = groupId.match(/_(\d{4})-(\d{2})-(\d{2})_/);
	if (!match) return undefined;
	const month = new Date(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]))).toLocaleString(
		"en-US",
		{ month: "long", timeZone: "UTC" },
	);
	const name = `${month} - ${Number(match[3])} - ${match[1]}`;
	return groups?.find((group) => group.kind === "folder" && group.name.trim() === name)?.id;
}

type GenRow = { generation_settings?: unknown; updated_at?: string | null };

async function readPipeline(
	supabase: SupabaseClient,
	pipelineId: string,
): Promise<GenRow | null> {
	const { data, error } = await supabase
		.from("pipeline_configs")
		.select("generation_settings, updated_at")
		.eq("id", pipelineId)
		.maybeSingle();
	if (error || !data) return null;
	return data as GenRow;
}

/** Re-reads and writes so a sibling finish is not replaced by a stale copy. */
export async function writePipelineGeneration(
	supabase: SupabaseClient,
	pipelineId: string,
	mutate: (bulk: BulkGenerateConfig, gen: Record<string, unknown>) => BulkGenerateConfig | null,
): Promise<BulkGenerateConfig | null> {
	for (let attempt = 0; attempt < 4; attempt++) {
		const row = await readPipeline(supabase, pipelineId);
		if (!row) return null;
		const gen = (row.generation_settings as Record<string, unknown>) ?? {};
		const bulk = normalizeBulkGenerate(gen.bulkGenerate as never);
		const nextBulk = mutate(bulk, gen);
		if (!nextBulk) return null;
		const prevUpdated = typeof row.updated_at === "string" ? row.updated_at : "";
		const patch = {
			generation_settings: { ...gen, bulkGenerate: nextBulk },
			updated_at: new Date().toISOString(),
		};
		const started = supabase.from("pipeline_configs").update(patch).eq("id", pipelineId);
		const query = started as unknown as {
			eq?: (column: string, value: string) => {
				select: (columns: string) => {
					maybeSingle: () => Promise<{
						data: { id?: string } | null;
						error: { message?: string } | null;
					}>;
				};
			};
		};
		if (prevUpdated && typeof query.eq === "function") {
			const { data, error } = await query.eq("updated_at", prevUpdated).select("id").maybeSingle();
			if (error) return null;
			if (!data) continue;
			return nextBulk;
		}
		const plain = (await started) as { error?: { message?: string } | null };
		if (plain?.error) return null;
		return nextBulk;
	}
	return null;
}

function preferFilled(current: string | undefined, next: string | undefined): string {
	if (next?.trim()) return next;
	return current ?? "";
}

/** Keep groups that landed after planning started. A later empty copy does not wipe a URL. */
export function mergeBulkGenerate(
	fresh: BulkGenerateConfig,
	incoming: BulkGenerateConfig | null | undefined,
): BulkGenerateConfig {
	if (!incoming) return fresh;
	const freshGroups = fresh.groups ?? [];
	const byId = new Map(freshGroups.map((group) => [group.id, group]));
	const order = freshGroups.map((group) => group.id);
	for (const group of incoming.groups ?? []) {
		const prev = byId.get(group.id);
		if (!prev) {
			byId.set(group.id, group);
			order.push(group.id);
			continue;
		}
		const templatesByRatio = { ...(prev.templatesByRatio ?? {}) };
		for (const [ratioId, templateId] of Object.entries(group.templatesByRatio ?? {})) {
			if (typeof templateId === "string" && templateId.trim()) templatesByRatio[ratioId] = templateId;
			else if (!(templatesByRatio[ratioId] ?? "").trim()) templatesByRatio[ratioId] = templateId ?? "";
		}
		const prevRow = prev.mergeData?.rows?.[0];
		const nextRow = group.mergeData?.rows?.[0];
		const values = { ...(prevRow?.values ?? {}) };
		for (const [key, value] of Object.entries(nextRow?.values ?? {})) {
			values[key] = value.startsWith("http") ? value : preferFilled(values[key], value);
		}
		const rows = prevRow
			? [{ ...prevRow, ...nextRow, values, id: prevRow.id }]
			: nextRow
				? [nextRow]
				: [];
		byId.set(group.id, {
			...prev,
			...group,
			templatesByRatio,
			mergeData: rows.length ? { ...(prev.mergeData ?? group.mergeData), rows } : prev.mergeData ?? group.mergeData,
		});
	}
	return {
		...fresh,
		...incoming,
		groups: order.map((id) => byId.get(id)).filter((group): group is NonNullable<typeof group> => Boolean(group)),
	};
}

/** Write planning settings without replacing look groups a job saved a moment earlier. */
export async function commitPipelineSettings(
	supabase: SupabaseClient,
	pipelineId: string,
	incoming: Record<string, unknown>,
): Promise<boolean> {
	const saved = await writePipelineGeneration(supabase, pipelineId, (bulk, gen) => {
		if (incoming.agent && typeof incoming.agent === "object") {
			gen.agent = incoming.agent;
		}
		const incomingBulk = incoming.bulkGenerate
			? normalizeBulkGenerate(incoming.bulkGenerate as never)
			: null;
		return mergeBulkGenerate(bulk, incomingBulk);
	});
	return Boolean(saved);
}

export async function syncLookPlateFromJob(opts: {
	supabase: SupabaseClient;
	userId?: string;
	args: Record<string, unknown>;
	result: unknown;
	status: "done" | "error";
}): Promise<boolean> {
	const plate = lookPlateTargetFromArgs(opts.args);
	if (!plate || opts.status !== "done" || !opts.userId) return false;
	const url = composeUrlFromResult(opts.result);
	if (!url || !plate.personUrl || !plate.composePrompt) return false;
	await insertJob(opts.supabase, {
		user_id: opts.userId,
		tool: "editor_compose_image",
		args: {
			prompt: plate.composePrompt,
			images: [plate.personUrl],
			backgroundImage: url,
			reframePlate: true,
			width: plate.width,
			height: plate.height,
			keepScene: true,
			holdPhysique: true,
			requireFace: false,
			preferContainer: true,
			__workerOnly: true,
			__comfyJob: true,
			__lookAvatarId: plate.avatarId,
			pipelineId: plate.pipelineId,
			[LOOK_COMPOSE_JOB_ARG]: {
				pipelineId: plate.pipelineId,
				groupId: plate.groupId,
				targetKey: plate.targetKey,
				ratioId: plate.ratioId,
				avatarId: plate.avatarId,
				replacesAnchor: plate.replacesAnchor === true,
				afterLooks: plate.afterLooks,
				reel: plate.reel === true,
				personUrl: plate.personUrl,
				width: plate.width,
				height: plate.height,
			},
			...(opts.args.__calendarStep && typeof opts.args.__calendarStep === "object"
				? { __calendarStep: { ...(opts.args.__calendarStep as object), kind: "compose" } }
				: {}),
		},
		status: "pending",
		attempts: 0,
	});
	return true;
}

export async function syncLookComposeFromJob(opts: {
	supabase: SupabaseClient;
	userId?: string;
	args: Record<string, unknown>;
	result: unknown;
	status: "done" | "error";
}): Promise<boolean> {
	const target = lookComposeTargetFromArgs(opts.args);
	if (!target || opts.status !== "done" || !opts.userId) return false;
	const url = composeUrlFromResult(opts.result);
	if (!url) return false;
	const ratioId = target.ratioId;
	let templateId = "";
	if (ratioId && opts.userId) {
		const { data } = await opts.supabase
			.from("pipeline_configs")
			.select("generation_settings")
			.eq("id", target.pipelineId)
			.maybeSingle();
		const gen = (data?.generation_settings as Record<string, unknown>) ?? {};
		const existing = normalizeBulkGenerate(gen.bulkGenerate as never);
		const group = (existing.groups ?? []).find((item) => item.id === target.groupId);
		templateId = group?.templatesByRatio?.[ratioId]?.trim() ?? "";
		if (!templateId) {
			templateId =
				(await createLookCanvasTemplate({
					userId: opts.userId,
					pipelineId: target.pipelineId,
					groupId: target.groupId,
					name: group?.name?.trim() || "Look",
					ratioId,
					reel: target.reel === true,
					src: url,
				})) ?? "";
		}
		if (templateId) await stampLookTemplateClip(opts.supabase, templateId, url);
	}
	const written = await writePipelineGeneration(opts.supabase, target.pipelineId, (bulk) => {
		let next = bulk;
		let group = (next.groups ?? []).find((item) => item.id === target.groupId);
		if (!group) {
			const parentId = dayFolderId(next.groups, target.groupId);
			next = upsertGroup(
				next,
				emptyTemplateGroup({
					id: target.groupId,
					name: "Look",
					...(parentId ? { parentId } : {}),
					templatesByRatio: ratioId && templateId ? { [ratioId]: templateId } : {},
					mergeData: {
						columns: [target.targetKey, "HEADLINE"],
						rows: [createMergeRow({ [target.targetKey]: url })],
					},
				}),
				false,
			);
			group = (next.groups ?? []).find((item) => item.id === target.groupId);
		}
		const row = group?.mergeData?.rows?.[0];
		if (!group || !row) return null;
		if (ratioId && templateId) {
			group.templatesByRatio = { ...(group.templatesByRatio ?? {}), [ratioId]: templateId };
		}
		row.values = {
			...row.values,
			[target.targetKey]: url,
			...(target.replacesAnchor ? { [LOOK_ANCHOR_KEY]: url } : {}),
		};
		row.aiContent = {
			...(row.aiContent ?? { specHash: "" }),
			stillUrl: url,
			status: "ready",
			specHash: row.aiContent?.specHash ?? "",
		};
		return next;
	});
	if (!written) return false;
	const group = (written.groups ?? []).find((item) => item.id === target.groupId);
	const assigned = Object.entries(group?.templatesByRatio ?? {})
		.filter(([, id]) => typeof id === "string" && id.trim().length > 0)
		.map(([ratioId]) => ratioId);
	const ratioIds = target.ratioId
		? assigned.includes(target.ratioId)
			? [target.ratioId]
			: []
		: assigned;
	if (ratioIds.length === 0) return true;
	const slots = ratioIds.map((ratioId) => ({
		groupId: target.groupId,
		ratioId,
		...(target.ratioId ? { clipSrc: url } : {}),
	}));
	await enqueueGenerateRun({
		supabase: opts.supabase,
		userId: opts.userId,
		pipelineId: target.pipelineId,
		slots,
	});
	return true;
}
