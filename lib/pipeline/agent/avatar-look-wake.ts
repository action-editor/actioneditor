/**
 * Avatar-look wake: vision first when tags or physique are missing, then mint
 * today's template groups and queue the plate and compose images.
 */

import { AVATAR_APPEARANCE_QUESTION, APPEARANCE_JOB_AVATAR_ARG } from "@/lib/avatar/appearance";
import { parseMediaRefs } from "@/lib/avatar/types";
import { enqueueAvatarLooksInspect } from "@/lib/avatar/looks";
import type { SupabaseClient } from "@supabase/supabase-js";
import { cloneTemplateForUser } from "@/lib/editor/template-routes";
import { upsertGroup } from "@/lib/bulk-generate/template-groups";
import { normalizeBulkGenerate, type BulkGenerateConfig } from "@/lib/bulk-generate/types";
import { loadPipelineSourceKit } from "@/lib/source/project-kit-db";
import {
	lookAnchorFromConfig,
	lookDayKey,
	lookVisionGate,
	mintAvatarLookConfig,
	type LookComposeJob,
	type LookVisionStep,
} from "./avatar-look-slices";
import {
	pickEmptyBackground,
	type LookIdea,
} from "./look-ideas";
import { LOOK_COMPOSE_JOB_ARG, LOOK_PLATE_JOB_ARG, createLookCanvasTemplate, templateBindsClipSrc, writePipelineGeneration } from "./look-compose-sync";
import { getServiceSupabase } from "@/lib/supabase/service";
import { normalizePipelineAgent } from "./settings";

export const LOOKS_THEN_ARG = "__looksThen";

type LooksThen = {
	pipelineId: string;
	userId: string;
	avatarId: string;
	step: "appearance" | "compose" | "ideas";
};

function looksThenFromArgs(args: Record<string, unknown>): LooksThen | null {
	const raw = args[LOOKS_THEN_ARG];
	if (!raw || typeof raw !== "object") return null;
	const o = raw as Record<string, unknown>;
	const pipelineId = typeof o.pipelineId === "string" ? o.pipelineId.trim() : "";
	const userId = typeof o.userId === "string" ? o.userId.trim() : "";
	const avatarId = typeof o.avatarId === "string" ? o.avatarId.trim() : "";
	const step =
		o.step === "appearance" || o.step === "compose" || o.step === "ideas" ? o.step : null;
	if (!pipelineId || !userId || !avatarId || !step) return null;
	return { pipelineId, userId, avatarId, step };
}

async function lookWorkPending(
	supabase: SupabaseClient,
	userId: string,
	pipelineId: string,
	avatarId: string,
): Promise<boolean> {
	const { data } = await supabase
		.from("mcp_jobs")
		.select("tool, args, status")
		.eq("user_id", userId)
		.in("status", ["pending", "running"])
		.limit(80);
	for (const row of data ?? []) {
		const args = (row.args ?? {}) as Record<string, unknown>;
		if (args.__lookAvatarId === avatarId && args.pipelineId === pipelineId) return true;
		const then = looksThenFromArgs(args);
		if (then?.pipelineId === pipelineId && then.avatarId === avatarId) return true;
	}
	return false;
}

async function enqueueAppearanceThenCompose(
	supabase: SupabaseClient,
	then: LooksThen,
	stillUrl: string,
): Promise<void> {
	await supabase.from("mcp_jobs").insert({
		user_id: then.userId,
		tool: "media_understand",
		args: {
			mode: "ask",
			question: AVATAR_APPEARANCE_QUESTION,
			images: [stillUrl],
			__workerOnly: true,
			__sidecarJob: true,
			[APPEARANCE_JOB_AVATAR_ARG]: then.avatarId,
			[LOOKS_THEN_ARG]: { ...then, step: "compose" },
		},
		status: "pending",
		attempts: 0,
	});
}

function sourceTemplateId(
	config: BulkGenerateConfig,
	skipGroupId: string,
	ratio: string,
): string | null {
	for (const group of config.groups ?? []) {
		if (group.id === skipGroupId || group.kind === "folder") continue;
		if (group.id.startsWith("slice_look_")) continue;
		const id = group.templatesByRatio?.[ratio]?.trim();
		if (id) return id;
	}
	return null;
}

async function sourceBindsClipSrc(templateId: string): Promise<boolean> {
	try {
		const { data } = await getServiceSupabase()
			.from("shotstack_templates")
			.select("edit")
			.eq("id", templateId)
			.maybeSingle();
		return templateBindsClipSrc(data?.edit);
	} catch {
		return false;
	}
}

/** One new template per pipeline size, copied from a canvas that already binds CLIP_SRC. */
export async function attachLookTemplates(opts: {
	userId: string;
	pipelineId: string;
	config: BulkGenerateConfig;
	groupIds: string[];
}): Promise<BulkGenerateConfig> {
	let next = opts.config;
	for (const groupId of opts.groupIds) {
		const group = (next.groups ?? []).find((item) => item.id === groupId);
		if (!group || group.kind === "folder") continue;
		const templatesByRatio = { ...(group.templatesByRatio ?? {}) };
		for (const ratio of Object.keys(templatesByRatio)) {
			if (templatesByRatio[ratio]?.trim()) continue;
			const found = sourceTemplateId(next, groupId, ratio);
			const source = found && (await sourceBindsClipSrc(found)) ? found : null;
			const created = source
				? await cloneTemplateForUser(opts.userId, source, {
						name: `${group.name} · ${ratio}`,
						pipelineId: opts.pipelineId,
						templateGroupId: groupId,
						kind: "instance",
						parentTemplateId: source,
					})
				: null;
			if (created?.ok && created.data && typeof created.data.id === "string") {
				templatesByRatio[ratio] = created.data.id;
				continue;
			}
			const made = await createLookCanvasTemplate({
				userId: opts.userId,
				pipelineId: opts.pipelineId,
				groupId,
				name: group.name,
				ratioId: ratio,
				reel: groupId.includes("_reel_"),
			});
			if (made) templatesByRatio[ratio] = made;
		}
		next = upsertGroup(next, { ...group, templatesByRatio }, false);
	}
	return next;
}

export async function enqueueLookComposeJobs(opts: {
	supabase: SupabaseClient;
	userId: string;
	pipelineId: string;
	avatarId: string;
	jobs: LookComposeJob[];
}): Promise<string[]> {
	const ids: string[] = [];
	const composeImages = (job: LookComposeJob) =>
		[job.imageUrl, ...(job.extraImages ?? [])]
			.filter((url) => typeof url === "string" && url.startsWith("http"))
			.slice(0, 6);
	const remember = (data: { id?: string } | null) => {
		if (data?.id) ids.push(data.id);
	};
	for (const job of opts.jobs) {
		if (job.backgroundUrl) {
			const { data } = await opts.supabase.from("mcp_jobs").insert({
				user_id: opts.userId,
				tool: "editor_compose_image",
				args: {
					prompt: job.prompt,
					images: composeImages(job),
					backgroundImage: job.backgroundUrl,
					reframePlate: true,
					width: job.width,
					height: job.height,
					keepScene: true,
					holdPhysique: true,
					requireFace: false,
					preferContainer: true,
					__workerOnly: true,
					__comfyJob: true,
					__lookAvatarId: opts.avatarId,
					pipelineId: opts.pipelineId,
					[LOOK_COMPOSE_JOB_ARG]: {
						pipelineId: opts.pipelineId,
						groupId: job.groupId,
						targetKey: job.targetKey,
						ratioId: job.ratioId,
						avatarId: opts.avatarId,
						replacesAnchor: job.replacesAnchor,
						afterLooks: job.afterLooks,
						reel: job.reel,
						personUrl: job.imageUrl,
						width: job.width,
						height: job.height,
					},
					...(job.calendarStep ? { __calendarStep: job.calendarStep } : {}),
				},
				status: "pending",
				attempts: 0,
			}).select("id").maybeSingle();
			remember(data);
			continue;
		}
		const plate = "platePrompt" in job && job.platePrompt;
		if (plate) {
			const { data } = await opts.supabase.from("mcp_jobs").insert({
				user_id: opts.userId,
				tool: "editor_generate_image",
				args: {
					prompt: job.platePrompt,
					provider: "comfy",
					width: job.width,
					height: job.height,
					count: 1,
					requireFace: false,
					preferContainer: true,
					__workerOnly: true,
					__comfyJob: true,
					__lookAvatarId: opts.avatarId,
					pipelineId: opts.pipelineId,
					[LOOK_PLATE_JOB_ARG]: {
						pipelineId: opts.pipelineId,
						groupId: job.groupId,
						targetKey: job.targetKey,
						ratioId: job.ratioId,
						avatarId: opts.avatarId,
						personUrl: job.imageUrl,
						composePrompt: job.prompt,
						width: job.width,
						height: job.height,
						reel: job.reel,
						replacesAnchor: job.replacesAnchor,
						afterLooks: job.afterLooks,
					},
					...(job.calendarStep ? { __calendarStep: job.calendarStep } : {}),
				},
				status: "pending",
				attempts: 0,
			}).select("id").maybeSingle();
			remember(data);
			continue;
		}
		const { data } = await opts.supabase.from("mcp_jobs").insert({
			user_id: opts.userId,
			tool: "editor_compose_image",
			args: {
				prompt: job.prompt,
				images: composeImages(job),
				width: job.width,
				height: job.height,
				holdPhysique: true,
				requireFace: false,
				preferContainer: true,
				__workerOnly: true,
				__comfyJob: true,
				__lookAvatarId: opts.avatarId,
				pipelineId: opts.pipelineId,
				[LOOK_COMPOSE_JOB_ARG]: {
					pipelineId: opts.pipelineId,
					groupId: job.groupId,
					targetKey: job.targetKey,
					ratioId: job.ratioId,
					avatarId: opts.avatarId,
				},
				...(job.calendarStep ? { __calendarStep: job.calendarStep } : {}),
			},
			status: "pending",
			attempts: 0,
		}).select("id").maybeSingle();
		remember(data);
	}
	return ids;
}

function isLibraryImage(file: { url?: string; name?: string; contentType?: string }): boolean {
	const type = (file.contentType ?? "").toLowerCase();
	if (type.startsWith("image/")) return true;
	const name = `${file.name ?? ""} ${file.url ?? ""}`.toLowerCase();
	return /\.(png|jpe?g|webp|gif)(\?|$)/.test(name);
}

async function ideasWithBackgrounds(
	supabase: SupabaseClient,
	userId: string,
	selectedFiles: Record<string, { fileId?: string; provider?: string; url?: string; name?: string; contentType?: string }> | undefined,
	refs: Array<{ url: string }>,
	ideas: LookIdea[],
): Promise<LookIdea[]> {
	const photos = Object.values(selectedFiles ?? {}).filter(
		(file) => typeof file.url === "string" && file.url.startsWith("http") && isLibraryImage(file),
	);
	if (photos.length === 0) return ideas;
	let statuses: Array<{ provider: string; fileId: string; status: string; labels: string[]; clusterId: string | null }> = [];
	try {
		const { listVisionStatuses } = await import("@/lib/source/vision/queries");
		statuses = await listVisionStatuses(
			supabase,
			userId,
			photos
				.filter((file) => file.fileId && file.provider)
				.map((file) => ({ provider: file.provider as string, fileId: file.fileId as string })),
		);
	} catch {
		statuses = [];
	}
	const byFile = new Map(statuses.map((row) => [`${row.provider}::${row.fileId}`, row]));
	const library = photos.map((file) => {
		const status = byFile.get(`${file.provider}::${file.fileId}`);
		const labels = status?.labels ?? [];
		return {
			url: file.url as string,
			name: file.name,
			indexed: status?.status === "done",
			labels,
			hasPerson: Boolean(status?.clusterId) || labels.some((label) => label.toLowerCase() === "person"),
		};
	});
	const wardrobeUrls = refs.map((ref) => ref.url);
	return ideas.map((idea) => {
		if (idea.backgroundUrl) return idea;
		const backgroundUrl = pickEmptyBackground({
			photos: library,
			wardrobeUrls,
			activity: idea.activity,
			location: idea.location,
		});
		return backgroundUrl ? { ...idea, backgroundUrl } : idea;
	});
}

async function saveMintedLooks(opts: {
	supabase: SupabaseClient;
	userId: string;
	pipelineId: string;
	avatarId: string;
	ideas: LookIdea[];
	personUrl?: string;
	/** In-memory plan from this run. Merged so a later save does not drop it. */
	config?: BulkGenerateConfig;
}): Promise<{ config: BulkGenerateConfig | null; jobIds: string[] }> {
	const [{ data: pipeline }, { data: avatar }, kit] = await Promise.all([
		opts.supabase.from("pipeline_configs").select("generation_settings").eq("id", opts.pipelineId).maybeSingle(),
		opts.supabase
			.from("user_avatars")
			.select("source_images, interests, bio, voice_id, appearance_description")
			.eq("id", opts.avatarId)
			.maybeSingle(),
		loadPipelineSourceKit(opts.supabase, opts.pipelineId),
	]);
	if (!pipeline || !avatar) return { config: opts.config ?? null, jobIds: [] };
	const gen = (pipeline.generation_settings as Record<string, unknown>) ?? {};
	const agent = normalizePipelineAgent(gen.agent);
	const refs = parseMediaRefs(avatar.source_images);
	const ideas = await ideasWithBackgrounds(opts.supabase, opts.userId, kit?.kit.selectedFiles, refs, opts.ideas);
	const day = lookDayKey(new Date(), agent.timezone || "UTC");
	const base = opts.config ?? normalizeBulkGenerate(gen.bulkGenerate as never);
	const anchor = lookAnchorFromConfig(base, opts.avatarId, day);
	if (anchor.inFlight) return { config: base, jobIds: [] };
	const minted = mintAvatarLookConfig({
		config: base,
		agent,
		avatarId: opts.avatarId,
		refs,
		interests: typeof avatar.interests === "string" ? avatar.interests : "",
		bio: typeof avatar.bio === "string" ? avatar.bio : "",
		voiceId:
			(typeof avatar.voice_id === "string" && avatar.voice_id) ||
			kit?.kit.voiceIds?.[0] ||
			"",
		appearance:
			typeof avatar.appearance_description === "string" ? avatar.appearance_description : "",
		lookIdeas: ideas,
		personUrl: opts.personUrl || anchor.url || undefined,
		now: new Date(),
	});
	if (minted.jobs.length === 0) return { config: base, jobIds: [] };
	const withTemplates = await attachLookTemplates({
		userId: opts.userId,
		pipelineId: opts.pipelineId,
		config: minted.config,
		groupIds: [...new Set(minted.jobs.map((job) => job.groupId))],
	});
	const saved = await writePipelineGeneration(opts.supabase, opts.pipelineId, (bulk) => {
		let next = bulk;
		const incoming = [...(base.groups ?? []), ...(withTemplates.groups ?? [])];
		const ordered = [
			...incoming.filter((group) => group.kind === "folder"),
			...incoming.filter((group) => group.kind !== "folder"),
		];
		for (const group of ordered) {
			next = upsertGroup(next, group, false);
		}
		return next;
	});
	if (!saved) return { config: withTemplates, jobIds: [] };
	const jobIds = await enqueueLookComposeJobs({
		supabase: opts.supabase,
		userId: opts.userId,
		pipelineId: opts.pipelineId,
		avatarId: opts.avatarId,
		jobs: minted.jobs,
	});
	return { config: saved, jobIds };
}

async function planLookIdeas(
	supabase: SupabaseClient,
	then: LooksThen,
	config?: BulkGenerateConfig,
): Promise<{ config: BulkGenerateConfig | null; jobIds: string[] }> {
	if (await lookWorkPending(supabase, then.userId, then.pipelineId, then.avatarId)) {
		return { config: config ?? null, jobIds: [] };
	}
	const [{ data: pipeline }, { data: avatar }] = await Promise.all([
		supabase.from("pipeline_configs").select("generation_settings").eq("id", then.pipelineId).maybeSingle(),
		supabase.from("user_avatars").select("interests, bio").eq("id", then.avatarId).maybeSingle(),
	]);
	if (!pipeline || !avatar) return { config: config ?? null, jobIds: [] };
	const gen = (pipeline.generation_settings as Record<string, unknown>) ?? {};
	const agent = normalizePipelineAgent(gen.agent);
	const counts =
		(agent.avatarLooks?.imagesPerRun ?? 0) + (agent.avatarLooks?.videosPerRun ?? 0);
	if (!agent.avatarLooks?.enabled || counts <= 0) return { config: config ?? null, jobIds: [] };
	const base = config ?? normalizeBulkGenerate(gen.bulkGenerate as never);
	const anchor = lookAnchorFromConfig(base, then.avatarId, lookDayKey(new Date(), agent.timezone || "UTC"));
	if (anchor.inFlight) return { config: base, jobIds: [] };
	const interests = typeof avatar.interests === "string" ? avatar.interests : "";
	const { data: avatarRow } = await supabase
		.from("user_avatars")
		.select("source_images, voice_id, appearance_description")
		.eq("id", then.avatarId)
		.maybeSingle();
	const { runCurrentCalendarHour } = await import("@/lib/avatar/calendar-run");
	const hour = await runCurrentCalendarHour({
		supabase,
		userId: then.userId,
		pipelineId: then.pipelineId,
		avatarId: then.avatarId,
		refs: parseMediaRefs(avatarRow?.source_images),
		interests,
		agent,
		config: base,
		now: new Date(),
	});
	if (hour.jobs.length === 0) return { config: base, jobIds: [] };
	const jobIds = await enqueueLookComposeJobs({
		supabase,
		userId: then.userId,
		pipelineId: then.pipelineId,
		avatarId: then.avatarId,
		jobs: hour.jobs,
	});
	return { config: base, jobIds };
}

function ideaText(result: unknown): string {
	if (!result || typeof result !== "object") return "";
	const row = result as Record<string, unknown>;
	return typeof row.text === "string" ? row.text : "";
}

export async function continueLooksAfterAnchor(opts: {
	supabase: SupabaseClient;
	userId?: string;
	args: Record<string, unknown>;
	result: unknown;
	status: "done" | "error";
}): Promise<void> {
	const { calendarStepFromArgs, recordCalendarStep } = await import("@/lib/avatar/calendar-run");
	if (calendarStepFromArgs(opts.args)) {
		await recordCalendarStep({
			supabase: opts.supabase,
			args: opts.args,
			result: opts.result,
			status: opts.status,
		});
		const step = calendarStepFromArgs(opts.args);
		if (opts.status === "done" && opts.userId && step && step.kind !== "background") {
			await planLookIdeas(opts.supabase, {
				pipelineId: step.pipelineId,
				userId: opts.userId,
				avatarId: step.avatarId,
				step: "compose",
			});
		}
		return;
	}
	const then = looksThenFromArgs(opts.args);
	if (then?.step === "ideas" && then.userId) {
		if (opts.status !== "done") return;
		await planLookIdeas(opts.supabase, then);
		return;
	}
}

export async function continueLooksAfterVision(opts: {
	supabase: SupabaseClient;
	args: Record<string, unknown>;
	status: "done" | "error";
}): Promise<void> {
	if (opts.status !== "done") return;
	const then = looksThenFromArgs(opts.args);
	if (!then || then.step === "ideas") return;
	if (then.step === "appearance") {
		const { data } = await opts.supabase
			.from("user_avatars")
			.select("source_images")
			.eq("id", then.avatarId)
			.maybeSingle();
		const still = parseMediaRefs(data?.source_images).find(
			(ref) => ref.url.startsWith("http") && !ref.duplicateOf,
		);
		if (!still) return;
		await enqueueAppearanceThenCompose(opts.supabase, then, still.url);
		return;
	}
	await planLookIdeas(opts.supabase, then);
}

export async function startAvatarLooks(opts: {
	supabase: SupabaseClient;
	userId: string;
	pipelineId: string;
	avatarId: string;
	refs: ReturnType<typeof parseMediaRefs>;
	interests: string;
	bio: string;
	voiceId: string;
	appearance: string;
	agent: Parameters<typeof mintAvatarLookConfig>[0]["agent"];
	now: Date;
	config: Parameters<typeof mintAvatarLookConfig>[0]["config"];
}): Promise<{ config: typeof opts.config; jobIds: string[]; deferred: boolean }> {
	if (!opts.agent.avatarLooks?.enabled || !opts.avatarId) {
		return { config: opts.config, jobIds: [], deferred: false };
	}
	const gate: LookVisionStep = lookVisionGate(opts.refs, opts.appearance);
	const thenBase = {
		pipelineId: opts.pipelineId,
		userId: opts.userId,
		avatarId: opts.avatarId,
	};
	if (gate === "tags-then-appearance" || gate === "tags-then-compose") {
		await enqueueAvatarLooksInspect({
			supabase: opts.supabase,
			userId: opts.userId,
			avatarId: opts.avatarId,
			pipelineId: opts.pipelineId,
			limit: 8,
			after: {
				[LOOKS_THEN_ARG]: {
					...thenBase,
					step: gate === "tags-then-appearance" ? "appearance" : "compose",
				},
			},
		});
		return { config: opts.config, jobIds: [], deferred: true };
	}
	if (gate === "appearance-then-compose") {
		const still = opts.refs.find((ref) => ref.url.startsWith("http") && !ref.duplicateOf);
		if (still) {
			await enqueueAppearanceThenCompose(opts.supabase, { ...thenBase, step: "appearance" }, still.url);
			return { config: opts.config, jobIds: [], deferred: true };
		}
	}
	const day = lookDayKey(opts.now, opts.agent.timezone || "UTC");
	const anchor = lookAnchorFromConfig(opts.config, opts.avatarId, day);
	if (anchor.inFlight || (await lookWorkPending(opts.supabase, opts.userId, opts.pipelineId, opts.avatarId))) {
		return { config: opts.config, jobIds: [], deferred: true };
	}
	const minted = await planLookIdeas(
		opts.supabase,
		{ ...thenBase, step: "ideas" },
		opts.config,
	);
	return {
		config: minted.config ?? opts.config,
		jobIds: minted.jobIds,
		deferred: false,
	};
}
