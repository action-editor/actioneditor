/**
 * A social plan and a pipeline are the same clipping plan in two places.
 * Importing a plan writes idea groups, sources, the brand, and the call to
 * action onto a pipeline. Publishing a pipeline writes a social plan back.
 */

import { timingSafeEqual } from "node:crypto";
import { parseBrandGuide } from "@/lib/pipeline/brand-guide";
import {
	addIdeaTemplateGroups,
	ideaTemplateGroupId,
} from "@/lib/bulk-generate/idea-template-groups";
import { deleteGroup, upsertGroup } from "@/lib/bulk-generate/template-groups";
import {
	type BulkGenerateConfig,
	normalizeBulkGenerate,
} from "@/lib/bulk-generate/types";
import { signState, verifyState } from "@/lib/ghl/sso";
import { isSupportAdminUser } from "@/lib/livestream/admin";
import { getPipelineMembership } from "@/lib/pipeline/access";
import {
	duplicatePipeline,
	PipelineDuplicateError,
} from "@/lib/pipeline/duplicate";
import { selectedFileCompositeKey } from "@/lib/pipeline/selected-files";
import { withOwnFileNames } from "@/lib/pipeline/selection-names";
import {
	defaultSocialData,
	getSocialBoard,
	newSocialId,
	normaliseSocialData,
	parseSocialId,
	rememberPipelineLink,
	SOCIAL_BOARD_PROVIDER,
	type SocialAsset,
	type SocialBoardData,
	type SocialChannel,
	type SocialClip,
	type SocialClipRatio,
	type SocialSource,
} from "@/lib/social/board";
import { saveSocialBoard } from "@/lib/social/board-actions";
import { getServiceSupabase } from "@/lib/supabase/service";

export class SocialPipelineError extends Error {
	status: number;
	constructor(message: string, status = 400) {
		super(message);
		this.status = status;
	}
}

type Settings = Record<string, unknown>;

export async function canImportSocialPlan(
	userId: string | null,
): Promise<boolean> {
	if (!userId) return false;
	const supabase = getServiceSupabase();
	if (await isSupportAdminUser(supabase, userId)) return true;
	const { data } = await supabase
		.from("users")
		.select("has_upgraded")
		.eq("id", userId)
		.maybeSingle();
	return data?.has_upgraded === true;
}

/**
 * Hidden content links stay on the plan for the pipeline owner, the account
 * that attached this plan, and a paid member of that pipeline.
 */
export async function canManageHiddenContentLinks(
	userId: string | null,
	data: SocialBoardData,
): Promise<boolean> {
	if (!userId || data.pipelineLinks.length === 0) return false;
	if (data.pipelineLinks.some((link) => link.userId === userId)) return true;
	const supabase = getServiceSupabase();
	const { data: user } = await supabase
		.from("users")
		.select("has_upgraded")
		.eq("id", userId)
		.maybeSingle();
	const paid = user?.has_upgraded === true;
	for (const link of data.pipelineLinks) {
		const membership = await getPipelineMembership(
			supabase,
			link.pipelineId,
			userId,
		);
		if (!membership) continue;
		if (membership.role === "owner" || paid) return true;
	}
	return false;
}

/** Pipeline generation_settings for this plan, merged onto an existing pipeline. */
export function socialPlanToGenerationSettings(
	data: SocialBoardData,
	opts: {
		slug: string;
		title: string;
		previous?: Settings;
		access?: PlanPasswordInput;
	},
): Settings {
	const previous = opts.previous ?? {};
	const prevPlan = asSettings(previous.socialPlan);
	const selectedFiles = {
		...withoutKeys(previous.selectedFiles, previousSourceKeys(prevPlan)),
		...filesFromSources(data.sources),
	};
	const ideas = ideasFromClips(data);
	let bulk = normalizeBulkGenerate(
		(previous.bulkGenerate ?? undefined) as Parameters<
			typeof normalizeBulkGenerate
		>[0],
	);
	const nextGroupIds = new Set(ideas.map((idea) => idea.groupId));
	for (const id of stringList(prevPlan.groupIds)) {
		if (!nextGroupIds.has(id)) bulk = deleteGroup(bulk, id);
	}
	bulk = addIdeaTemplateGroups(bulk, ideas);
	bulk = stampClipDetails(bulk, data);
	const publishingProfiles = mergeProfiles(previous, data.channels);
	const previousAgent =
		previous.agent && typeof previous.agent === "object"
			? (previous.agent as Settings)
			: {};
	return {
		...previous,
		brandGuide: data.brandKit,
		selectedFiles,
		bulkGenerate: bulk,
		publishingProfiles,
		...publishingMirrors(publishingProfiles),
		agent: {
			...previousAgent,
			cta: {
				kind: "custom" as const,
				message: data.callToAction || undefined,
				url: data.sendLink || undefined,
			},
		},
		socialPlan: {
			slug: opts.slug,
			title: opts.title,
			audience: data.audience,
			board: data,
			parts: ideas.map((idea) => ({
				clipId: idea.clipId,
				groupId: idea.groupId,
				partIndex: idea.partIndex,
			})),
			groupIds: ideas.map((idea) => idea.groupId),
			sourceKeys: Object.keys(filesFromSources(data.sources)),
			...planPasswordFields(previous, opts.access),
		},
	};
}

/**
 * A social plan from a pipeline. Live sources, ideas, templates, brand, call
 * to action, and destinations win. Comments, approvals, versions, schedules,
 * and the sales pitch stay with the plan.
 */
export function socialPlanFromGenerationSettings(
	name: string,
	settings: unknown,
): SocialBoardData {
	const gen = asSettings(settings);
	const storedRaw = asSettings(gen.socialPlan).board;
	const stored =
		storedRaw && typeof storedRaw === "object"
			? normaliseSocialData(storedRaw)
			: defaultSocialData();
	const sources = mergeSources(stored.sources, gen);
	const data: SocialBoardData = {
		...stored,
		brandKit:
			"brandGuide" in gen ? parseBrandGuide(gen.brandGuide) : stored.brandKit,
		sources,
		channels: mergeChannels(stored.channels, gen),
		clips: mergeClips(stored.clips, gen, sources),
	};
	if (
		gen.agent &&
		typeof gen.agent === "object" &&
		"cta" in asSettings(gen.agent)
	) {
		const cta = asSettings(asSettings(gen.agent).cta);
		data.callToAction = typeof cta.message === "string" ? cta.message : "";
		data.sendLink = typeof cta.url === "string" ? cta.url : "";
	}
	const storedAudience = asSettings(gen.socialPlan).audience;
	if (!data.audience && typeof storedAudience === "string") {
		data.audience = storedAudience;
	}
	if (name) {
		data.clips = data.clips.map((clip) =>
			clip.title ? clip : { ...clip, title: name },
		);
	}
	return data;
}

export async function importSocialPlanToPipeline(opts: {
	userId: string;
	slug: string;
	title: string;
	data: SocialBoardData;
}): Promise<{ pipelineId: string; updated: boolean }> {
	const supabase = getServiceSupabase();
	if (!(await canImportSocialPlan(opts.userId))) {
		throw new SocialPipelineError(
			"A paying account can add this plan to its pipelines",
			403,
		);
	}
	const existing = opts.data.pipelineLinks.find(
		(link) => link.userId === opts.userId,
	);
	const previous = existing
		? await loadSettings(existing.pipelineId, opts.userId)
		: undefined;
	const settings = await withOwnFileNames(supabase, {
		userId: opts.userId,
		ownerId: opts.userId,
		prevSettings: previous,
		nextSettings: socialPlanToGenerationSettings(opts.data, {
			slug: opts.slug,
			title: opts.title,
			previous,
		}),
	});
	const now = new Date().toISOString();
	if (existing) {
		const { error } = await supabase
			.from("pipeline_configs")
			.update({
				name: opts.title || "Social plan",
				generation_settings: settings,
				updated_at: now,
			})
			.eq("id", existing.pipelineId)
			.eq("user_id", opts.userId);
		if (error) throw new SocialPipelineError(error.message, 500);
		return { pipelineId: existing.pipelineId, updated: true };
	}
	const { data: orderRows } = await supabase
		.from("pipeline_configs")
		.select("sort_order")
		.eq("user_id", opts.userId)
		.order("sort_order", { ascending: false })
		.limit(1);
	const sortOrder = ((orderRows?.[0]?.sort_order as number) ?? -1) + 1;
	const { data: created, error } = await supabase
		.from("pipeline_configs")
		.insert(
			{
				user_id: opts.userId,
				name: opts.title || "Social plan",
				generation_settings: settings,
				sort_order: sortOrder,
			},
		)
		.select("id")
		.single();
	if (error || !created?.id) {
		throw new SocialPipelineError(
			error?.message ?? "Could not create the pipeline",
			500,
		);
	}
	const pipelineId = created.id as string;
	const next = rememberPipelineLink(opts.data.pipelineLinks, {
		userId: opts.userId,
		pipelineId,
	});
	await saveSocialBoard(
		opts.slug,
		{ ...opts.data, pipelineLinks: next },
		opts.title,
	);
	return { pipelineId, updated: false };
}

export type PlanPasswordInput = {
	passwordEnabled: boolean;
	password: string;
};

/** A password protects the plan only when it is turned on and not empty. */
export function planPasswordIsActive(
	raw:
		| {
				passwordEnabled?: unknown;
				password?: unknown;
		  }
		| null
		| undefined,
): boolean {
	const password = typeof raw?.password === "string" ? raw.password.trim() : "";
	return raw?.passwordEnabled === true && password.length > 0;
}

function planPasswordFields(
	previous: Settings,
	access?: PlanPasswordInput,
): { passwordEnabled: boolean; password: string } {
	const prev = asSettings(previous.socialPlan);
	const password = (
		access
			? access.password
			: typeof prev.password === "string"
				? prev.password
				: ""
	)
		.trim()
		.slice(0, 80);
	const enabled = access
		? access.passwordEnabled === true
		: prev.passwordEnabled === true;
	return {
		passwordEnabled: enabled && password.length > 0,
		password,
	};
}

/** Logo, welcome letter, and sales links shown on the plan. */
export function applyPlanPresentation(
	data: SocialBoardData,
	patch: { letter?: string; logoUrl?: string; salesMessaging?: boolean },
): SocialBoardData {
	const brandKit = { ...data.brandKit };
	if (patch.logoUrl !== undefined) {
		const logoUrl = patch.logoUrl.trim().slice(0, 2000);
		if (logoUrl) brandKit.logo = { url: logoUrl };
		else delete brandKit.logo;
	}
	return {
		...data,
		brandKit: parseBrandGuide(brandKit),
		letter:
			patch.letter === undefined
				? data.letter
				: patch.letter.trim().slice(0, 8000),
		salesMessaging:
			patch.salesMessaging === undefined
				? data.salesMessaging
				: patch.salesMessaging,
	};
}

/**
 * The one plan URL for a pipeline. A stored slug stays that pipeline's link.
 * A different requested slug renames it. It does not create a second plan.
 */
export function resolvePipelinePlanTarget(
	storedSlug: string,
	requestedSlug: string,
): { slug: string; rename: boolean } {
	const stored = storedSlug.trim();
	const requested = requestedSlug.trim();
	if (!stored) return { slug: requested, rename: false };
	if (!requested || requested === stored)
		return { slug: stored, rename: false };
	return { slug: requested, rename: true };
}

export async function publishPipelineAsSocialPlan(opts: {
	userId: string;
	pipelineId: string;
	slug: string;
	title?: string;
	/** `duplicate` copies the pipeline onto the new slug. `rename` moves the link. */
	mode?: "rename" | "duplicate";
	letter?: string;
	logoUrl?: string;
	salesMessaging?: boolean;
	access?: PlanPasswordInput;
}): Promise<{ slug: string; created: boolean; pipelineId: string }> {
	const requested = parseSocialId(opts.slug);
	const supabase = getServiceSupabase();
	if (!(await canImportSocialPlan(opts.userId))) {
		throw new SocialPipelineError(
			"A paying account can turn a pipeline into a plan",
			403,
		);
	}
	const support = await isSupportAdminUser(supabase, opts.userId);
	const { data: pipeline, error } = await supabase
		.from("pipeline_configs")
		.select("id, name, user_id, generation_settings")
		.eq("id", opts.pipelineId)
		.maybeSingle();
	if (error) throw new SocialPipelineError(error.message, 500);
	if (!pipeline) throw new SocialPipelineError("Pipeline not found", 404);
	if (!support && pipeline.user_id !== opts.userId) {
		throw new SocialPipelineError("That pipeline is on another account", 403);
	}
	const gen = asSettings(pipeline.generation_settings);
	const previous = asSettings(gen.socialPlan);
	const storedRaw = typeof previous.slug === "string" ? previous.slug : "";
	const storedParsed = storedRaw ? parseSocialId(storedRaw) : null;
	const storedSlug = storedParsed?.ok ? storedParsed.id : "";
	if (!storedSlug && !requested.ok) {
		throw new SocialPipelineError(requested.error, 400);
	}
	if (
		opts.mode === "duplicate" &&
		storedSlug &&
		requested.ok &&
		requested.id !== storedSlug
	) {
		const copyId = await clonePipeline(pipeline);
		return publishPipelineAsSocialPlan({
			...opts,
			pipelineId: copyId,
			mode: "rename",
		});
	}
	const target = resolvePipelinePlanTarget(
		storedSlug,
		requested.ok ? requested.id : "",
	);
	const parsedTarget = parseSocialId(target.slug);
	if (!parsedTarget.ok) throw new SocialPipelineError(parsedTarget.error, 400);
	const current = storedSlug
		? await getSocialBoard(supabase, storedSlug)
		: null;
	const atTarget =
		parsedTarget.id === current?.id
			? current
			: await getSocialBoard(supabase, parsedTarget.id);
	if (atTarget && atTarget.id !== current?.id) {
		const linkedHere = atTarget.data.pipelineLinks.some(
			(link) => link.pipelineId === pipeline.id,
		);
		if (!linkedHere) {
			throw new SocialPipelineError("That link is already a plan", 409);
		}
	}
	const existingBoard = current?.data ?? atTarget?.data;
	const title =
		(opts.title ?? "").trim() ||
		(current?.title ?? atTarget?.title ?? "").trim() ||
		(typeof pipeline.name === "string" ? pipeline.name : "") ||
		"Social plan";
	const data = socialPlanFromGenerationSettings(title, {
		...gen,
		socialPlan: {
			...previous,
			board: existingBoard,
		},
	});
	data.pipelineLinks = rememberPipelineLink(data.pipelineLinks, {
		userId: String(pipeline.user_id),
		pipelineId: String(pipeline.id),
	});
	const presented = applyPlanPresentation(data, {
		letter: opts.letter,
		logoUrl: opts.logoUrl,
		salesMessaging: opts.salesMessaging,
	});
	await writeSocialBoard(
		current?.id ?? null,
		parsedTarget.id,
		presented,
		title,
	);
	await syncSocialPlanToPipelines({
		slug: parsedTarget.id,
		title,
		data: presented,
		access: opts.access,
	});
	return {
		slug: parsedTarget.id,
		pipelineId: String(pipeline.id),
		created: !current && !atTarget,
	};
}

/** Change the one plan's name and URL. A new slug moves that plan. */
export async function setSocialPlanLink(opts: {
	userId: string;
	fromSlug: string;
	slug: string;
	title: string;
	data: SocialBoardData;
}): Promise<{ slug: string }> {
	const supabase = getServiceSupabase();
	const support = await isSupportAdminUser(supabase, opts.userId);
	const owns = opts.data.pipelineLinks.some(
		(link) => link.userId === opts.userId,
	);
	if (!support && !owns) {
		throw new SocialPipelineError(
			"Only the pipeline owner can change this link",
			403,
		);
	}
	const parsed = parseSocialId(opts.slug);
	if (!parsed.ok) throw new SocialPipelineError(parsed.error, 400);
	const title = opts.title.trim().slice(0, 200);
	if (parsed.id !== opts.fromSlug) {
		const taken = await getSocialBoard(supabase, parsed.id);
		if (taken)
			throw new SocialPipelineError("That link is already a plan", 409);
	}
	await writeSocialBoard(
		parsed.id === opts.fromSlug ? null : opts.fromSlug,
		parsed.id,
		opts.data,
		title,
	);
	await syncSocialPlanToPipelines({
		slug: parsed.id,
		title,
		data: opts.data,
	});
	return { slug: parsed.id };
}

/** Write visitor approvals and edits onto each pipeline this plan is linked to. */
export async function syncSocialPlanToPipelines(opts: {
	slug: string;
	title: string;
	data: SocialBoardData;
	access?: PlanPasswordInput;
}): Promise<void> {
	if (opts.data.pipelineLinks.length === 0) return;
	const supabase = getServiceSupabase();
	for (const link of opts.data.pipelineLinks) {
		const { data: row, error } = await supabase
			.from("pipeline_configs")
			.select("user_id, generation_settings")
			.eq("id", link.pipelineId)
			.maybeSingle();
		if (error) throw new SocialPipelineError(error.message, 500);
		if (!row) continue;
		const previous = asSettings(row.generation_settings);
		const settings = await withOwnFileNames(supabase, {
			userId: String(row.user_id ?? ""),
			ownerId: String(row.user_id ?? ""),
			prevSettings: previous,
			nextSettings: socialPlanToGenerationSettings(opts.data, {
				slug: opts.slug,
				title: opts.title,
				previous,
				access: opts.access,
			}),
		});
		const { error: updateError } = await supabase
			.from("pipeline_configs")
			.update({
				generation_settings: settings,
				updated_at: new Date().toISOString(),
			})
			.eq("id", link.pipelineId);
		if (updateError) throw new SocialPipelineError(updateError.message, 500);
	}
}

/**
 * The plan's "Duplicate pipeline": an ordinary duplicate (lib/pipeline/duplicate.ts),
 * so the copy is switched off and has no plan link until the caller gives it one.
 */
async function clonePipeline(pipeline: {
	id?: unknown;
	user_id?: unknown;
}): Promise<string> {
	try {
		const copy = await duplicatePipeline(getServiceSupabase(), {
			pipelineId: String(pipeline.id ?? ""),
			actorUserId: String(pipeline.user_id ?? ""),
		});
		return copy.pipeline.id;
	} catch (err) {
		throw new SocialPipelineError(
			err instanceof Error ? err.message : "Could not duplicate the pipeline",
			err instanceof PipelineDuplicateError ? err.status : 500,
		);
	}
}

export const PLAN_UNLOCK_COOKIE = "ec_plan_unlock";
const PLAN_UNLOCK_MAX_AGE = 60 * 60 * 24 * 30;

export function planUnlockCookieHeader(slug: string): string {
	const value = signState({
		slug,
		exp: Date.now() + PLAN_UNLOCK_MAX_AGE * 1000,
	});
	return `${PLAN_UNLOCK_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${PLAN_UNLOCK_MAX_AGE}`;
}

export function planUnlockGranted(
	cookie: string | null | undefined,
	slug: string,
): boolean {
	const data = verifyState<{ slug?: unknown; exp?: unknown }>(cookie);
	if (!data || data.slug !== slug) return false;
	if (typeof data.exp === "number" && Date.now() > data.exp) return false;
	return true;
}

export async function planPasswordRequired(
	data: SocialBoardData,
): Promise<boolean> {
	const supabase = getServiceSupabase();
	for (const link of data.pipelineLinks) {
		const { data: row } = await supabase
			.from("pipeline_configs")
			.select("generation_settings")
			.eq("id", link.pipelineId)
			.maybeSingle();
		if (!row) continue;
		const plan = asSettings(asSettings(row.generation_settings).socialPlan);
		if (planPasswordIsActive(plan)) return true;
	}
	return false;
}

export async function planPasswordMatches(
	data: SocialBoardData,
	attempt: string,
): Promise<boolean> {
	const given = attempt.trim();
	if (!given) return false;
	const supabase = getServiceSupabase();
	for (const link of data.pipelineLinks) {
		const { data: row } = await supabase
			.from("pipeline_configs")
			.select("generation_settings")
			.eq("id", link.pipelineId)
			.maybeSingle();
		if (!row) continue;
		const plan = asSettings(asSettings(row.generation_settings).socialPlan);
		if (!planPasswordIsActive(plan)) continue;
		if (sameSecret(String(plan.password).trim(), given)) return true;
	}
	return false;
}

function sameSecret(stored: string, attempt: string): boolean {
	const a = Buffer.from(stored);
	const b = Buffer.from(attempt);
	if (a.length !== b.length) return false;
	return timingSafeEqual(a, b);
}

async function writeSocialBoard(
	fromId: string | null,
	toId: string,
	data: SocialBoardData,
	title: string,
): Promise<void> {
	if (!fromId || fromId === toId) {
		const supabase = getServiceSupabase();
		const existing = await getSocialBoard(supabase, toId);
		if (existing) {
			await saveSocialBoard(toId, data, title);
			return;
		}
		const { error } = await supabase.from("social_boards").insert({
			id: toId,
			title,
			data,
		});
		if (error) throw new SocialPipelineError(error.message, 500);
		return;
	}
	const supabase = getServiceSupabase();
	const { error } = await supabase.from("social_boards").insert({
		id: toId,
		title,
		data,
	});
	if (error) throw new SocialPipelineError(error.message, 500);
	const { error: deleteError } = await supabase
		.from("social_boards")
		.delete()
		.eq("id", fromId);
	if (deleteError) throw new SocialPipelineError(deleteError.message, 500);
}

type PlanIdea = {
	clipId: string;
	groupId: string;
	partIndex: number;
	fileId: string;
	provider?: string;
	sourceName?: string;
	sourceUrl?: string;
	sourceId?: string;
	startSec: number;
	endSec: number;
	title?: string;
	text?: string;
};

function ideasFromClips(data: SocialBoardData): PlanIdea[] {
	const ideas: PlanIdea[] = [];
	for (const clip of data.clips) {
		const source = data.sources.find((item) => item.id === clip.sourceId);
		const fileId = source?.fileId || source?.id || clip.sourceId;
		const ranges =
			clip.parts && clip.parts.length > 0
				? clip.parts
				: [{ startSec: clip.startSec, endSec: clip.endSec }];
		ranges.forEach((range, index) => {
			if (!(range.endSec > range.startSec)) return;
			ideas.push({
				clipId: clip.id,
				groupId: ideaTemplateGroupId(fileId, range.startSec, range.endSec),
				partIndex: index,
				fileId,
				provider: source?.provider || SOCIAL_BOARD_PROVIDER,
				sourceName: source?.name,
				sourceUrl: source?.url,
				sourceId: source?.id,
				startSec: range.startSec,
				endSec: range.endSec,
				title: clip.title,
				text: clip.baseCopy.description || clip.reason,
			});
		});
	}
	return ideas;
}

function filesFromSources(sources: SocialSource[]): Record<string, unknown> {
	const files: Record<string, unknown> = {};
	for (const source of sources) {
		const fileId = source.fileId || source.id;
		files[selectedFileCompositeKey(source.id, fileId)] = {
			fileId,
			sourceId: source.id,
			provider: source.provider || SOCIAL_BOARD_PROVIDER,
			name: source.name,
			url: source.url,
			...(typeof source.durationSec === "number"
				? { durationSec: source.durationSec }
				: {}),
		};
	}
	return files;
}

function sourcesFromFiles(raw: unknown): SocialSource[] {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
	const sources: SocialSource[] = [];
	for (const value of Object.values(raw as Record<string, unknown>)) {
		if (!value || typeof value !== "object") continue;
		const file = value as Record<string, unknown>;
		const id =
			typeof file.sourceId === "string" && file.sourceId
				? file.sourceId
				: typeof file.fileId === "string"
					? file.fileId
					: "";
		if (!id) continue;
		const duration = Number(file.durationSec);
		sources.push({
			id,
			name: typeof file.name === "string" ? file.name : "Source",
			url: typeof file.url === "string" ? file.url : "",
			provider:
				file.provider === SOCIAL_BOARD_PROVIDER
					? null
					: typeof file.provider === "string"
						? file.provider
						: null,
			fileId: typeof file.fileId === "string" ? file.fileId : null,
			durationSec: Number.isFinite(duration) ? duration : null,
		});
	}
	return sources;
}

type LiveIdea = {
	groupId: string;
	title: string;
	text: string;
	startSec: number;
	endSec: number;
	sourceId: string;
	fileId: string;
	hashtags: string[];
	ratios: SocialClipRatio[];
};

function liveIdeas(raw: unknown): LiveIdea[] {
	const bulk = normalizeBulkGenerate(
		raw as Parameters<typeof normalizeBulkGenerate>[0],
	);
	const ideas: LiveIdea[] = [];
	for (const group of bulk.groups ?? []) {
		if (group.kind === "folder") continue;
		const ratios = Object.entries(group.templatesByRatio ?? {})
			.filter(([, id]) => typeof id === "string" && id.trim())
			.map(([ratio, templateId]) => ({ ratio, templateId: templateId.trim() }));
		for (const row of group.mergeData?.rows ?? []) {
			const hashtags = readHashtags(row.values?.HASHTAGS);
			for (const idea of Object.values(row.clipIdeas ?? {})) {
				ideas.push({
					groupId: group.id,
					title: idea.title || group.name || "Clip",
					text: idea.text || "",
					startSec: idea.startSec,
					endSec: idea.endSec,
					sourceId: idea.sourceId || "",
					fileId: idea.providerFileId || "",
					hashtags,
					ratios,
				});
			}
		}
	}
	return ideas;
}

function mergeSources(
	stored: SocialSource[],
	settings: Settings,
): SocialSource[] {
	if (!("selectedFiles" in settings)) return stored;
	return sourcesFromFiles(settings.selectedFiles).map((file) => {
		const prev =
			stored.find(
				(item) => item.id === file.id && item.fileId === file.fileId,
			) ?? stored.find((item) => item.id === file.id);
		return {
			...file,
			durationSec: file.durationSec ?? prev?.durationSec ?? null,
			provider: file.provider ?? prev?.provider ?? null,
		};
	});
}

function mergeClips(
	stored: SocialClip[],
	settings: Settings,
	sources: SocialSource[],
): SocialClip[] {
	if (!("bulkGenerate" in settings)) return stored;
	const ideas = liveIdeas(settings.bulkGenerate);
	const links = readPartLinks(asSettings(settings.socialPlan).parts);
	const byGroup = new Map(ideas.map((idea) => [idea.groupId, idea]));
	const usedIdeas = new Set<string>();
	const usedClips = new Set<string>();
	const clips: SocialClip[] = [];
	const byClip = new Map<string, { groupId: string; partIndex: number }[]>();
	for (const link of links) {
		const list = byClip.get(link.clipId) ?? [];
		list.push(link);
		byClip.set(link.clipId, list);
	}
	for (const [clipId, list] of byClip) {
		const parts: { startSec: number; endSec: number }[] = [];
		let first: LiveIdea | null = null;
		for (const link of list.sort((a, b) => a.partIndex - b.partIndex)) {
			const idea = byGroup.get(link.groupId);
			if (!idea) continue;
			usedIdeas.add(idea.groupId);
			first = first ?? idea;
			parts.push({ startSec: idea.startSec, endSec: idea.endSec });
		}
		usedClips.add(clipId);
		if (!first || parts.length === 0) continue;
		const previous = stored.find((clip) => clip.id === clipId) ?? null;
		clips.push(clipFromIdeas(previous, first, parts, sources));
	}
	for (const idea of ideas) {
		if (usedIdeas.has(idea.groupId)) continue;
		const previous = matchStoredClip(stored, idea, usedClips);
		if (previous) usedClips.add(previous.id);
		usedIdeas.add(idea.groupId);
		clips.push(
			clipFromIdeas(
				previous,
				idea,
				[{ startSec: idea.startSec, endSec: idea.endSec }],
				sources,
			),
		);
	}
	for (const clip of stored) {
		if (usedClips.has(clip.id)) continue;
		if (links.some((link) => link.clipId === clip.id)) continue;
		clips.push(clip);
	}
	return clips;
}

function clipFromIdeas(
	stored: SocialClip | null,
	idea: LiveIdea,
	parts: { startSec: number; endSec: number }[],
	sources: SocialSource[],
): SocialClip {
	const source =
		sources.find((item) => item.id === idea.sourceId) ??
		sources.find((item) => item.fileId === idea.fileId) ??
		sources.find((item) => item.id === stored?.sourceId);
	const ratios = idea.ratios.length > 0 ? idea.ratios : (stored?.ratios ?? []);
	const title = idea.title || stored?.title || "Clip";
	const description = idea.text || stored?.baseCopy.description || "";
	const hashtags =
		idea.hashtags.length > 0
			? idea.hashtags
			: (stored?.baseCopy.hashtags ?? []);
	const sameCopy = stored?.baseCopy.description === description;
	return {
		id: stored?.id ?? newSocialId(),
		sourceId: source?.id || stored?.sourceId || idea.sourceId,
		startSec: parts[0]?.startSec ?? idea.startSec,
		endSec: parts[0]?.endSec ?? idea.endSec,
		...(parts.length > 1 ? { parts } : {}),
		title,
		reason: sameCopy ? (stored?.reason ?? description) : description,
		score: stored?.score ?? 1,
		status: stored?.status ?? "pending",
		templateId: ratios[0]?.templateId ?? stored?.templateId ?? null,
		...(ratios.length > 0 ? { ratios } : {}),
		exportUrl: stored?.exportUrl ?? null,
		...(stored?.finishedVideos && stored.finishedVideos.length > 0
			? { finishedVideos: stored.finishedVideos }
			: {}),
		...(stored?.versionId ? { versionId: stored.versionId } : {}),
		...(stored?.versionAuthor ? { versionAuthor: stored.versionAuthor } : {}),
		...(stored?.versionCreatedAt
			? { versionCreatedAt: stored.versionCreatedAt }
			: {}),
		...(stored?.revisions && stored.revisions.length > 0
			? { revisions: stored.revisions }
			: {}),
		origin: stored?.origin ?? null,
		baseCopy: {
			title,
			description,
			hashtags,
			scheduledFor: stored?.baseCopy.scheduledFor ?? null,
			timezone: stored?.baseCopy.timezone ?? null,
			postedAt: stored?.baseCopy.postedAt ?? null,
			ghlPostId: stored?.baseCopy.ghlPostId ?? null,
		},
		copyByChannel: stored?.copyByChannel ?? {},
		comments: stored?.comments ?? [],
	};
}

function matchStoredClip(
	stored: SocialClip[],
	idea: LiveIdea,
	used: Set<string>,
): SocialClip | null {
	return (
		stored.find((clip) => {
			if (used.has(clip.id)) return false;
			const ranges =
				clip.parts && clip.parts.length > 0
					? clip.parts
					: [{ startSec: clip.startSec, endSec: clip.endSec }];
			return ranges.some((range) => {
				const id = ideaTemplateGroupId(
					idea.fileId || clip.sourceId,
					range.startSec,
					range.endSec,
				);
				return (
					id === idea.groupId ||
					(clip.sourceId === idea.sourceId &&
						range.startSec === idea.startSec &&
						range.endSec === idea.endSec)
				);
			});
		}) ?? null
	);
}

function stampClipDetails(
	bulk: BulkGenerateConfig,
	data: SocialBoardData,
): BulkGenerateConfig {
	let next = bulk;
	for (const clip of data.clips) {
		const source = data.sources.find((item) => item.id === clip.sourceId);
		const fileId = source?.fileId || source?.id || clip.sourceId;
		const ratios: Record<string, string> = {};
		for (const item of clip.ratios ?? []) {
			if (item.ratio && item.templateId) ratios[item.ratio] = item.templateId;
		}
		const tags = clip.baseCopy.hashtags.filter(Boolean).join(" ");
		const ranges =
			clip.parts && clip.parts.length > 0
				? clip.parts
				: [{ startSec: clip.startSec, endSec: clip.endSec }];
		for (const range of ranges) {
			const id = ideaTemplateGroupId(fileId, range.startSec, range.endSec);
			const group = (next.groups ?? []).find((item) => item.id === id);
			if (!group) continue;
			const imports = (group.mergeImports ?? []).map((item) => ({
				...item,
				data: {
					...item.data,
					columns:
						tags && !(item.data.columns ?? []).includes("HASHTAGS")
							? [...(item.data.columns ?? []), "HASHTAGS"]
							: item.data.columns,
					rows: item.data.rows.map((row, index) =>
						index === 0 && tags
							? { ...row, values: { ...row.values, HASHTAGS: tags } }
							: row,
					),
				},
			}));
			next = upsertGroup(
				next,
				{
					...group,
					templatesByRatio: { ...group.templatesByRatio, ...ratios },
					...(imports.length > 0 ? { mergeImports: imports } : {}),
				},
				false,
			);
		}
	}
	return next;
}

type PublishingProfile = {
	id: string;
	scope: "account" | "platform" | "all";
	accountId?: string;
	accountName?: string;
	platform?: string;
	settings: Settings;
	textRules: unknown[];
	post: false;
};

function mergeProfiles(
	previous: Settings,
	channels: SocialChannel[],
): unknown[] {
	const raw = Array.isArray(previous.publishingProfiles)
		? previous.publishingProfiles
		: [];
	const kept = raw.filter((item) => {
		if (!item || typeof item !== "object") return false;
		const id = (item as { id?: unknown }).id;
		return typeof id !== "string" || !id.startsWith("social:");
	});
	return [...kept, ...channels.map(profileFromChannel)];
}

function profileFromChannel(channel: SocialChannel): PublishingProfile {
	return {
		id: `social:${channel.id}`,
		scope: channel.connectionId ? "account" : "platform",
		...(channel.connectionId ? { accountId: channel.connectionId } : {}),
		accountName: channel.displayName,
		platform: channel.platform,
		post: false,
		settings: {
			socialPlan: {
				profileUrl: channel.profileUrl,
				goal: channel.goal,
				sendLink: channel.sendLink,
				followers: channel.followers,
				callToAction: channel.callToAction,
				defaultTitle: channel.defaultTitle,
				defaultDescription: channel.defaultDescription,
				defaultHashtags: channel.defaultHashtags,
				transition: channel.transition,
				postName: channel.postName,
				brandKit: channel.brandKit,
				intro: channel.intro,
				outro: channel.outro,
			},
		},
		textRules: [],
	};
}

function publishingMirrors(profiles: unknown[]): Settings {
	const read = readProfiles(profiles);
	return {
		defaultPublishingProfiles: read
			.filter((profile) => profile.scope === "account" && profile.accountId)
			.map((profile) => ({
				accountId: profile.accountId,
				accountName: profile.accountName,
				platform: profile.platform,
				settings: profile.settings,
			})),
		platformPublishingDefaults: Object.fromEntries(
			read
				.filter((profile) => profile.scope === "platform" && profile.platform)
				.map((profile) => [profile.platform, profile.settings]),
		),
	};
}

function mergeChannels(
	stored: SocialChannel[],
	settings: Settings,
): SocialChannel[] {
	if (!("publishingProfiles" in settings)) return stored;
	const used = new Set<string>();
	const channels: SocialChannel[] = [];
	for (const profile of readProfiles(settings.publishingProfiles)) {
		if (profile.scope === "all") continue;
		const match = matchChannel(stored, profile, used);
		if (match) used.add(match.id);
		const channel = channelFromProfile(profile, match);
		if (channel) channels.push(channel);
	}
	return channels;
}

function matchChannel(
	stored: SocialChannel[],
	profile: PublishingProfile,
	used: Set<string>,
): SocialChannel | null {
	const id = profile.id.startsWith("social:")
		? profile.id.slice("social:".length)
		: "";
	return (
		stored.find((channel) => !used.has(channel.id) && channel.id === id) ??
		stored.find(
			(channel) =>
				!used.has(channel.id) &&
				Boolean(profile.accountId) &&
				channel.connectionId === profile.accountId,
		) ??
		null
	);
}

function channelFromProfile(
	profile: PublishingProfile,
	stored: SocialChannel | null,
): SocialChannel | null {
	const brief = asSettings(asSettings(profile.settings).socialPlan);
	const id = profile.id.startsWith("social:")
		? profile.id.slice("social:".length)
		: (stored?.id ?? `acct:${profile.id}`);
	const displayName =
		profile.accountName || stored?.displayName || profile.platform || "";
	const platform = profile.platform || stored?.platform || "";
	if (!id || !displayName || !platform) return null;
	const field = (key: string, fallback: string) =>
		typeof brief[key] === "string" ? String(brief[key]) : fallback;
	return {
		id,
		platform,
		displayName,
		profileUrl: field("profileUrl", stored?.profileUrl ?? ""),
		connectionId: profile.accountId || stored?.connectionId || null,
		brandKit:
			brief.brandKit && typeof brief.brandKit === "object"
				? parseBrandGuide(brief.brandKit)
				: (stored?.brandKit ?? null),
		intro: readAsset(brief.intro) ?? stored?.intro ?? null,
		outro: readAsset(brief.outro) ?? stored?.outro ?? null,
		transition: field("transition", stored?.transition ?? ""),
		postName: field("postName", stored?.postName ?? ""),
		defaultTitle: field("defaultTitle", stored?.defaultTitle ?? ""),
		defaultDescription: field(
			"defaultDescription",
			stored?.defaultDescription ?? "",
		),
		defaultHashtags: Array.isArray(brief.defaultHashtags)
			? brief.defaultHashtags.filter(
					(tag): tag is string => typeof tag === "string",
				)
			: (stored?.defaultHashtags ?? []),
		goal: field("goal", stored?.goal ?? ""),
		sendLink: field("sendLink", stored?.sendLink ?? ""),
		followers: field("followers", stored?.followers ?? ""),
		callToAction: field("callToAction", stored?.callToAction ?? ""),
		comments: stored?.comments ?? [],
	};
}

function readAsset(raw: unknown): SocialAsset | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const asset = raw as Record<string, unknown>;
	const url = typeof asset.url === "string" ? asset.url.trim() : "";
	if (!url) return null;
	const status =
		asset.status === "approved" || asset.status === "rejected"
			? asset.status
			: "pending";
	return {
		label: typeof asset.label === "string" ? asset.label : "",
		url,
		status,
	};
}

function readProfiles(raw: unknown): PublishingProfile[] {
	if (!Array.isArray(raw)) return [];
	const profiles: PublishingProfile[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const profile = item as Record<string, unknown>;
		const scope =
			profile.scope === "account" ||
			profile.scope === "platform" ||
			profile.scope === "all"
				? profile.scope
				: null;
		const id = typeof profile.id === "string" ? profile.id : "";
		if (!scope || !id) continue;
		profiles.push({
			id,
			scope,
			...(typeof profile.accountId === "string"
				? { accountId: profile.accountId }
				: {}),
			...(typeof profile.accountName === "string"
				? { accountName: profile.accountName }
				: {}),
			...(typeof profile.platform === "string"
				? { platform: profile.platform }
				: {}),
			settings: asSettings(profile.settings),
			textRules: Array.isArray(profile.textRules) ? profile.textRules : [],
			post: false,
		});
	}
	return profiles;
}

function readPartLinks(
	raw: unknown,
): { clipId: string; groupId: string; partIndex: number }[] {
	if (!Array.isArray(raw)) return [];
	const links: { clipId: string; groupId: string; partIndex: number }[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const link = item as Record<string, unknown>;
		if (typeof link.clipId !== "string" || typeof link.groupId !== "string") {
			continue;
		}
		links.push({
			clipId: link.clipId,
			groupId: link.groupId,
			partIndex: typeof link.partIndex === "number" ? link.partIndex : 0,
		});
	}
	return links;
}

function previousSourceKeys(plan: Settings): Set<string> {
	const keys = new Set(stringList(plan.sourceKeys));
	const board = asSettings(plan.board);
	if (Array.isArray(board.sources)) {
		for (const key of Object.keys(
			filesFromSources(board.sources as SocialSource[]),
		)) {
			keys.add(key);
		}
	}
	return keys;
}

function withoutKeys(raw: unknown, keys: Set<string>): Record<string, unknown> {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const files: Record<string, unknown> = {};
	for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
		if (!keys.has(key)) files[key] = value;
	}
	return files;
}

function stringList(raw: unknown): string[] {
	if (!Array.isArray(raw)) return [];
	return raw.filter(
		(item): item is string => typeof item === "string" && Boolean(item),
	);
}

function readHashtags(raw: unknown): string[] {
	if (typeof raw !== "string") return [];
	return raw
		.split(/\s+/)
		.map((tag) => tag.replace(/^#/, "").trim())
		.filter(Boolean);
}

async function loadSettings(
	pipelineId: string,
	userId: string,
): Promise<Settings | undefined> {
	const supabase = getServiceSupabase();
	const { data } = await supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", pipelineId)
		.eq("user_id", userId)
		.maybeSingle();
	return asSettings(data?.generation_settings);
}

function asSettings(value: unknown): Settings {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	return value as Settings;
}
