/**
 * background-track-ops.ts — creating, re-skinning and removing the one
 * `background` track a project may have.
 *
 * Shared by the Timeline's Add Track menu and the Inspector so both take the
 * same path: rasterise the preset at the project's canvas size, import it as
 * media, hold it on a track pinned behind every other layer, and upload it so
 * the saved template references a real URL rather than a session-only blob.
 */

import type { Project, Track } from "@actioneditor/core";
import { getEditorHost } from "@/packages/editor-host";
import { useProjectStore } from "../stores/project-store";
import { useShotstackMetadataStore } from "../stores/shotstack-metadata-store";
import {
	BACKGROUND_PRESETS,
	type BackgroundPreset,
	generateBackgroundBlob,
} from "./background-generator";
import { trackMediaUpload } from "./local-media-persist";

export function findBackgroundTrack(project: Project): Track | undefined {
	return project.timeline.tracks.find((track) => track.type === "background");
}

export function findBackgroundPreset(
	presetId: string | null | undefined,
): BackgroundPreset | undefined {
	if (!presetId) return undefined;
	return BACKGROUND_PRESETS.find((preset) => preset.id === presetId);
}

/** Which preset a background clip was generated from, if we know. */
export function getBackgroundPresetId(clipId: string): string | undefined {
	const data = useShotstackMetadataStore
		.getState()
		.getMetadata().backgroundClipData;
	return data?.[clipId]?.presetId;
}

/**
 * The background track, creating it if the project has none.
 *
 * Adding is idempotent: a project gets one backdrop, and a second request
 * selects the existing one rather than stacking another behind it.
 */
async function ensureBackgroundTrack(): Promise<string | null> {
	const store = useProjectStore.getState();
	const existing = findBackgroundTrack(store.project);
	if (existing) return existing.id;

	// Appended, because the renderers draw tracks from the highest index down —
	// the last track is the one everything else covers.
	const result = await store.addTrack(
		"background",
		useProjectStore.getState().project.timeline.tracks.length,
	);
	if (!result.success) return null;
	return findBackgroundTrack(useProjectStore.getState().project)?.id ?? null;
}

/** Add an empty background track (Timeline → Add Track). */
export async function addBackgroundTrack(): Promise<string | null> {
	return ensureBackgroundTrack();
}

function setMediaOriginalUrl(mediaId: string, url: string): void {
	const project = useProjectStore.getState().project;
	const items = project.mediaLibrary.items.map((item) =>
		item.id === mediaId ? { ...item, originalUrl: url } : item,
	);
	useProjectStore.setState({
		project: {
			...project,
			mediaLibrary: { ...project.mediaLibrary, items },
		},
	});
}

function rememberPreset(clipId: string, presetId: string): void {
	const metadataStore = useShotstackMetadataStore.getState();
	const metadata = metadataStore.getMetadata();
	metadataStore.setMetadata({
		...metadata,
		backgroundClipData: {
			...(metadata.backgroundClipData ?? {}),
			[clipId]: { presetId },
		},
	});
}

/** Uploads a backdrop's picture and puts its address on the item; null when that failed. */
async function hostPicture(mediaId: string, blob: Blob, filename: string): Promise<string | null> {
	try {
		const { uploadToAppStorage } = await import("@/lib/storage/app-upload");
		const { url } = await uploadToAppStorage({ blob, filename, contentType: "image/png" });
		if (url) setMediaOriginalUrl(mediaId, url);
		return url || null;
	} catch (err) {
		console.warn("[background] Upload failed:", err);
		return null;
	}
}

/**
 * Put `preset` behind this video, creating the track on first use and replacing
 * whatever was there before.
 *
 * Returns the clip id, or null if the raster or import failed.
 */
export async function applyBackgroundPreset(
	preset: BackgroundPreset,
): Promise<string | null> {
	const { width, height } = useProjectStore.getState().project.settings;

	const blob = await generateBackgroundBlob(preset, width, height);
	const filename = `background-${preset.id}-${width}x${height}.png`;
	const importResult = await useProjectStore
		.getState()
		.importMedia(new File([blob], filename, { type: "image/png" }));
	const mediaId = importResult.actionId;
	if (!importResult.success || !mediaId) return null;

	const trackId = await ensureBackgroundTrack();
	if (!trackId) return null;

	// Swap the picture rather than layer a second one: a background is a single
	// surface, and stacking is what made the old Assets flow unusable.
	const previous = findBackgroundTrack(useProjectStore.getState().project);
	for (const clip of previous?.clips ?? []) {
		await useProjectStore.getState().removeClip(clip.id);
	}

	const addResult = await useProjectStore
		.getState()
		.addClip(trackId, mediaId, 0);
	if (!addResult.success) return null;

	const clipId =
		findBackgroundTrack(useProjectStore.getState().project)?.clips[0]?.id ??
		null;
	if (clipId) rememberPreset(clipId, preset.id);

	useProjectStore.getState().syncBackgroundTrack();

	// Hosted separately from the IndexedDB blob: without an `originalUrl` the
	// saved template carries an empty `asset.src` and the background is gone the
	// next time the project is opened anywhere else. A guest's template is
	// saved on this device, where the blob becomes a `local://` src on save.
	if (!getEditorHost().storage.account) return clipId;
	const hosted = hostPicture(mediaId, blob, filename);
	// One that failed is said, and tried again by the save that needs it.
	trackMediaUpload(mediaId, blob, filename, hosted, true);
	await hosted;

	return clipId;
}

/** Drop this video's background track. Other videos are unaffected. */
export async function removeBackgroundTrack(): Promise<void> {
	const track = findBackgroundTrack(useProjectStore.getState().project);
	if (!track) return;
	await useProjectStore.getState().removeTrack(track.id);
}
