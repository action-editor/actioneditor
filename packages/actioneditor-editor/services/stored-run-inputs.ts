/**
 * stored-run-inputs.ts — What a pipeline holds now, read just before a run an AI
 * app asked for.
 *
 * The Generate section renders from what its host handed it: the drawer's copy
 * in a person's tab, the hidden section's on a machine. Both were read when the
 * page opened the pipeline, so a source selected or a clip idea liked since (by
 * the AI app's last call, another tab, a teammate) was not in the run, and a run
 * from liked clips made no videos. A machine keeps its page open for days.
 */

import { NothingToRenderError } from "@/lib/bulk-generate/empty-run";
import {
	collectLikedClips,
	type LikedClip,
	type LikedClipSourceFile,
} from "@/lib/bulk-generate/liked-clips";
import { parseManifest } from "@/lib/bulk-generate/source-parts";
import type { SourcePart } from "@/lib/bulk-generate/source-parts";
import { normalizePipelineAgent } from "@/lib/pipeline/agent/settings";
import type { PipelineAgentSettings } from "@/lib/pipeline/agent/types";
import { isSelectedFootageFile } from "@/lib/rss/types";

/** A selected source as the pipeline's settings keep it. */
export interface StoredSourceFile {
	fileId?: string;
	provider?: string;
	name?: string;
	url?: string;
	contentType?: string;
	sourceId?: string;
	parts?: SourcePart[];
}

export interface StoredPipeline {
	id: string;
	name?: string;
	generation_settings?: Record<string, unknown>;
	/** The pipeline's sources as the server normalizes them. */
	source_kit?: { selectedFiles?: Record<string, StoredSourceFile> };
}

/** Before a read that failed is asked again. */
const AGAIN_MS = 1_500;

/** One read of our server, asked a second time when the first got no answer or a server error. */
async function readJson<T>(url: string): Promise<T> {
	const ask = async (): Promise<Response> => {
		const res = await fetch(url, { credentials: "include" });
		if (!res.ok) throw Object.assign(new Error(`the server answered ${res.status}`), { final: res.status < 500 && res.status !== 429 });
		return res;
	};
	const res = await ask().catch(async (e: Error & { final?: boolean }) => {
		if (e.final) throw e;
		await new Promise((resolve) => setTimeout(resolve, AGAIN_MS));
		return ask();
	});
	return (await res.json()) as T;
}

/** An account's pipeline as it is stored now. Null when it is not one this person can open. */
export async function readStoredPipeline(pipelineId: string): Promise<StoredPipeline | null> {
	const { configs } = await readJson<{ configs?: StoredPipeline[] }>("/api/pipeline-configs").catch((e: unknown) => {
		throw new NothingToRenderError(`The pipeline's settings could not be read (${e instanceof Error ? e.message : String(e)}). Try again.`);
	});
	return (configs ?? []).find((c) => c.id === pipelineId) ?? null;
}

export interface StoredLikedClips {
	clips: LikedClip[];
	/** Video and audio files selected as sources. */
	files: number;
	/** Clip ideas on them, liked or not. */
	ideas: number;
	/** Why some files' ideas are missing here, when they could not be read. A run that needs them does not start. */
	unread?: string;
}

/** Files asked for per request: the route's own limit. */
const FILES_PER_READ = 100;

/** The liked clips of a pipeline's selected files, as they are stored now. */
export async function readStoredLikedClips(pipeline: StoredPipeline): Promise<StoredLikedClips> {
	const selected =
		pipeline.source_kit?.selectedFiles ??
		(pipeline.generation_settings?.selectedFiles as Record<string, StoredSourceFile> | undefined) ??
		{};
	const files = Object.values(selected).filter(
		(f): f is StoredSourceFile & { fileId: string; provider: string } => !!f?.fileId && !!f.provider && isSelectedFootageFile(f),
	);
	const ideasByFile: Record<string, unknown[]> = {};
	const partsByFile: Record<string, SourcePart[]> = {};
	let unread: string | undefined;

	// A file on this computer: its ideas are in this browser, not on the server.
	const here = files.filter((f) => f.provider === "Local");
	if (here.length > 0) {
		const { readLocalSource } = await import("./local-sources");
		for (const f of here) {
			const row = await readLocalSource(f.fileId).catch(() => null);
			if (Array.isArray(row?.clipIdeas)) ideasByFile[f.fileId] = row.clipIdeas;
		}
	}
	const byProvider = new Map<string, string[]>();
	for (const f of files) {
		if (f.provider === "Local") continue;
		byProvider.set(f.provider, [...(byProvider.get(f.provider) ?? []), f.fileId]);
	}
	const reads: Array<Promise<void>> = [];
	for (const [provider, ids] of byProvider) {
		for (let i = 0; i < ids.length; i += FILES_PER_READ) {
			const some = ids.slice(i, i + FILES_PER_READ);
			const query = new URLSearchParams({ provider, fileIds: some.join(","), clips: "1" });
			reads.push(
				(async () => {
					const { items } = await readJson<{
						items?: Record<string, { clip_analysis_status?: string; clip_analysis_json?: unknown; parts_json?: unknown }>;
					}>(`/api/external-transcripts?${query}`);
					for (const id of some) {
						const item = items?.[id];
						const listed = item?.clip_analysis_status === "done" || item?.clip_analysis_status === "partial";
						if (listed && Array.isArray(item?.clip_analysis_json)) ideasByFile[id] = item.clip_analysis_json;
						const manifest = parseManifest(item?.parts_json);
						if (manifest) partsByFile[id] = manifest.parts;
					}
				})().catch((e: unknown) => {
					unread = e instanceof Error ? e.message : String(e);
				}),
			);
		}
	}
	await Promise.all(reads);

	return {
		clips: collectLikedClips(
			files.map((f): LikedClipSourceFile => ({
				fileId: f.fileId,
				provider: f.provider,
				name: f.name ?? f.fileId,
				url: f.url,
				contentType: f.contentType,
				sourceId: f.sourceId,
				parts: f.parts ?? partsByFile[f.fileId],
			})),
			ideasByFile,
		),
		files: files.length,
		ideas: Object.values(ideasByFile).reduce((n, list) => n + list.length, 0),
		...(unread ? { unread } : {}),
	};
}

/** What a run takes from the pipeline as stored, in place of what the page opened with. */
export interface StoredRunInputs {
	liked: StoredLikedClips;
	/** Auto settings: narration, karaoke, music, and what happens after the videos. */
	agent: PipelineAgentSettings;
}

export async function readStoredRunInputs(pipeline: StoredPipeline): Promise<StoredRunInputs> {
	return {
		liked: await readStoredLikedClips(pipeline),
		agent: normalizePipelineAgent(pipeline.generation_settings?.agent),
	};
}
