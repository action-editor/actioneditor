/**
 * Clip ideas into clips, on this device. An account's clips are rendered and
 * queued for review on the server; a guest's become templates saved in this
 * browser, one per idea: the source trimmed to the idea, captions from its
 * words, ready to open, tweak and export to disk.
 *
 * Built with the same steps the account pipeline uses (`buildClipIntoEditor`)
 * inside the generation lock, which puts the open project back afterwards.
 * Nothing here talks to a server.
 */

import type { SubtitleSettings } from "@/lib/caption/subtitle-builder";
import { GUEST_EDITOR_PATH } from "@/lib/editor/session";

export interface LocalClipIdea {
	title: string;
	start_sec: number;
	end_sec: number;
	text?: string;
	/** Edited words, when the person adjusted them; deleted ones are left out. */
	editedWords?: Array<{ text: string; start: number; end: number; deleted?: boolean }>;
}

export interface LocalClipBuildInput {
	clips: LocalClipIdea[];
	/** A `blob:` URL for the source file (from `localSourceUrl`). */
	sourceUrl: string;
	sourceName: string;
	/** The file on This computer the clips come from, to link the clips' media to its transcript. */
	localSourceId?: string | null;
	/** Words for captions in source seconds, when the idea has none of its own. */
	transcriptWords?: Array<{ text: string; start: number; end: number }>;
	subtitleSettings?: SubtitleSettings;
	/** The size to build at: "source" (the default) or a ratio key like "9:16". */
	ratio?: string;
	onProgress?: (p: { index: number; total: number; title: string; phase: "building" | "saving" | "done" | "error"; error?: string }) => void;
	signal?: AbortSignal;
}

export interface LocalClipBuildResult {
	/** `index` is the clip's place in `clips`. */
	made: Array<{ id: string; name: string; href: string; index: number }>;
	failed: Array<{ title: string; error: string }>;
}

function clipWords(clip: LocalClipIdea, transcript: LocalClipBuildInput["transcriptWords"]) {
	if (clip.editedWords?.length) {
		return clip.editedWords.filter((w) => !w.deleted).map((w) => ({ text: w.text, start: w.start, end: w.end }));
	}
	return (transcript ?? []).filter((w) => w.end > clip.start_sec && w.start < clip.end_sec);
}

function clipRange(clip: LocalClipIdea): { start: number; end: number } {
	let start = clip.start_sec;
	let end = clip.end_sec;
	const active = (clip.editedWords ?? []).filter((w) => !w.deleted);
	if (active.length) {
		start = Math.min(start, active[0].start);
		end = Math.max(end, active[active.length - 1].end);
	}
	return { start, end };
}

/** Build every clip into its own template on this device. Resolves when all are done. */
export async function buildLocalClips(input: LocalClipBuildInput): Promise<LocalClipBuildResult> {
	const result: LocalClipBuildResult = { made: [], failed: [] };
	if (!input.clips.length) return result;
	const { withGenerationLock } = await import("@/lib/editor/generation-queue");
	const { buildClipIntoEditor } = await import("@/lib/editor/build-clip-into-editor");
	const { openReelToShotstack } = await import("@/lib/template/converter");
	const { useProjectStore } = await import("../stores/project-store");
	const { assignLocalMediaUrls, localMediaEntries, newLocalTemplateId, writeLocalTemplate } = await import(
		"./local-projects"
	);
	const { linkLocalSourceMedia } = await import("./local-sources");

	await withGenerationLock(async () => {
		const total = input.clips.length;
		for (const [index, clip] of input.clips.entries()) {
			if (input.signal?.aborted) break;
			const title = clip.title?.trim() || `Clip ${index + 1}`;
			input.onProgress?.({ index, total, title, phase: "building" });
			try {
				const { start, end } = clipRange(clip);
				await buildClipIntoEditor({
					sourceVideoUrl: input.sourceUrl,
					videoName: input.sourceName,
					srcW: 0,
					srcH: 0,
					startSec: start,
					endSec: end,
					ratio: input.ratio || "source",
					// No face tracking here: another size fits the whole frame in, with bars.
					useZoomedOut: !!input.ratio && input.ratio !== "source",
					subtitleSettings: input.subtitleSettings,
					subtitleWords: clipWords(clip, input.transcriptWords),
				});
				input.onProgress?.({ index, total, title, phase: "saving" });
				const id = newLocalTemplateId();
				const project = useProjectStore.getState().project;
				const local = await assignLocalMediaUrls(id, project.mediaLibrary.items);
				if (input.localSourceId) {
					for (const item of local.items) await linkLocalSourceMedia(input.localSourceId, item.id);
				}
				const edit = openReelToShotstack({
					...project,
					name: title,
					mediaLibrary: { ...project.mediaLibrary, items: local.items },
				} as never) as unknown as Record<string, unknown>;
				// With the source's name, which the edit holds only as a `local://` src.
				await writeLocalTemplate({ id, name: title, edit, media: localMediaEntries(local.items), background: true });
				result.made.push({ id, name: title, href: `${GUEST_EDITOR_PATH}/${id}`, index });
				input.onProgress?.({ index, total, title, phase: "done" });
			} catch (err) {
				const error = err instanceof Error ? err.message : String(err);
				result.failed.push({ title, error });
				input.onProgress?.({ index, total, title, phase: "error", error });
			}
		}
	});
	return result;
}
