/**
 * Due pipeline wakes: pin 27B, plan or harvest, unpin, next FCFS token.
 */

import { IDEAS_PASS_ARG } from "@/lib/clip/ideas-pass";
import { planMoreIdeas } from "./more-ideas";
import { autoMediaAnalysisOn } from "@/lib/media/auto-analysis";
import { parseMediaRefs } from "@/lib/avatar/types";
import { absorbDeprecatedPreset } from "@/lib/bulk-generate/absorb-preset";
import { addIdeaTemplateGroups } from "@/lib/bulk-generate/idea-template-groups";
import {
	type BulkGenerateConfig,
	normalizeBulkGenerate,
} from "@/lib/bulk-generate/types";
import { isBrandGuideEmpty } from "@/lib/pipeline/brand-guide";
import { writingJobRow } from "@/lib/mcp/own-machine-writing";
import { tabRoutedArgs } from "@/lib/mcp/vision-tab-route";
import { pickQwen9ChromeBox } from "@/lib/fleet/qwen9-chat";
import { completeChromeQwen9 } from "@/lib/fleet/ops";
import { applyOccupancyUpdates, loadMachines, loadOccupancy } from "@/lib/fleet/registry";
import { loadPipelineSourceKit } from "@/lib/source/project-kit-db";
import { featureAllowed } from "@/lib/plan/entitlements-read";
import { queueQcPassed } from "@/lib/pipeline/queue-qc";
import { getServiceSupabase } from "@/lib/supabase/service";
import { applyPipelinePlan } from "./apply-plan";
import { startAvatarLooks } from "./avatar-look-wake";
import { isFootageSource } from "./classify-source";
import { clipLengthFromGenerationSettings } from "./clip-length";
import { composeGroupIfEmpty, storylineRowValues } from "./compose-group";
import { resolveAgentCta } from "./cta";
import { slotsForAutoGenerate } from "./enqueue-generate-run";
import { gatherPlannerSources } from "./gather-sources";
import {
	copyWasTried,
	lacksCopy,
	qcJobMatchesItem,
	qcQuestionForCta,
	qcResultPassed,
	shouldAutoApproveItem,
} from "./harvest";
import {
	brandFootageQuota,
	capPlanRows,
	fullWrapGroupId,
	fullWrapIdeaFromFile,
	planFootageWake,
} from "./ideas-quota";
import {
	extractJsonObject,
	heuristicPlan,
	parsePipelinePlan,
	plannerSystemPrompt,
	plannerUserPrompt,
} from "./plan";
import { accountIdsFromPublishingProfiles } from "./posting-accounts";
import {
	nextScheduleSlotIso,
	normalizePipelineAgent,
	scheduleAtFromDelay,
} from "./settings";
import { slicePlannerSources } from "./source-slices";
import type { PipelineAgentSettings } from "./types";
import {
	dueWakeTokens,
	mintAgentWakes,
	type PipelineWakeToken,
} from "./wake-queue";
import { enqueuePlanJobs, graphIsReady } from "./work-graph";
import { copyIsWeak } from "@/lib/posting/copy";
import { footageGapsFromSocialMeta } from "@/lib/render/gate";

export async function runDuePipelineAgents(now = new Date()): Promise<{
	ok: true;
	due: number;
	ran: number;
	results: Array<{
		pipelineId: string;
		phase: string;
		status: string;
		error?: string;
	}>;
}> {
	const supabase = getServiceSupabase();
	const { data: rows, error } = await supabase
		.from("pipeline_configs")
		.select("id, user_id, generation_settings")
		.not("generation_settings", "is", null);
	if (error) throw new Error(error.message);

	const candidates = (rows ?? [])
		.map((row) => {
			const absorbed = absorbDeprecatedPreset(
				(row.generation_settings as Record<string, unknown>) ?? {},
			);
			return {
				pipelineId: row.id as string,
				userId: row.user_id as string,
				agent: mintAgentWakes(normalizePipelineAgent(absorbed.gen.agent), now),
				gen: absorbed.gen,
				presetDirty: absorbed.dirty,
			};
		})
		.filter((r) => r.agent.enabled || r.agent.posting.enabled);

	for (const c of candidates) {
		const prev = normalizePipelineAgent(c.gen.agent);
		const queuedChanged =
			JSON.stringify(prev.queuedSlot) !== JSON.stringify(c.agent.queuedSlot) ||
			JSON.stringify(prev.posting.queuedSlot) !==
				JSON.stringify(c.agent.posting.queuedSlot);
		if (queuedChanged || c.presetDirty) {
			c.gen = { ...c.gen, agent: c.agent };
			await supabase
				.from("pipeline_configs")
				.update({
					generation_settings: c.gen,
					updated_at: now.toISOString(),
				})
				.eq("id", c.pipelineId);
		}
	}

	const wakeRows = candidates.map((c) => ({
		pipelineId: c.pipelineId,
		userId: c.userId,
		agent: c.agent,
	}));
	// The agent's runs (Qwen 9B plan, fleet renders) are cloud compute on the owner's plan.
	const generateTokens: PipelineWakeToken[] = [];
	for (const token of dueWakeTokens(wakeRows, now, "generate")) {
		const owner = candidates.find((c) => c.pipelineId === token.pipelineId)?.userId;
		if (owner && !(await featureAllowed(owner, "cloud_compute", "cron/fleet-agent"))) continue;
		generateTokens.push(token);
	}
	const postTokens = dueWakeTokens(wakeRows, now, "post");
	const due = generateTokens.length + postTokens.length;
	if (due === 0) {
		return { ok: true, due: 0, ran: 0, results: [] };
	}

	const results: Array<{
		pipelineId: string;
		phase: string;
		status: string;
		error?: string;
	}> = [];

	if (generateTokens.length > 0) {
		// Plans on an idle Qwen 9B editor box when one is free; each wake falls
		// back to the heuristic plan without one. The cron route has 300 s, so
		// only wakes that start in the first PLANNER_BOX_BUDGET_MS use a box.
		const startedAt = Date.now();
		for (const token of generateTokens) {
			const row = candidates.find((c) => c.pipelineId === token.pipelineId);
			if (!row) continue;
			const instanceId =
				Date.now() - startedAt < PLANNER_BOX_BUDGET_MS
					? await claimPlannerBox(token.userId).catch(() => "")
					: "";
			const out = await runOneWake({
				token,
				gen: row.gen,
				agent: row.agent,
				instanceId,
				now,
			});
			results.push(out);
		}
	}

	for (const token of postTokens) {
		const row = candidates.find((c) => c.pipelineId === token.pipelineId);
		if (!row) continue;
		const out = await runPostingWake({
			token,
			gen: row.gen,
			agent: row.agent,
			now,
		});
		results.push(out);
	}

	return {
		ok: true,
		due,
		ran: results.filter((r) => r.status === "ok").length,
		results,
	};
}

/** How long into a cron run wakes may still plan on a box (route maxDuration is 300 s). */
const PLANNER_BOX_BUDGET_MS = 120_000;

/**
 * An idle Qwen 9B Chrome box for this owner's plan, occupied for them so the
 * scheduler does not hand its page to someone else mid-plan. "" when none is free.
 */
async function claimPlannerBox(userId: string): Promise<string> {
	const supabase = getServiceSupabase();
	const now = Date.now();
	const [machines, occupancy] = await Promise.all([
		loadMachines(supabase),
		loadOccupancy(supabase, now),
	]);
	const box = pickQwen9ChromeBox({ machines, occupancy, now, userId });
	if (!box) return "";
	await applyOccupancyUpdates(
		[
			{
				op: "occupy",
				userId,
				instanceId: box.instanceId,
				jobsServedThisTurn: 1,
				jobClass: "chrome_interactive",
			},
		],
		now,
		supabase,
	);
	return box.instanceId;
}

async function runOneWake(opts: {
	token: PipelineWakeToken;
	gen: Record<string, unknown>;
	agent: PipelineAgentSettings;
	instanceId: string;
	now: Date;
}): Promise<{
	pipelineId: string;
	phase: string;
	status: string;
	error?: string;
}> {
	const supabase = getServiceSupabase();
	const { token, instanceId, now } = opts;
	let agent = opts.agent;
	let gen = opts.gen;
	const graphIds = agent.workGraph?.jobIds ?? [];
	const harvestReady =
		graphIds.length > 0 && (await graphIsReady(supabase, graphIds));
	const phase = "plan";

	try {
		if (harvestReady) {
			await harvestPipeline({
				userId: token.userId,
				pipelineId: token.pipelineId,
				agent,
				gen,
				mode: "prepare",
			});
			agent = { ...agent, workGraph: null };
		}
		const planned = await planPipeline({
			userId: token.userId,
			pipelineId: token.pipelineId,
			agent,
			gen,
			instanceId,
		});
		gen = planned.gen;
		agent = planned.agent;

		agent = {
			...agent,
			lastWakeAt: now.toISOString(),
			lastPhase: phase,
			queuedSlot: null,
		};
		const { commitPipelineSettings } = await import("./look-compose-sync");
		await commitPipelineSettings(supabase, token.pipelineId, { ...gen, agent });
		return { pipelineId: token.pipelineId, phase, status: "ok" };
	} catch (e) {
		return {
			pipelineId: token.pipelineId,
			phase,
			status: "error",
			error: e instanceof Error ? e.message : String(e),
		};
	}
}

async function runPostingWake(opts: {
	token: PipelineWakeToken;
	gen: Record<string, unknown>;
	agent: PipelineAgentSettings;
	now: Date;
}): Promise<{
	pipelineId: string;
	phase: string;
	status: string;
	error?: string;
}> {
	const supabase = getServiceSupabase();
	const { token, gen, now } = opts;
	let agent = opts.agent;
	try {
		await harvestPipeline({
			userId: token.userId,
			pipelineId: token.pipelineId,
			agent,
			gen,
			mode: "publish",
		});
		agent = {
			...agent,
			posting: {
				...agent.posting,
				lastWakeAt: now.toISOString(),
				queuedSlot: null,
			},
		};
		const { commitPipelineSettings } = await import("./look-compose-sync");
		await commitPipelineSettings(supabase, token.pipelineId, { ...gen, agent });
		return { pipelineId: token.pipelineId, phase: "post", status: "ok" };
	} catch (e) {
		return {
			pipelineId: token.pipelineId,
			phase: "post",
			status: "error",
			error: e instanceof Error ? e.message : String(e),
		};
	}
}

export async function planPipeline(opts: {
	userId: string;
	pipelineId: string;
	agent: PipelineAgentSettings;
	gen: Record<string, unknown>;
	instanceId?: string;
	applyOnly?: boolean;
}): Promise<{
	gen: Record<string, unknown>;
	agent: PipelineAgentSettings;
	plan: ReturnType<typeof heuristicPlan>;
}> {
	const supabase = getServiceSupabase();
	const absorbed = absorbDeprecatedPreset(opts.gen);
	const gen = absorbed.gen;
	const startAgent = absorbed.dirty
		? normalizePipelineAgent(gen.agent)
		: opts.agent;
	const bulk = normalizeBulkGenerate(
		gen.bulkGenerate as BulkGenerateConfig | undefined,
	);
	const kit = await loadPipelineSourceKit(supabase, opts.pipelineId);
	const selectedFiles = Object.values(kit?.kit.selectedFiles ?? {}).map(
		(f) => ({
			fileId: f.fileId,
			sourceId: f.sourceId,
			provider: f.provider,
			name: f.name ?? f.fileId,
			url: f.url,
			contentType: f.contentType,
		}),
	);

	const gathered = await gatherPlannerSources({
		supabase,
		pipelineId: opts.pipelineId,
		selectedFiles,
		agent: startAgent,
		checkDueRss: true,
		userId: opts.userId,
	});

	const transcribedIds = new Set(
		gathered.blocks.filter((b) => b.kind === "transcript").map((b) => b.id),
	);
	const footageFileIds = gathered.footage
		.filter(isFootageSource)
		.map((file) => file.fileId)
		.filter(Boolean);
	const analyzedIds = new Set<string>();
	if (footageFileIds.length > 0) {
		const { data: analyzedRows } = await supabase
			.from("external_media_transcripts")
			.select("provider_file_id, clip_analysis_status")
			.in("provider_file_id", footageFileIds);
		for (const row of analyzedRows ?? []) {
			if (row.clip_analysis_status === "done" && row.provider_file_id) {
				analyzedIds.add(String(row.provider_file_id));
			}
		}
	}
	const mix = { brandIdeasPerRun: startAgent.brandIdeasPerRun };
	const wakeAgent = startAgent;
	const { slices, nextPlannedIds } = slicePlannerSources(gathered, wakeAgent, {
		existingGroupIds: (bulk.groups ?? []).map((g) => g.id),
	});
	const kitVoice = kit?.kit.voiceIds?.[0] ?? "";
	const kitAvatar = kit?.kit.avatarIds?.[0] ?? "";
	const kitAvatars = kit?.kit.avatarIds ?? [];
	const brandCta = resolveAgentCta(startAgent);

	let plan = heuristicPlan(gathered, wakeAgent, {
		ctaLine: brandCta.line,
		avatarId: kitAvatar || undefined,
		voiceId: kitVoice || undefined,
	});
	if (!opts.applyOnly && opts.instanceId && mix.brandIdeasPerRun > 0) {
		try {
			const extra = brandCta.line ? `ASK: ${brandCta.line}` : "";
			const llm = await completeChromeQwen9(opts.instanceId, {
				prompt: `${plannerUserPrompt(gathered, mix.brandIdeasPerRun)}\n${extra}`,
				systemPrompt: plannerSystemPrompt(),
				maxTokens: 1800,
				userId: opts.userId,
				timeoutMs: 110_000,
			});
			const parsed = parsePipelinePlan(extractJsonObject(llm?.text ?? ""));
			if (parsed && parsed.rows.length > 0) {
				const capped = capPlanRows(parsed, Math.max(1, mix.brandIdeasPerRun));
				if (slices.length > 0) {
					plan = {
						...plan,
						jobs: capped.jobs.length > 0 ? capped.jobs : plan.jobs,
					};
				} else {
					plan = capped;
				}
			}
		} catch {
			// heuristic plan already set
		}
	}

	let nextBulk = applyPipelinePlan(bulk, plan, {
		perModuleGroups: slices.length > 0 || plan.groups.length > 1,
		slices,
	});

	const brandGuide = kit?.effectiveBrandGuide;
	const brandGuideForFile = (_file: { provider?: string; sourceId?: string }) =>
		brandGuide && !isBrandGuideEmpty(brandGuide) ? brandGuide : undefined;
	for (const slice of slices) {
		const group = (nextBulk.groups ?? []).find((g) => g.id === slice.groupId);
		if (!group) continue;
		if (slice.teachingForm === "talking_avatar") {
			const rows = group.mergeData?.rows ?? [];
			if (rows[0] && !rows[0].values.AI_STORYLINE) {
				rows[0] = {
					...rows[0],
					values: {
						...rows[0].values,
						...storylineRowValues({
							title: slice.title,
							text: slice.text,
							ctaLine: brandCta.line,
							avatarId: kitAvatar || undefined,
							voiceId: kitVoice || undefined,
						}),
					},
				};
			}
		}
		const composed = await composeGroupIfEmpty({
			userId: opts.userId,
			pipelineId: opts.pipelineId,
			group,
			config: nextBulk,
			title: slice.title,
			text: slice.text,
			teachingForm: slice.teachingForm,
			hasFootage: !!slice.enclosureUrl,
			imageUrls: slice.imageUrls,
			cta: brandCta,
			narrateSlides: startAgent.narrateSlides === true,
			karaokeCaptions: startAgent.karaokeCaptions === true,
			brandGuide,
			llmInstanceId: opts.instanceId,
		});
		nextBulk = {
			...nextBulk,
			groups: (nextBulk.groups ?? []).map((g) =>
				g.id === composed.id ? composed : g,
			),
		};
	}

	const brandClipQuota = brandFootageQuota(mix.brandIdeasPerRun, slices.length);
	const footageQuota = brandClipQuota;
	const footageWake = planFootageWake({
		footage: gathered.footage.filter(isFootageSource),
		transcribedIds,
		partialIds: gathered.partialTranscriptIds ?? [],
		remainingQuota: footageQuota,
		existingGroupIds: (nextBulk.groups ?? []).map((g) => g.id),
		analyzedIds,
		allowTranscribe: autoMediaAnalysisOn(),
	});
	if (footageWake.fullWrapFiles.length > 0) {
		nextBulk = addIdeaTemplateGroups(
			nextBulk,
			footageWake.fullWrapFiles.map(fullWrapIdeaFromFile),
		);
		for (const file of footageWake.fullWrapFiles) {
			const groupId = fullWrapGroupId(file.fileId);
			const group = (nextBulk.groups ?? []).find((g) => g.id === groupId);
			if (!group) continue;
			const row = group.mergeData?.rows?.[0];
			const composed = await composeGroupIfEmpty({
				userId: opts.userId,
				pipelineId: opts.pipelineId,
				group,
				config: nextBulk,
				title: row?.values.HEADLINE || group.name || file.name,
				text: row?.values.BODY || row?.values.HEADLINE || "",
				teachingForm: "clip_wrap",
				hasFootage: true,
				cta: brandCta,
				narrateSlides: false,
				karaokeCaptions: startAgent.karaokeCaptions === true,
				brandGuide: brandGuideForFile(file),
			});
			nextBulk = {
				...nextBulk,
				groups: (nextBulk.groups ?? []).map((g) =>
					g.id === composed.id ? composed : g,
				),
			};
		}
	}

	const { stillJobsForGroup } = await import("./apply-stills");
	const { resolvePhotoTimeOfDay } = await import("./photo-time-of-day");
	const photoLight = resolvePhotoTimeOfDay(
		startAgent.photoTimeOfDay,
		new Date(),
		startAgent.timezone || "UTC",
	);
	const stillJobs = slices.flatMap((slice) => {
		const group = (nextBulk.groups ?? []).find((g) => g.id === slice.groupId);
		if (!group || slice.teachingForm !== "slideshow") return [];
		return stillJobsForGroup(group, { timeOfDay: photoLight });
	});
	if (stillJobs.length > 0) {
		plan = {
			...plan,
			jobs: [...plan.jobs.filter((j) => j.kind !== "txt2img"), ...stillJobs],
		};
	}

	const ocrImages = gathered.ocrCandidates
		.map((f) => f.url)
		.filter((u): u is string => !!u);
	const slots = slotsForAutoGenerate(
		nextBulk,
		slices.map((s) => s.groupId),
		footageWake.fullWrapFiles.map((f) => fullWrapGroupId(f.fileId)),
	);
	const generateJob = {
		kind: "generate_run" as const,
		slots,
		narrateSlides: startAgent.narrateSlides === true,
		voiceId: kitVoice || "af_heart",
	};
	const jobsWithSlots = [
		...plan.jobs.map((job) =>
			job.kind === "generate_run" ? { ...job, ...generateJob } : job,
		),
		...(slots.length > 0 && !plan.jobs.some((j) => j.kind === "generate_run")
			? [generateJob]
			: []),
	];
	const ready = slots.length > 0;
	const filteredJobs = (
		ready
			? jobsWithSlots
			: jobsWithSlots.filter((j) => j.kind !== "generate_run")
	).filter((j) => j.kind !== "social_meta" && j.kind !== "qc");
	const jobsForWake = filteredJobs;
	const jobIds: string[] = await enqueuePlanJobs({
		supabase,
		userId: opts.userId,
		pipelineId: opts.pipelineId,
		plan: { ...plan, jobs: jobsForWake },
		ocrImages,
	});

	const clipQuota = Math.max(
		0,
		footageQuota - footageWake.fullWrapFiles.length,
	);
	const brandJobQuota = Math.max(
		0,
		brandClipQuota - footageWake.fullWrapFiles.length,
	);
	const clipLen = clipLengthFromGenerationSettings(gen);
	// No fresh file: ask one already clipped again, with the list, for moments its ideas do not use.
	const more =
		footageWake.clipIdeaFiles.length === 0 && clipQuota > 0
			? await planMoreIdeas({
					supabase,
					userId: opts.userId,
					pipelineId: opts.pipelineId,
					steerList: startAgent.steerList ?? null,
					footage: gathered.footage.filter(isFootageSource),
					transcribedIds,
					analyzedIds,
					remainingQuota: clipQuota,
				})
			: null;
	const clipTargets = more ? [{ file: more.file, pass: more.pass }] : footageWake.clipIdeaFiles.map((file) => ({ file, pass: 1 }));
	for (const { file, pass } of clipTargets) {
		if (!file.provider || !file.fileId || clipQuota <= 0) continue;
		const { data } = await supabase
			.from("mcp_jobs")
			.insert({
				user_id: opts.userId,
				tool: "clip_generate_ideas",
				...(await writingJobRow(supabase, opts.userId, "clip_generate_ideas", {
					pipelineId: opts.pipelineId,
					provider: file.provider,
					fileId: file.fileId,
					...(file.sourceId ? { sourceId: file.sourceId } : {}),
					sourceVideoUrl: file.url,
					sourceVideoName: file.name,
					maxClips: clipQuota,
					maxClipsBrand: brandJobQuota,
					// The list that steers these ideas, by reference: the machine that runs the job reads it.
					...(startAgent.steerList ? { steerList: startAgent.steerList } : {}),
					...(pass > 1 ? { [IDEAS_PASS_ARG]: pass } : {}),
					minDurationSec: clipLen.minDurationSec,
					maxDurationSec: clipLen.maxDurationSec,
					__background: true,
					__workerOnly: true,
				})),
				attempts: 0,
			})
			.select("id")
			.maybeSingle();
		if (data?.id) jobIds.push(data.id as string);
	}
	const transcribe = footageWake.transcribeFile;
	if (transcribe?.provider && transcribe.fileId) {
		const { data } = await supabase
			.from("mcp_jobs")
			.insert({
				user_id: opts.userId,
				tool: "source_transcribe",
				args: {
					pipelineId: opts.pipelineId,
					provider: transcribe.provider,
					fileId: transcribe.fileId,
					...(transcribe.sourceId ? { sourceId: transcribe.sourceId } : {}),
					url: transcribe.url,
					mediaType: (transcribe.contentType ?? "").startsWith("audio/")
						? "audio"
						: "video",
					name: transcribe.name,
					__background: true,
				},
				status: "pending",
				attempts: 0,
			})
			.select("id")
			.maybeSingle();
		if (data?.id) jobIds.push(data.id as string);
	}

	const lookJobIds: string[] = [];
	if (kitAvatars.length > 0 && startAgent.avatarLooks?.enabled) {
		let lookConfig = nextBulk;
		for (const avatarId of kitAvatars) {
			const { data: avatarRow } = await supabase
				.from("user_avatars")
				.select(
					"source_images, interests, bio, voice_id, appearance_description",
				)
				.eq("id", avatarId)
				.maybeSingle();
			const started = await startAvatarLooks({
				supabase,
				userId: opts.userId,
				pipelineId: opts.pipelineId,
				avatarId,
				refs: parseMediaRefs(avatarRow?.source_images),
				interests:
					typeof avatarRow?.interests === "string" ? avatarRow.interests : "",
				bio: typeof avatarRow?.bio === "string" ? avatarRow.bio : "",
				voiceId:
					(typeof avatarRow?.voice_id === "string" && avatarRow.voice_id) ||
					kitVoice ||
					"",
				appearance:
					typeof avatarRow?.appearance_description === "string"
						? avatarRow.appearance_description
						: "",
				agent: startAgent,
				now: new Date(),
				config: lookConfig,
			});
			lookConfig = started.config;
			lookJobIds.push(...started.jobIds);
		}
		nextBulk = lookConfig;
	}
	if (lookJobIds.length > 0) jobIds.push(...lookJobIds);

	const agent: PipelineAgentSettings = {
		...startAgent,
		plannedItemIds: nextPlannedIds,
		workGraph: {
			jobIds,
			phase: "plan",
			plannedAt: new Date().toISOString(),
			kinds: [
				...jobsForWake.map((j) => j.kind),
				...(lookJobIds.length > 0 ? ["txt2img" as const] : []),
			],
			ideasQuota: clipQuota,
			brandIdeasQuota: brandJobQuota,
		},
	};
	return {
		gen: { ...gen, bulkGenerate: nextBulk, agent },
		agent,
		plan: { ...plan, jobs: filteredJobs },
	};
}

async function harvestPipeline(opts: {
	userId: string;
	pipelineId: string;
	agent: PipelineAgentSettings;
	gen: Record<string, unknown>;
	mode: "prepare" | "publish";
}): Promise<void> {
	const absorbed = absorbDeprecatedPreset(opts.gen);
	const gen = absorbed.gen;
	const agent = absorbed.dirty ? normalizePipelineAgent(gen.agent) : opts.agent;
	const supabase = getServiceSupabase();
	const { data: items } = await supabase
		.from("pipeline_queue")
		.select("id, status, social_meta, trimmed_video_url, qc")
		.eq("pipeline_id", opts.pipelineId)
		.eq("user_id", opts.userId)
		.in("status", ["reviewing", "approved"])
		.order("created_at", { ascending: false })
		.limit(40);

	const { data: qcJobs } = await supabase
		.from("mcp_jobs")
		.select("args, status, result")
		.eq("user_id", opts.userId)
		.eq("tool", "queue_qc_render")
		.order("created_at", { ascending: false })
		.limit(80);
	// The verdict on the row (lib/pipeline/queue-qc.ts), else a finished job's. Where videos go out
	// with nobody looking, only a check that looked at the pictures counts, not the quick one.
	const postsItself = agent.posting.publish !== "review";
	const qcPassed = (item: { id: unknown; qc?: unknown }) =>
		queueQcPassed(item.qc, postsItself) ||
		(qcJobs ?? []).some(
			(job) =>
				job.status === "done" &&
				qcJobMatchesItem(job.args, String(item.id)) &&
				qcResultPassed(job.result, postsItself),
		);

	for (const item of items ?? []) {
		if (lacksCopy(item) && !copyWasTried(item.social_meta)) {
			await supabase.from("mcp_jobs").insert({
				user_id: opts.userId,
				tool: "generate_social_meta",
				...(await writingJobRow(supabase, opts.userId, "generate_social_meta", {
					pipelineId: opts.pipelineId,
					queueItemId: item.id,
					__background: true,
					__workerOnly: true,
				})),
				attempts: 0,
			});
		}
		// The worker downloads the render itself. A row without one waits for the next run.
		const videoUrl = String(item.trimmed_video_url ?? "").trim();
		if (!qcPassed(item) && videoUrl) {
			const question = qcQuestionForCta(resolveAgentCta(agent).line);
			// The user's own desktop when "Describe, ask and compare" or an idle
			// fleet says so, else the box as before (lib/mcp/vision-tab-route.ts).
			await supabase.from("mcp_jobs").insert({
				user_id: opts.userId,
				tool: "queue_qc_render",
				args: await tabRoutedArgs(supabase, opts.userId, "queue_qc_render", {
					queueItemId: item.id,
					pipelineId: opts.pipelineId,
					videoUrl,
					trimmed_video_url: videoUrl,
					__background: true,
					...(question ? { question } : {}),
				}, { full: postsItself }),
				status: "pending",
				attempts: 0,
			});
		}
	}

	if (opts.mode !== "publish" || agent.posting.publish === "review") return;

	const posting = agent.posting;
	const profiles = Array.isArray(gen.publishingProfiles)
		? (gen.publishingProfiles as Array<{
				scope?: string;
				accountId?: string;
				platform?: string;
				post?: boolean;
			}>)
		: [];
	const fromProfiles = accountIdsFromPublishingProfiles(
		profiles.filter(
			(
				p,
			): p is {
				scope: "account" | "platform" | "all";
				accountId?: string;
				platform?: string;
				post?: boolean;
			} => p.scope === "account" || p.scope === "platform" || p.scope === "all",
		),
	);
	const accountIds =
		fromProfiles.length > 0 ? fromProfiles : posting.accountIds;
	const { queueTools } = await import("@/lib/mcp/tools/queue");
	const { scheduleTools } = await import("@/lib/mcp/tools/schedule");
	const { ApprovalNeededError } = await import("@/lib/mcp/approval");
	const ctx = { supabase, userId: opts.userId };
	for (const item of items ?? []) {
		const qcPass = qcPassed(item);
		const socialMeta = item.social_meta;
		if (
			!shouldAutoApproveItem({
				status: String(item.status),
				hasCopy: !lacksCopy(item),
				qcPass,
				autoApprove: posting.autoApprove,
				publish: posting.publish,
				hasAutoPostDestination: accountIds.length > 0,
				weakCopy: copyIsWeak(socialMeta),
				missesFootage: footageGapsFromSocialMeta(socialMeta).length > 0,
			})
		) {
			continue;
		}
		const approve = queueTools.find((t) => t.name === "queue_approve");
		if (!approve?.handler) continue;
		let result: { warning?: string; item?: { status?: string } };
		try {
			result = (await approve.handler(
				{
					id: item.id,
					accountIds: accountIds.length ? accountIds : undefined,
				},
				ctx,
			)) as typeof result;
		} catch (e) {
			// Auto post would hold it back (whyItWaits): it stays in review.
			if (e instanceof ApprovalNeededError) continue;
			throw e;
		}
		// "scheduled": Auto post gave it a time while this wake was reading.
		if (result?.warning || result?.item?.status === "scheduled") continue;
		if (posting.publish === "post_now") {
			const post = queueTools.find((t) => t.name === "queue_post_now");
			await post?.handler?.({ id: item.id }, ctx);
		} else if (posting.publish === "next_slot") {
			const nextAt = nextScheduleSlotIso(posting);
			if (nextAt) {
				const sched = queueTools.find((t) => t.name === "queue_schedule");
				await sched?.handler?.({ id: item.id, scheduledFor: nextAt }, ctx);
			} else {
				const auto = scheduleTools.find(
					(t) => t.name === "queue_auto_schedule",
				);
				await auto?.handler?.({ pipelineId: opts.pipelineId }, ctx);
			}
			break;
		} else if (posting.publish === "scheduled_for") {
			const sched = queueTools.find((t) => t.name === "queue_schedule");
			await sched?.handler?.(
				{ id: item.id, scheduledFor: scheduleAtFromDelay(posting) },
				ctx,
			);
		}
	}
}
