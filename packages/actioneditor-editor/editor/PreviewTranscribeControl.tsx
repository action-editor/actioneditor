"use client";

import { Cloud } from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { useEffect, useRef } from "react";
import { TranscribeButton, type TranscribeActions, type TranscribeWiring, type TranscriptResult } from "@/components/transcribe-button";
import type { SourcePart } from "@/lib/bulk-generate/source-parts";
import { joinCaptionWords } from "@/packages/actioneditor-core/src/text/caption-layout";
import { loadSavedTranscribeResume, noteStoppedHere, resumeMarks } from "@/lib/transcript/page-resume";
import { loadedSttModelId } from "@/lib/transcript/stt-model";
import { useExportCapabilities } from "@/lib/render/use-export-capabilities";
import { TranscribeRunOn, useTranscribeMachines } from "../components/RunOnChoice";

/**
 * Transcribe in the previewer for a file with no transcript: the Sources row's
 * button, with the same "Run on" (this browser, the person's own machines, the
 * cloud). The words go on the file's row after every chunk (or part of a split
 * source), so a run that stopped carries on from there, and the finished
 * transcript replaces them, where the previewer and everyone else read it.
 * Keyed by file where it is used, so a run started on one file saves to that
 * file after paging to the next.
 */
export const PreviewTranscribeControl: React.FC<{
	provider: string;
	/** The file that holds the transcript (a split source's first part). */
	fileId: string;
	sourceId?: string;
	name: string;
	mediaType: "video" | "audio";
	url: string;
	parts: SourcePart[] | null;
	/** A transcript was saved: read it. */
	onSaved: () => void;
	/** A run here started, or stopped before its end: `saved` once the words so far are on the row. */
	onRun?: (run: "started" | "ended" | "saved") => void;
	/** How far a run that stopped got, for the note beside Resume. */
	stoppedAt?: { done: number; total: number } | null;
	/** The cloud has the job: follow it. */
	onCloudJob: (jobId: string) => void;
	/** Straight to the cloud (a phone, whose browser cannot hold the speech model). */
	onCloud: () => void;
	/** "Make this file fully searchable" presses this control itself (TranscribeWiring). */
	wiring?: TranscribeWiring;
}> = ({ provider, fileId, sourceId, name, mediaType, url, parts, onSaved, onRun, stoppedAt, onCloudJob, onCloud, wiring }) => {
	const t = useTranslations("pipelineSources");
	const caps = useExportCapabilities();
	const phone = caps.ready && caps.isMobile;
	const { picked } = useTranscribeMachines();

	// In order: the last part-way write must not land after the finished one.
	const chain = useRef<Promise<unknown>>(Promise.resolve());
	const save = (body: Record<string, unknown>) => {
		const write = chain.current.then(async () => {
			const res = await fetch("/api/external-transcripts", {
				method: "PATCH",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ provider, providerFileId: fileId, sourceId, filename: name, ...body }),
			});
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
		});
		chain.current = write.catch((err) => console.warn("[transcribe] could not save the transcript:", err));
		return chain.current;
	};

	/** The run ended by itself (finished or failed): its own handler says what happens next. */
	const settled = useRef(false);
	/** This run has put words on the row. A run on the person's own machine never does, and its message stays on the button. */
	const wrote = useRef(false);
	/** How many chunks the last save counted. */
	const savedChunks = useRef(0);

	// On a phone with no machine picked the control is the cloud button below: that is the press.
	const cloudOnly = phone && !picked;
	const onCloudRef = useRef(onCloud);
	onCloudRef.current = onCloud;
	const actions = wiring?.actions;
	useEffect(() => {
		if (!actions || !cloudOnly) return;
		const mine: TranscribeActions = { start: async () => onCloudRef.current(), cancel: () => {} };
		actions.current = mine;
		return () => {
			if (actions.current === mine) actions.current = null;
		};
	}, [actions, cloudOnly]);

	const whole = parts && parts.length > 1 && parts.every((p) => p.url) ? parts : null;
	const totalDurationSec = whole ? Math.max(...whole.map((p) => p.endSec)) : null;

	if (cloudOnly) {
		return (
			<span data-tour="transcribe" className="inline-flex flex-wrap items-center gap-1.5">
				<button
					type="button"
					onClick={onCloud}
					className="inline-flex items-center gap-1 rounded-md border border-primary/40 px-2 py-0.5 text-11px text-text-primary hover:bg-primary/10"
				>
					<Cloud size={10} aria-hidden="true" />
					{t("sourcesTab.transcriber.transcribeCloud")}
				</button>
				<TranscribeRunOn deviceOff />
			</span>
		);
	}

	return (
		<span data-tour="transcribe" className="inline-flex">
			<TranscribeButton
				url={url}
				mediaType={mediaType}
				parts={whole?.map((p) => ({ url: p.url ?? "", startSec: p.startSec, overlapSec: p.overlapSec }))}
				totalDurationSec={totalDurationSec}
				handoff={{
					tool: "source_transcribe",
					args: { url, mediaType, name, provider, fileId, ...(whole ? { parts: whole, totalDurationSec } : {}) },
				}}
				existingStatus={stoppedAt ? "processing" : "none"}
				completedChunks={stoppedAt?.done}
				completedChunksTotal={stoppedAt?.total}
				loadResume={(signal) => loadSavedTranscribeResume({ provider, fileId, sourceId }, signal)}
				onChunkComplete={(p) => {
					if (p.partialWords.length === 0) return;
					wrote.current = true;
					savedChunks.current = p.chunksDone;
					void save({
						status: "processing",
						transcript: {
							model: loadedSttModelId(),
							language: p.language || "en",
							text: joinCaptionWords(p.partialWords.map((w) => w.text)),
							words: p.partialWords,
							duration_sec: null,
							...resumeMarks(p),
						},
						chunksDone: p.chunksDone,
						chunksTotal: p.chunksTotal,
					});
				}}
				onBusyChange={(busy) => {
					if (busy) {
						settled.current = false;
						wrote.current = false;
						noteStoppedHere(provider, fileId, null);
					}
					onRun?.(busy ? "started" : "ended");
					// Paused: the words so far are read once the last of them is saved. A failure keeps its message on the button.
					if (!busy && !settled.current && wrote.current) {
						noteStoppedHere(provider, fileId, savedChunks.current);
						void chain.current.then(() => onRun?.("saved"));
					}
				}}
				onComplete={(transcript: TranscriptResult) => {
					settled.current = true;
					wiring?.onResult?.(transcript.words?.length ?? 0);
					void save({ status: "done", transcript }).then(onSaved);
				}}
				actions={cloudOnly ? undefined : actions}
				onPhase={wiring?.onPhase}
				onError={(error) => {
					settled.current = true;
					void save({ status: "failed", error });
				}}
				onCloudJob={onCloudJob}
				deviceOff={phone}
				compact
			/>
		</span>
	);
};
