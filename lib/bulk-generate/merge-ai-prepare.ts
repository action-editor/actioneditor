/**
 * Phase 1 of a merge-row generate: produce the still or every storyline hop
 * and wait until they have URLs. Does not pin the storyline on the pipeline.
 */

import { primaryScript } from "@/lib/ai-content/storyboard";
import { composeUrlFromResult } from "@/lib/image/compose";
import type { MergeRow } from "./merge-data";
import {
	applyMergeAiLibraryStills,
	hashMergeAiSpec,
	isHttpMediaUrl,
	isMergeAiReady,
	mergeAiMissingAvatarStill,
	type AvatarStillLibraryEntry,
	type MergeAiHop,
	type MergeAiSpec,
	type MergeAiStillSpec,
	type MergeAiStorylineSpec,
	type MergeRowAiContent,
} from "./merge-ai-spec";
import { adoptPolledJobId } from "@/lib/job/poll";

export type MergeAiPrepareAdapters = {
	generateStill: (spec: MergeAiStillSpec) => Promise<string>;
	ensureStorylineHops: (opts: {
		row: MergeRow;
		spec: MergeAiStorylineSpec;
		onStatus?: (message: string | null) => void;
	}) => Promise<{
		storylineId: string;
		generationId?: string;
		hops: MergeAiHop[];
	}>;
	loadAvatarLibrary?: () => Promise<AvatarStillLibraryEntry[]>;
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function prepareMergeRowAi(opts: {
	row: MergeRow;
	spec: MergeAiSpec;
	adapters: MergeAiPrepareAdapters;
	onStatus?: (message: string | null) => void;
}): Promise<MergeRow> {
	if (opts.spec.kind === "invalid") {
		return {
			...opts.row,
			aiContent: {
				specHash: opts.row.aiContent?.specHash ?? "",
				status: "error",
				error: opts.spec.error,
			},
		};
	}

	const specHash = hashMergeAiSpec(opts.spec);
	if (isMergeAiReady(opts.row.aiContent, opts.spec)) {
		return opts.row;
	}

	let spec = opts.spec;
	if (spec.kind === "storyline") {
		const library = opts.adapters.loadAvatarLibrary
			? await opts.adapters.loadAvatarLibrary()
			: [];
		spec = applyMergeAiLibraryStills(spec, library);
		if (spec.kind === "storyline") {
			const missing = mergeAiMissingAvatarStill(spec);
			if (missing) throw new Error(missing);
		}
	}

	const running = (patch: Partial<MergeRowAiContent>): MergeRow => ({
		...opts.row,
		aiContent: {
			specHash,
			...opts.row.aiContent,
			status: "running",
			...patch,
		},
	});

	try {
		if (spec.kind === "still") {
			opts.onStatus?.("Generating still…");
			const stillUrl = await opts.adapters.generateStill(spec);
			if (!isHttpMediaUrl(stillUrl)) {
				throw new Error("Still generation finished without a URL");
			}
			return {
				...opts.row,
				aiContent: { specHash, stillUrl, status: "ready" },
				values: { ...opts.row.values, [spec.targetKey]: stillUrl },
			};
		}

		opts.onStatus?.("Generating storyline hops…");
		const result = await opts.adapters.ensureStorylineHops({
			row: running({
				hopIndex: 1,
				hopCount: spec.scenes.length,
			}),
			spec,
			onStatus: opts.onStatus,
		});
		return {
			...opts.row,
			aiContent: {
				specHash,
				storylineId: result.storylineId,
				generationId: result.generationId,
				hops: result.hops,
				status: "ready",
				hopCount: result.hops.length,
			},
		};
	} catch (err) {
		const message = err instanceof Error ? err.message : String(err);
		return {
			...opts.row,
			aiContent: {
				specHash,
				...opts.row.aiContent,
				status: "error",
				error: message,
			},
		};
	}
}

async function fetchJson(
	url: string,
	init?: RequestInit,
): Promise<Record<string, unknown>> {
	const res = await fetch(url, { credentials: "include", ...init });
	const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
	if (!res.ok) {
		throw new Error(
			typeof body.error === "string" ? body.error : `${url} failed (${res.status})`,
		);
	}
	return body;
}

async function waitForMcpJob(jobId: string): Promise<Record<string, unknown>> {
	let pollId = jobId;
	for (let i = 0; i < 600; i++) {
		const body = await fetchJson(`/api/mcp/jobs/${encodeURIComponent(pollId)}`);
		// The server may follow a retry and name the job it is reporting.
		pollId = adoptPolledJobId(pollId, body);
		if (body.done === true || body.status === "done") return body;
		if (body.failed === true || body.status === "error") {
			throw new Error(
				typeof body.error === "string" ? body.error : "AI job failed",
			);
		}
		await sleep(2000);
	}
	throw new Error("Timed out waiting for an AI job");
}

function urlFromJobResult(body: Record<string, unknown>): string | null {
	if (typeof body.url === "string" && isHttpMediaUrl(body.url)) return body.url;
	const fromCompose = composeUrlFromResult(body);
	if (fromCompose) return fromCompose;
	const result = body.result;
	if (result && typeof result === "object") {
		const nested = composeUrlFromResult(result);
		if (nested) return nested;
		const row = result as Record<string, unknown>;
		if (typeof row.url === "string" && isHttpMediaUrl(row.url)) return row.url;
	}
	return null;
}

export async function browserGenerateStill(spec: MergeAiStillSpec): Promise<string> {
	const path =
		spec.mode === "compose"
			? "/api/ai-content/compose"
			: "/api/ai-content/generate-image";
	const body = await fetchJson(path, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(
			spec.mode === "compose"
				? { prompt: spec.prompt, images: spec.images }
				: { prompt: spec.prompt },
		),
	});
	if (typeof body.jobId === "string" && body.jobId && body.status === "running") {
		const done = await waitForMcpJob(body.jobId);
		const url = urlFromJobResult(done);
		if (!url) throw new Error("Still job finished without a URL");
		return url;
	}
	const url = urlFromJobResult(body);
	if (!url) throw new Error("Still generation finished without a URL");
	return url;
}

type HydratedScene = {
	id?: string;
	sortOrder?: number;
	outputUrl?: string | null;
	status?: string | null;
	durationSec?: number;
	motionPrompt?: string;
};

function hopsFromScenes(scenes: HydratedScene[]): MergeAiHop[] {
	return [...scenes]
		.sort((a, b) => (a.sortOrder ?? 0) - (b.sortOrder ?? 0))
		.map((s) => ({
			url: typeof s.outputUrl === "string" ? s.outputUrl : "",
			durationSec:
				typeof s.durationSec === "number" && s.durationSec > 0 ? s.durationSec : 5,
			status: s.status ?? (isHttpMediaUrl(s.outputUrl) ? "done" : s.status),
		}));
}

async function getStoryline(id: string): Promise<{
	scenes: HydratedScene[];
	generationId: string | null;
	storylineId: string;
}> {
	const body = await fetchJson(`/api/storylines/${id}`);
	const scenes = Array.isArray(body.scenes) ? (body.scenes as HydratedScene[]) : [];
	const generationId =
		typeof body.generationId === "string"
			? body.generationId
			: null;
	return { scenes, generationId, storylineId: id };
}

function scenePayload(spec: MergeAiStorylineSpec) {
	return spec.scenes.map((s, i) => ({
		sortOrder: i,
		motionPrompt: s.motionPrompt,
		durationSec: s.durationSec,
		lines: s.lines,
		script: primaryScript(s.lines) ?? "",
		startFrameUrl: s.startFrameUrl ?? null,
		endFrameUrl: s.endFrameUrl ?? null,
	}));
}

function avatarInputs(spec: MergeAiStorylineSpec) {
	return Object.entries(spec.avatars).map(([avatarId, imageUrl]) => ({
		avatarId,
		imageUrl: imageUrl || undefined,
	}));
}

function objectInputs(spec: MergeAiStorylineSpec) {
	return Object.entries(spec.objects).map(([objectId, imageUrl]) => ({
		objectId,
		imageUrl: imageUrl || undefined,
	}));
}

async function waitForSceneOutput(
	storylineId: string,
	sortOrder: number,
): Promise<HydratedScene> {
	for (let i = 0; i < 90; i++) {
		const pack = await getStoryline(storylineId);
		const scene = pack.scenes.find((s) => (s.sortOrder ?? 0) === sortOrder);
		if (scene?.status === "failed") {
			throw new Error(`Hop ${sortOrder + 1} failed`);
		}
		if (scene && isHttpMediaUrl(scene.outputUrl)) return scene;
		await sleep(2000);
	}
	throw new Error(`Timed out waiting for hop ${sortOrder + 1}`);
}

export async function browserEnsureStorylineHops(opts: {
	row: MergeRow;
	spec: MergeAiStorylineSpec;
	onStatus?: (message: string | null) => void;
	pipelineName?: string;
}): Promise<{ storylineId: string; generationId?: string; hops: MergeAiHop[] }> {
	const existingId = opts.row.aiContent?.storylineId;
	let storylineId = existingId;
	let generationId = opts.row.aiContent?.generationId ?? null;

	if (storylineId) {
		try {
			await fetchJson(`/api/storylines/${storylineId}/scenes`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ scenes: scenePayload(opts.spec) }),
			});
		} catch {
			storylineId = undefined;
		}
	}

	if (!storylineId) {
		const created = await fetchJson("/api/storylines", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: `${opts.pipelineName || "Pipeline"} / ${opts.row.id}`,
				layout: opts.spec.layout,
				selectedAvatars: opts.spec.avatars,
				selectedObjects: opts.spec.objects,
				scenes: scenePayload(opts.spec),
			}),
		});
		const sl = created.storyline as { id?: string } | undefined;
		storylineId =
			(typeof sl?.id === "string" && sl.id) ||
			(typeof created.id === "string" ? created.id : "");
		if (!storylineId) throw new Error("Storyline create returned no id");
	}

	let pack = await getStoryline(storylineId);
	generationId = pack.generationId ?? generationId;

	for (let i = 0; i < opts.spec.scenes.length; i++) {
		const authored = opts.spec.scenes[i];
		const scene = pack.scenes.find((s) => (s.sortOrder ?? 0) === i) ?? pack.scenes[i];
		if (scene && isHttpMediaUrl(scene.outputUrl) && scene.status !== "failed") {
			continue;
		}
		opts.onStatus?.(
			`Generating hop ${i + 1}/${opts.spec.scenes.length}…`,
		);
		const script = primaryScript(authored.lines);
		const payload: Record<string, unknown> = {
			storylineId,
			storylineSceneId: scene?.id,
			motionPrompt: authored.motionPrompt,
			durationSec: authored.durationSec,
			startFrameUrl: authored.startFrameUrl ?? undefined,
			endFrameUrl: authored.endFrameUrl ?? undefined,
			layout: opts.spec.layout,
			avatars: avatarInputs(opts.spec),
			objects: objectInputs(opts.spec),
			...(script ? { script, lines: authored.lines } : {}),
			...(authored.lines[0]?.voiceId
				? { voiceId: authored.lines[0].voiceId }
				: {}),
			...(authored.lines[0]?.avatarId
				? { speakerAvatarId: authored.lines[0].avatarId }
				: {}),
		};

		let jobId: string | null = null;
		if (i === 0 || !generationId) {
			const started = await fetchJson("/api/ai-content/generate", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(payload),
			});
			if (typeof started.generationId === "string") {
				generationId = started.generationId;
			}
			if (typeof started.jobId === "string") jobId = started.jobId;
		} else {
			const expanded = await fetchJson(
				`/api/ai-content/generations/${generationId}`,
				{
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						op: "expand",
						sortOrder: i,
						...payload,
					}),
				},
			);
			if (typeof expanded.jobId === "string") jobId = expanded.jobId;
		}
		if (jobId) await waitForMcpJob(jobId);
		await waitForSceneOutput(storylineId, i);
		pack = await getStoryline(storylineId);
		generationId = pack.generationId ?? generationId;
	}

	const hops = hopsFromScenes(pack.scenes).filter((h) => isHttpMediaUrl(h.url));
	if (hops.length < opts.spec.scenes.length) {
		throw new Error(
			`Expected ${opts.spec.scenes.length} hops, got ${hops.length}`,
		);
	}

	try {
		await fetchJson(`/api/storylines/${storylineId}/outputs`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				kind: "joined",
				clipUrls: hops.map((h) => h.url),
				createdFromGenerationId: generationId,
			}),
		});
	} catch {
		// Output record is bookkeeping; hops are what generate needs.
	}

	return {
		storylineId,
		generationId: generationId ?? undefined,
		hops,
	};
}

async function browserLoadAvatarLibrary(): Promise<AvatarStillLibraryEntry[]> {
	const body = await fetchJson("/api/avatars");
	return Array.isArray(body.avatars)
		? (body.avatars as AvatarStillLibraryEntry[])
		: [];
}

export function browserMergeAiAdapters(pipelineName?: string): MergeAiPrepareAdapters {
	return {
		generateStill: browserGenerateStill,
		ensureStorylineHops: (opts) =>
			browserEnsureStorylineHops({ ...opts, pipelineName }),
		loadAvatarLibrary: browserLoadAvatarLibrary,
	};
}
