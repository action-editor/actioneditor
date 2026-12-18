/**
 * What can be dropped on the timeline besides library media, Sources rows and
 * graphics: a caption file (.srt, .vtt), a 3D model (from the library or the
 * computer) and a panel's own add button (the presenter's). Each has a way
 * in without a drag too (WCAG 2.5.7): the captions track's + menu imports a
 * caption file, a library model's Add to timeline, and the presenter panel's
 * Add button.
 */
import { libraryTextText } from "@/lib/i18n/page-text";
import { toast } from "../../stores/notification-store";
import { useProjectStore } from "../../stores/project-store";
import { announceEdit } from "./announce";
import { cuesToSrt, isCaptionFileName, parseCaptionFile } from "./caption-file";

/** The drag type a panel's add button carries; its value names the panel. */
export const PANEL_DROP_TYPE = "application/x-action-editor-panel";

export type PanelDropKind = "presenter";

const panelDrops = new Map<PanelDropKind, (startTime: number) => void>();

/** A mounted panel takes its drop; returns the unregister. */
export function registerPanelDrop(kind: PanelDropKind, run: (startTime: number) => void): () => void {
	panelDrops.set(kind, run);
	return () => {
		if (panelDrops.get(kind) === run) panelDrops.delete(kind);
	};
}

/** Start dragging a panel's add button. */
export function startPanelDrag(e: React.DragEvent, kind: PanelDropKind): void {
	e.dataTransfer.setData(PANEL_DROP_TYPE, kind);
	e.dataTransfer.effectAllowed = "copy";
}

/** Run the panel drop this drag carries, if it carries one. True when it did. */
export function dropPanel(dataTransfer: DataTransfer, startTime: number): boolean {
	const kind = dataTransfer.getData(PANEL_DROP_TYPE) as PanelDropKind | "";
	if (!kind) return false;
	panelDrops.get(kind)?.(startTime);
	return true;
}

export function isCaptionFile(file: File): boolean {
	return isCaptionFileName(file.name);
}

/** Add a caption file's captions, later by `startTime`, to the ones already there. */
export async function addCaptionFile(file: File, startTime: number): Promise<boolean> {
	const cues = parseCaptionFile(await file.text());
	if (cues.length === 0) {
		toast.error(libraryTextText("timelineDrops.noCaptions", { name: file.name }));
		return false;
	}
	const result = await useProjectStore.getState().importSRT(cuesToSrt(cues, startTime));
	if (!result.success) {
		toast.error(libraryTextText("timelineDrops.noCaptions", { name: file.name }), result.errors.join("; "));
		return false;
	}
	const done = libraryTextText("timelineDrops.captionsAdded", { count: cues.length, name: file.name });
	toast.success(done);
	announceEdit(done);
	return true;
}

/**
 * A library item that is a 3D model becomes an object in the 3D scene at
 * `startTime`. False when the item is not a model, for the caller's own add.
 */
export async function addModelAt(mediaId: string, startTime: number): Promise<boolean> {
	const item = useProjectStore.getState().getMediaItem(mediaId);
	if (item?.type !== "model") return false;
	const clip = await useProjectStore.getState().addObject3DClipFromMedia(mediaId, item.name, startTime);
	if (!clip) toast.error(libraryTextText("timelineDrops.modelFailed", { name: item.name }));
	else announceEdit(libraryTextText("timelineDrops.modelAdded", { name: clip.name ?? item.name }));
	return true;
}
