"use client";

import { Loader2 } from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useState } from "react";
import { TranscribeButton, type ChunkProgress, type TranscriptResult, type TranscriptWord } from "@/components/transcribe-button";
import { loadedSttModelId } from "@/lib/transcript/stt-model";
import {
	beginLocalTranscribeJob,
	endLocalTranscribeJob,
	reportLocalTranscribeJob,
	useLocalTranscribeJob,
} from "../services/local-transcribe-jobs";
import { joinCaptionWords } from "@/packages/actioneditor-core/src/text/caption-layout";

/**
 * Transcribe for a file on this computer, in the preview: Whisper in this tab,
 * nothing sent anywhere. Each chunk's words go on the file's record as they
 * come (the preview's transcript reads them from there), the finished
 * transcript replaces them, and a run that stopped part way carries on from
 * its last chunk. A run the Sources row started shows here instead of a second
 * button.
 */
export const LocalTranscribeControl: React.FC<{
	fileId: string;
	/** A URL this tab can read the file from (blob:). */
	url: string;
	mediaType: "video" | "audio";
}> = ({ fileId, url, mediaType }) => {
	const job = useLocalTranscribeJob(fileId);
	const [mine, setMine] = useState(false);
	const [resume, setResume] = useState<{ done: number; total: number; words: TranscriptWord[] } | null>(null);

	useEffect(() => {
		let cancelled = false;
		void import("../services/local-sources").then(async ({ readLocalSource }) => {
			const row = await readLocalSource(fileId);
			const partial = row?.transcript ? null : row?.transcriptPartial;
			if (cancelled || !partial || partial.words.length === 0) return;
			setResume({ done: partial.chunksDone, total: partial.chunksTotal, words: partial.words as TranscriptWord[] });
		});
		return () => {
			cancelled = true;
		};
	}, [fileId]);

	const onChunkComplete = useCallback(
		(p: ChunkProgress) => {
			reportLocalTranscribeJob(fileId, p.chunksDone, p.chunksTotal);
			if (p.partialWords.length === 0) return;
			void import("../services/local-sources").then(({ setLocalSourceTranscriptPartial }) =>
				setLocalSourceTranscriptPartial(fileId, {
					words: p.partialWords,
					text: joinCaptionWords(p.partialWords.map((w) => w.text)),
					model: loadedSttModelId(),
					language: "en",
					chunksDone: p.chunksDone,
					chunksTotal: p.chunksTotal,
				}),
			);
		},
		[fileId],
	);

	const onComplete = useCallback(
		(result: TranscriptResult) => {
			void import("../services/local-sources").then(({ setLocalSourceTranscript }) =>
				setLocalSourceTranscript(fileId, result as unknown as Record<string, unknown>),
			);
		},
		[fileId],
	);

	if (job && !mine) {
		return (
			<span data-tour="transcribe" className="inline-flex items-center gap-1 rounded-md border border-border bg-background-tertiary px-2 py-0.5 text-10px text-text-secondary">
				<Loader2 size={10} className="animate-spin" />
				{job.chunksTotal > 0 ? `Transcribing ${job.chunksDone} of ${job.chunksTotal}` : "Transcribing…"}
				<span className="text-9px text-text-muted">on this device</span>
			</span>
		);
	}

	return (
		<span data-tour="transcribe" className="inline-flex">
		<TranscribeButton
			url={url}
			mediaType={mediaType}
			existingStatus={resume ? "processing" : "none"}
			completedChunks={resume?.done}
			completedChunksTotal={resume?.total}
			partialWords={resume?.words}
			onChunkComplete={onChunkComplete}
			onComplete={onComplete}
			onBusyChange={(busy) => {
				setMine(busy);
				if (busy) beginLocalTranscribeJob(fileId);
				else endLocalTranscribeJob(fileId);
			}}
			compact
		/>
		</span>
	);
};
