"use client";

import { useEffect, useMemo, useState } from "react";
import {
	type BulkGenerateConfig,
	DEFAULT_BULK_GENERATE,
	normalizeBulkGenerate,
} from "@/lib/bulk-generate/types";
import {
	collectLikedClips,
	type LikedClip,
	type LikedClipSourceFile,
} from "@/lib/bulk-generate/liked-clips";
import { BulkGenerateSection } from "@/packages/actioneditor-editor/editor/BulkGenerateSection";
import { isSelectedFootageFile } from "@/lib/rss/types";
import { normalizePipelineAgent } from "@/lib/pipeline/agent/settings";

/**
 * worker-planner-mount.tsx — Mounts a pipeline's Generate tab headlessly.
 *
 * The always-available relay handlers (TTS, STT, LLM, SVG, editor_*,
 * template_render_video, editor_render_preview) register automatically when the
 * relay starts. The bulk tools — `generate_run`, `generate_videos_from_csv`,
 * `generate_videos_from_clips` — are registered by `BulkGenerateSection` at
 * mount because they need the pipeline's config context.
 *
 * So when the worker is bound to a pipeline, we mount that section (visually
 * hidden) seeded from the pipeline's persisted `generation_settings`, exactly as
 * the PipelineDetailDrawer does. Each target ratio's template is loaded by the
 * run itself as it walks sizes, so nothing here has to know the layout. It also
 * hydrates liked clips from selected sources' `clip_analysis_json` so footage
 * matching works in the cloud without a real UI session.
 */

const DEFAULT_MIN_CLIP_LENGTH = 8;
const DEFAULT_MAX_CLIP_LENGTH = 90;

interface SelectedSourceFile {
	fileId?: string;
	provider?: string;
	name?: string;
	url?: string;
	contentType?: string;
	sourceId?: string;
}

interface GenerationSettings {
	bulkGenerate?: BulkGenerateConfig;
	minClipLength?: number;
	maxClipLength?: number;
	selectedFiles?: Record<string, SelectedSourceFile>;
	[key: string]: unknown;
}

interface PipelineConfigRow {
	id: string;
	name?: string;
	generation_settings?: GenerationSettings;
	/** The pipeline's kit as the server normalizes it. */
	source_kit?: { selectedFiles?: Record<string, SelectedSourceFile> };
}

export function WorkerPlannerMount({ pipelineId }: { pipelineId: string }) {
	const [gs, setGs] = useState<GenerationSettings | null>(null);
	const [pipelineName, setPipelineName] = useState("Pipeline");
	const [error, setError] = useState<string | null>(null);
	const [likedClips, setLikedClips] = useState<LikedClip[]>([]);

	useEffect(() => {
		// Advertise which pipeline this headless page is bound to so the MCP
		// relay can skip jobs meant for a different pipeline until ensure()
		// rebinds us (see isRunnableHere in mcp-relay-client).
		(window as unknown as { __workerPipelineId?: string | null }).__workerPipelineId =
			pipelineId;
		return () => {
			const w = window as unknown as { __workerPipelineId?: string | null };
			if (w.__workerPipelineId === pipelineId) w.__workerPipelineId = null;
		};
	}, [pipelineId]);

	useEffect(() => {
		let cancelled = false;
		void (async () => {
			try {
				const res = await fetch("/api/pipeline-configs", { credentials: "include" });
				if (!res.ok) throw new Error(`pipeline-configs ${res.status}`);
				const { configs } = (await res.json()) as { configs: PipelineConfigRow[] };
				const cfg = (configs ?? []).find((c) => c.id === pipelineId);
				if (!cfg) throw new Error(`pipeline ${pipelineId} not found`);
				if (cancelled) return;
				setPipelineName(cfg.name ?? "Pipeline");
				// Take sources from the kit the server normalized, falling back to the
				// raw setting.
				const gen = (cfg.generation_settings ?? {}) as GenerationSettings;
				const kitFiles = cfg.source_kit?.selectedFiles;
				setGs(kitFiles ? { ...gen, selectedFiles: kitFiles } : gen);
			} catch (e) {
				if (!cancelled) setError(e instanceof Error ? e.message : String(e));
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [pipelineId]);

	// Hydrate liked clips from selected sources (mirrors PipelineDetailDrawer
	// eager transcript/clip-analysis fetch). Without this, cloud
	// `generate_videos_from_clips` always sees an empty likedClips list.
	useEffect(() => {
		if (!gs) return;
		const files = Object.values(gs.selectedFiles ?? {}).filter(
			(f): f is SelectedSourceFile & { fileId: string; provider: string; name: string } =>
				Boolean(f?.fileId && f?.provider && f?.name) && isSelectedFootageFile(f),
		);
		if (files.length === 0) {
			setLikedClips([]);
			return;
		}

		const byProvider = new Map<string, string[]>();
		for (const f of files) {
			const list = byProvider.get(f.provider);
			if (list) list.push(f.fileId);
			else byProvider.set(f.provider, [f.fileId]);
		}

		let cancelled = false;
		void (async () => {
			const clipsByFileId: Record<string, unknown[] | undefined> = {};
			for (const [provider, ids] of byProvider) {
				for (let i = 0; i < ids.length; i += 100) {
					const chunk = ids.slice(i, i + 100);
					try {
						const res = await fetch(
							`/api/external-transcripts?provider=${encodeURIComponent(provider)}&fileIds=${encodeURIComponent(chunk.join(","))}`,
							{ credentials: "include" },
						);
						if (!res.ok) continue;
						const data = (await res.json()) as {
							items?: Record<
								string,
								{
									clip_analysis_status?: string;
									clip_analysis_json?: unknown[];
								}
							>;
						};
						const items = data.items ?? {};
						for (const id of chunk) {
							const item = items[id];
							if (
								item &&
								(item.clip_analysis_status === "done" ||
									item.clip_analysis_status === "partial") &&
								Array.isArray(item.clip_analysis_json)
							) {
								clipsByFileId[id] = item.clip_analysis_json;
							}
						}
					} catch {
						/* non-critical — generate will report empty likes */
					}
				}
			}
			if (cancelled) return;
			const sourceFiles: LikedClipSourceFile[] = files.map((f) => ({
				fileId: f.fileId,
				provider: f.provider,
				name: f.name,
				url: f.url,
				contentType: f.contentType,
				sourceId: f.sourceId,
			}));
			setLikedClips(collectLikedClips(sourceFiles, clipsByFileId));
		})();

		return () => {
			cancelled = true;
		};
	}, [gs]);

	// Local generate state seeded from the persisted settings (mirrors the drawer).
	const [bulkGenerate, setBulkGenerate] = useState<BulkGenerateConfig>(() =>
		normalizeBulkGenerate(DEFAULT_BULK_GENERATE),
	);
	const [clipLength, setClipLength] = useState<{ min: number; max: number }>({
		min: DEFAULT_MIN_CLIP_LENGTH,
		max: DEFAULT_MAX_CLIP_LENGTH,
	});

	useEffect(() => {
		if (!gs) return;
		setBulkGenerate(normalizeBulkGenerate(gs.bulkGenerate ?? DEFAULT_BULK_GENERATE));
		setClipLength({
			min: gs.minClipLength ?? DEFAULT_MIN_CLIP_LENGTH,
			max: gs.maxClipLength ?? DEFAULT_MAX_CLIP_LENGTH,
		});
	}, [gs]);

	// Kept offscreen — we only need the section mounted so it registers handlers.
	const hiddenStyle = useMemo<React.CSSProperties>(
		() => ({
			position: "absolute",
			left: -99999,
			top: 0,
			width: 1200,
			height: 2000,
			overflow: "hidden",
			pointerEvents: "none",
			opacity: 0,
		}),
		[],
	);

	if (error) {
		return (
			<div style={{ fontFamily: "monospace", padding: 12, color: "var(--red-11)" }}>
				generate mount error: {error}
			</div>
		);
	}
	if (!gs) {
		return (
			<div style={{ fontFamily: "monospace", padding: 12 }}>
				loading generate settings for {pipelineId}…
			</div>
		);
	}

	const agent = normalizePipelineAgent(gs.agent);

	return (
		<div style={hiddenStyle} aria-hidden>
			<BulkGenerateSection
				config={bulkGenerate}
				onChange={setBulkGenerate}
				pipelineId={pipelineId}
				pipelineName={pipelineName}
				likedClips={likedClips}
				onClipLengthChange={(key, value) =>
					setClipLength((prev) => ({
						...prev,
						[key]:
							value ??
							(key === "min" ? DEFAULT_MIN_CLIP_LENGTH : DEFAULT_MAX_CLIP_LENGTH),
					}))
				}
				narrateSlides={agent.narrateSlides === true}
				karaoke={agent.karaoke}
				musicBed={agent.musicBed}
			/>
		</div>
	);
}

export default WorkerPlannerMount;
