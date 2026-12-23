"use client";

import { Cloud } from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { useEffect, useRef } from "react";
import { TranscribeButton, type TranscribeActions, type TranscribeWiring, type TranscriptResult } from "@/components/transcribe-button";
import type { SourcePart } from "@/lib/bulk-generate/source-parts";
import { useExportCapabilities } from "@/lib/render/use-export-capabilities";
import { TranscribeRunOn, useTranscribeMachines } from "../components/RunOnChoice";

/**
 * Transcribe in the previewer for a file with no transcript: the Sources row's
 * button, with the same "Run on" (this browser, the person's own machines, the
 * cloud). The finished transcript goes on the file's row, where the previewer
 * and everyone else read it. Keyed by file where it is used, so a run started
 * on one file saves to that file after paging to the next.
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
	/** The cloud has the job: follow it. */
	onCloudJob: (jobId: string) => void;
	/** Straight to the cloud (a phone, whose browser cannot hold the speech model). */
	onCloud: () => void;
	/** "Make this file fully searchable" presses this control itself (TranscribeWiring). */
	wiring?: TranscribeWiring;
}> = ({ provider, fileId, sourceId, name, mediaType, url, parts, onSaved, onCloudJob, onCloud, wiring }) => {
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
				onComplete={(transcript: TranscriptResult) => {
					wiring?.onResult?.(transcript.words?.length ?? 0);
					void save({ status: "done", transcript }).then(onSaved);
				}}
				actions={cloudOnly ? undefined : actions}
				onPhase={wiring?.onPhase}
				onError={(error) => void save({ status: "failed", error })}
				onCloudJob={onCloudJob}
				deviceOff={phone}
				compact
			/>
		</span>
	);
};
