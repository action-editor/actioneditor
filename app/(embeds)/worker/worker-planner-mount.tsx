"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	type BulkGenerateConfig,
	DEFAULT_BULK_GENERATE,
	normalizeBulkGenerate,
} from "@/lib/bulk-generate/types";
import type { LikedClip } from "@/lib/bulk-generate/liked-clips";
import type { MergeTableWrite } from "@/lib/bulk-generate/table-write";
import { BulkGenerateSection } from "@/packages/actioneditor-editor/editor/BulkGenerateSection";
import {
	readStoredLikedClips,
	readStoredPipeline,
} from "@/packages/actioneditor-editor/services/stored-run-inputs";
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
 * So when the worker is bound to a pipeline (worker-planner-host.tsx says which),
 * we mount that section (visually hidden) seeded from the pipeline's persisted `generation_settings`, exactly as
 * the PipelineDetailDrawer does. Each target ratio's template is loaded by the
 * run itself as it walks sizes, so nothing here has to know the layout. It also
 * reads the liked clips of the selected sources.
 *
 * What is read here is what the section shows until a run. The page stays open
 * for days, so each run reads the settings, sources and liked clips again
 * (services/stored-run-inputs.ts). There is no drawer here to save a table a run
 * imports, so `saveTable` does.
 */

const DEFAULT_MIN_CLIP_LENGTH = 8;
const DEFAULT_MAX_CLIP_LENGTH = 90;

interface GenerationSettings {
	bulkGenerate?: BulkGenerateConfig;
	minClipLength?: number;
	maxClipLength?: number;
	[key: string]: unknown;
}

export interface WorkerPlannerMountProps {
	pipelineId: string;
	/** Called once: the section is up, or the pipeline could not be read. */
	onSettled?: (opened: boolean) => void;
}

export function WorkerPlannerMount({ pipelineId, onSettled }: WorkerPlannerMountProps) {
	const [gs, setGs] = useState<GenerationSettings | null>(null);
	const [pipelineName, setPipelineName] = useState("Pipeline");
	const [error, setError] = useState<string | null>(null);
	const [likedClips, setLikedClips] = useState<LikedClip[]>([]);
	const settledRef = useRef(onSettled);
	settledRef.current = onSettled;
	// After the commit that draws the section, so its handlers are registered.
	const opened = gs !== null;
	useEffect(() => {
		if (opened || error) settledRef.current?.(opened && !error);
	}, [opened, error]);

	useEffect(() => {
		// Which pipeline this page holds, for the MCP relay (isRunnableHere in
		// mcp-relay-client: a run for another opens that one first) and for the
		// machine (context-pool.mjs, which loads no page that has it already).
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
				const stored = await readStoredPipeline(pipelineId);
				if (!stored) throw new Error(`pipeline ${pipelineId} not found`);
				const liked = await readStoredLikedClips(stored);
				if (cancelled) return;
				setPipelineName(stored.name ?? "Pipeline");
				setLikedClips(liked.clips);
				setGs((stored.generation_settings ?? {}) as GenerationSettings);
			} catch (e) {
				if (!cancelled) setError(e instanceof Error ? e.message : String(e));
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [pipelineId]);

	const saveTable = useCallback(
		async (write: MergeTableWrite): Promise<void> => {
			const res = await fetch("/api/pipeline-configs", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				credentials: "include",
				body: JSON.stringify({ id: pipelineId, mergeTable: write }),
			});
			if (res.ok) return;
			const body = (await res.json().catch(() => null)) as { error?: string } | null;
			throw new Error(body?.error || `the server answered ${res.status}`);
		},
		[pipelineId],
	);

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
				publish={agent.posting.publish}
				narrateSlides={agent.narrateSlides === true}
				karaoke={agent.karaoke}
				musicBed={agent.musicBed}
				saveTable={saveTable}
			/>
		</div>
	);
}

export default WorkerPlannerMount;
