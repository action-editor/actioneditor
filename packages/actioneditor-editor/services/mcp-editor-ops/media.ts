/**
 * editor_add_media (one item or a batch) and placing library media.
 * Re-exported by ../mcp-editor-ops.ts.
 */
import type { Transform } from "@actioneditor/core";
import { ADD_MEDIA_MAX_ITEMS, planAddMediaBatch } from "../add-media-batch";
import { mediaItemHasSound } from "../../editor/library-file-kind";
import { mediaCanvasBox } from "@actioneditor/core";
import { getEditorHost } from "@/packages/editor-host";
import { clamp01, num, requireNum, str } from "../mcp-arg-coercion";
import {
	type ProjectStore,
	type Report,
	type TrackType,
	addClipAndGet,
	addTrackAndGet,
	bumpTimelineDuration,
	countClipsOnTracksOfType,
	extFromMime,
	getStoreForMutation,
	importAndGetMediaId,
	markMcpOwnsStore,
	noop,
	resolveVideoTrackId,
	rowForNamedTrack,
	setClipTiming,
	setMediaOriginalUrl,
} from "./shared";

// ── media (image / video / audio) ────────────────────────────────────────────

export async function editorAddMedia(
	args: Record<string, unknown>,
	report: Report = noop,
) {
	if (Array.isArray(args.items)) return editorAddMediaBatch(args, report);
	const store = await getStoreForMutation();
	// One undo takes the whole add back, as for a batch: the import, its track,
	// the clip, its length, place and fades. It took four.
	const history = store.getState().actionHistory;
	history.beginGroup(`Add ${str(args.kind) || "media"}`);
	let added: Awaited<ReturnType<typeof addOneMedia>>;
	try {
		added = await addOneMedia(store, args, report);
	} finally {
		history.endGroup();
	}
	if (added.kind === "video") {
		const { hydrateProjectMediaBlobs } = await import(
			"@/lib/media/hydrate-project-blobs"
		);
		await hydrateProjectMediaBlobs({ requireVideoBlobs: true });
	}
	markMcpOwnsStore();
	report({ phase: "done", message: `${added.kind} added`, progress: 100 });
	return added;
}

/**
 * Many clips in one call (`items[]`). A 54-slide video was 54 of these calls
 * plus 27 keyframe calls for the fades, and every image add made its own track.
 * Here the batch is laid out first (add-media-batch.ts), each kind shares one
 * track unless two items overlap, the whole batch is one undo step, and an item
 * that cannot be added is reported in `failed` while the rest go on.
 */
async function editorAddMediaBatch(
	args: Record<string, unknown>,
	report: Report,
) {
	const store = await getStoreForMutation();
	const plan = planAddMediaBatch(args);
	const total = plan.items.length;
	if (total === 0 && plan.failed.length === 0)
		throw new Error(
			`items is empty. Pass up to ${ADD_MEDIA_MAX_ITEMS} entries of { src, start?, duration?, fadeIn?, fadeOut? }.`,
		);
	const added: Array<{
		index: number;
		clipId: string;
		trackId: string;
		mediaId: string;
		kind: string;
		start: number;
		duration: number;
		box?: ReturnType<typeof mediaCanvasBox>;
		trackNote?: string;
	}> = [];
	const failed = [...plan.failed];
	// The track each auto lane of each kind landed on, so later items reuse it.
	const laneTracks = new Map<string, string>();
	const history = store.getState().actionHistory;
	history.beginGroup(`Add ${total} clips`);
	try {
		for (let n = 0; n < total; n++) {
			const item = plan.items[n];
			report({
				phase: "add",
				message: `Adding ${n + 1} of ${total}…`,
				progress: Math.round(5 + (90 * n) / total),
			});
			try {
				const itemArgs = { ...item.args };
				const named = str(itemArgs.trackId);
				const laneKey = `${item.kind}:${item.lane}`;
				if (!named) {
					const known = laneTracks.get(laneKey);
					if (known) itemArgs.trackId = known;
					// A second video lane is a new track: the single add would put
					// it back on the track that already holds footage.
					else if (item.kind === "video" && item.lane > 0)
						itemArgs.trackId = await addTrackAndGet(store, "video", 0);
				}
				const one = await addOneMedia(store, itemArgs, noop);
				if (!named) laneTracks.set(laneKey, one.trackId);
				added.push({
					index: item.index,
					clipId: one.clipId,
					trackId: one.trackId,
					mediaId: one.mediaId,
					kind: one.kind,
					start: one.start,
					duration: one.duration,
					...(one.box ? { box: one.box } : {}),
					...(one.trackNote ? { trackNote: one.trackNote } : {}),
				});
			} catch (err) {
				failed.push({
					index: item.index,
					src: item.src,
					error: err instanceof Error ? err.message : String(err),
				});
			}
		}
	} finally {
		history.endGroup();
	}
	failed.sort((a, b) => a.index - b.index);
	if (added.length === 0) {
		throw new Error(
			`None of the ${failed.length} item(s) could be added. Item ${failed[0].index}: ${failed[0].error}`,
		);
	}
	if (added.some((a) => a.kind === "video")) {
		const { hydrateProjectMediaBlobs } = await import(
			"@/lib/media/hydrate-project-blobs"
		);
		await hydrateProjectMediaBlobs({ requireVideoBlobs: true });
	}
	markMcpOwnsStore();
	report({
		phase: "done",
		message: `${added.length} of ${added.length + failed.length} added`,
		progress: 100,
	});
	// The top-level clipId/trackId are the last clip's: the tool's result schema
	// requires them, and a caller chaining one more edit usually wants that one.
	const last = added[added.length - 1];
	return {
		ok: true,
		clipId: last.clipId,
		trackId: last.trackId,
		mediaId: last.mediaId,
		kind: last.kind,
		start: last.start,
		duration: last.duration,
		added,
		failed,
		end: Math.max(...added.map((a) => a.start + a.duration)),
		videoClipCount: countClipsOnTracksOfType(store, "video"),
		imageClipCount: countClipsOnTracksOfType(store, "image"),
	};
}

/** One clip: fetch, import, place, time, position, fade. No blob hydrate. */
/**
 * Where a media clip's picture is on the canvas, in pixels from the top-left
 * (mediaCanvasBox, the renderer's own sizing): x/y go in as 0..1 fractions or
 * pixels from the centre, and scale multiplies the fitted size, so the numbers
 * alone do not say. `transform` evaluates a keyframed pose instead of the base.
 * Undefined for a cropped clip, media whose size is not known, or (without
 * `transform`) a clip whose position or scale is keyframed: the keyframes
 * replace the base values frame by frame, so its box is not where it draws.
 */
export function mediaBoxOf(
	store: ProjectStore,
	clipId: string,
	transform?: Transform,
): ReturnType<typeof mediaCanvasBox> {
	const s = store.getState();
	const track = s.project.timeline.tracks.find((t) =>
		(t.clips ?? []).some((c) => c.id === clipId),
	);
	const clip = track?.clips.find((c) => c.id === clipId);
	if (!track || !clip?.transform) return undefined;
	if (
		!transform &&
		(clip.keyframes ?? []).some((k) => /^(position|scale)\.[xy]$/.test(k.property))
	)
		return undefined;
	const media = s.getMediaItem(clip.mediaId);
	const meta = media?.metadata;
	if (!meta || !(meta.width > 0) || !(meta.height > 0)) return undefined;
	return mediaCanvasBox({
		transform: transform ?? clip.transform,
		source: { width: meta.width, height: meta.height },
		canvas: { width: s.project.settings.width, height: s.project.settings.height },
		trackType: track.type,
		mediaType: media?.type,
	});
}

async function addOneMedia(
	store: ProjectStore,
	args: Record<string, unknown>,
	report: Report,
) {
	const kind = str(args.kind) as "image" | "video" | "audio";
	if (!["image", "video", "audio"].includes(kind))
		throw new Error("kind must be image|video|audio");
	const src = str(args.src);
	if (!src)
		throw new Error(
			"src (URL) is required, or items[] to add several in one call",
		);

	// Reject a player page or a folder link before spending a fetch on it, and
	// pick up the Drive/Dropbox rewrite while here.
	const { classifyMediaLink, contentTypeVerdict, mediaLinkRejection } =
		await import("@/lib/mcp/classify-media-link");
	const link = classifyMediaLink(src);
	if (!link.ingestible) throw new Error(mediaLinkRejection(link));
	const fetchUrl = link.fetchUrl;

	const start = Math.max(0, num(args.start, 0));

	// A source too large to store whole is N overlapping parts, and `src` addresses
	// only the first. Fetching it for a clip cut an hour in would either exhaust the
	// tab's memory or import the opening minutes under the requested clip's name, so
	// resolve the window to the part that holds it and import that.
	let requestedTrim =
		kind === "video" ? Math.max(0, num(args.trimStart, 0)) : 0;
	// No duration: a video or audio clip runs to the end of the file (below, once
	// it is imported and its length known), as an add by mediaId does. This window
	// only picks the part of a split source.
	const askedDuration = num(args.duration, Number.NaN);
	const requestedDuration = Number.isFinite(askedDuration)
		? askedDuration
		: kind === "audio"
			? 10
			: 5;
	let partUsed: { index: number; of: number } | null = null;
	let mediaUrl = fetchUrl;
	if (kind === "video" || kind === "audio") {
		const { resolveSourceManifest } = await import("@/lib/source/manifest");
		const manifest = await resolveSourceManifest({
			provider: str(args.provider) || undefined,
			fileId: str(args.sourceFileId) || undefined,
			parts: args.parts,
			totalDurationSec: args.totalDurationSec,
		});
		if (manifest && manifest.parts.length > 1) {
			const { resolveWindowToPart } = await import(
				"@/lib/bulk-generate/source-parts"
			);
			const resolved = resolveWindowToPart(
				manifest.parts,
				requestedTrim,
				requestedTrim + requestedDuration,
			);
			if (!resolved?.part.url) {
				throw new Error(
					`This source is split into parts and the part covering ${requestedTrim}s–` +
						`${requestedTrim + requestedDuration}s has no playable URL. Re-upload the source to split it again.`,
				);
			}
			mediaUrl = resolved.part.url;
			requestedTrim = resolved.localStartSec;
			partUsed = {
				index: manifest.parts.indexOf(resolved.part) + 1,
				of: manifest.parts.length,
			};
		}
	}

	report({ phase: "fetch", message: `Fetching ${kind}…`, progress: 20 });
	const res = await fetch(mediaUrl, { credentials: "omit" });
	if (!res.ok) throw new Error(`Fetch ${mediaUrl} → ${res.status}`);
	const blob = await res.blob();
	// A size floor cannot catch this: an HTML interstitial is comfortably over
	// 1KB, and it used to import cleanly and then decode to a black frame.
	// The add decodes the file and refuses one with no sound for kind "audio"
	// (below), so sound in a video container may come in as audio.
	const verdict = contentTypeVerdict(blob.type || null, kind, {
		decodesForSound: true,
	});
	if (!verdict.ok) {
		throw new Error(
			mediaLinkRejection({
				...link,
				ingestible: false,
				reason: verdict.reason,
				guidance:
					"Use the direct URL to the file itself, or upload it: source_upload_url if you hold the bytes, account_upload_link for the user to do it.",
			}),
		);
	}
	if (kind === "video" && blob.size < 1_000) {
		throw new Error(
			`Video fetch returned an empty/tiny body (${blob.size} bytes) from ${mediaUrl}`,
		);
	}
	const fallbackMime =
		kind === "video"
			? "video/mp4"
			: kind === "audio"
				? "audio/mpeg"
				: "image/jpeg";
	const mime = blob.type || fallbackMime;
	// A caller that knows what the file is called (a site's Media Library title) says so; the library tile shows it.
	const givenName = str(args.name).replace(/[\\/]/g, " ").trim().slice(0, 120);
	const ext = extFromMime(mime);
	const file = new File(
		[blob],
		givenName ? (givenName.toLowerCase().endsWith(`.${ext}`) ? givenName : `${givenName}.${ext}`) : `media.${ext}`,
		{ type: mime },
	);

	report({ phase: "import", message: "Importing…", progress: 45 });
	const mediaId = await importAndGetMediaId(store, file);
	// A guest's file from This computer: the item is that file, so it is not
	// kept there a second time (services/guest-library-keep.ts).
	const localFileId = str(args.provider) === "Local" ? str(args.sourceFileId) : "";
	if (localFileId && !getEditorHost().storage.account) {
		const { linkLocalSourceMedia } = await import("../local-sources");
		await linkLocalSourceMedia(localFileId, mediaId);
	}
	// What the file turned out to hold, which its name and MIME type do not say:
	// an audio-only .mp4 is listed as a video, and a silent screen capture has
	// nothing to put on an audio track. Refused here, before a clip is made, so
	// the caller is told which kind to ask for.
	const imported = store.getState().getMediaItem(mediaId);
	if (kind === "audio" && !mediaItemHasSound(imported)) {
		await store.getState().deleteMedia(mediaId);
		throw new Error(`${file.name} has no sound to put on an audio track.`);
	}
	if (kind === "video" && imported?.type === "audio") {
		await store.getState().deleteMedia(mediaId);
		throw new Error(
			`${file.name} has sound but no picture: add it with kind:"audio".`,
		);
	}
	// The URL the bytes actually came from — the part's, for a split source — since
	// this is what hydrate re-fetches on a later load.
	setMediaOriginalUrl(store, mediaId, mediaUrl);

	// The same length rule as an add by mediaId: the file's own length from the
	// trim when none was asked for, and never past its end (a clip longer than
	// its file plays black or silent for the rest).
	const whole =
		kind === "image" ? 0 : Math.max(0, num(imported?.metadata?.duration, 0));
	if (whole > 0) requestedTrim = Math.min(requestedTrim, Math.max(0, whole - 0.05));
	let duration = Number.isFinite(askedDuration)
		? Math.max(0.05, askedDuration)
		: whole > 0
			? whole - requestedTrim
			: requestedDuration;
	if (whole > 0) duration = Math.min(duration, Math.max(0.05, whole - requestedTrim));

	const placed = await placeMediaClip(store, args, {
		kind,
		mediaId,
		start,
		duration,
		trimStart: requestedTrim,
	});
	return {
		...placed,
		// Say so when the footage came from one part of a split source: the clip's
		// trim is local to that part, so a caller planning further trims needs to
		// know it is not addressing the whole source.
		...(partUsed
			? { sourcePart: `${partUsed.index} of ${partUsed.of}`, trimStart: requestedTrim }
			: {}),
	};
}

/**
 * A clip of a media item that is in the library, on a row of its kind: the
 * second half of editor_add_media, after the import. It reads the library and
 * the timeline and writes the timeline; it makes no request and reads no file.
 * `args` gives the row (`trackId`), the place (`x`, `y`, `scale`, `opacity`,
 * `fit`) and the fades.
 */
export async function placeMediaClip(
	store: ProjectStore,
	args: Record<string, unknown>,
	media: {
		kind: "image" | "video" | "audio";
		mediaId: string;
		start: number;
		duration: number;
		trimStart: number;
	},
) {
	const { kind, mediaId, start } = media;
	const requestedDuration = media.duration;
	const requestedTrim = media.trimStart;
	const width = store.getState().project.settings.width;
	const height = store.getState().project.settings.height;
	const trackType: TrackType =
		kind === "audio" ? "audio" : kind === "video" ? "video" : "image";
	const named = str(args.trackId)
		? await rowForNamedTrack(store, str(args.trackId), kind, start, requestedDuration)
		: undefined;
	const trackId =
		named?.trackId ??
		(kind === "video"
			? await resolveVideoTrackId(store)
			: await addTrackAndGet(store, trackType, 0));
	const clipId = await addClipAndGet(store, trackId, mediaId, start);

	// Local to the imported file, which for a split source is a part rather than the
	// whole, so the offset is the resolved one and not the caller's global figure.
	const trimStart = requestedTrim;
	// The caller has settled the length (addOneMedia, or the mediaId add).
	const duration = requestedDuration;
	setClipTiming(store, clipId, start, duration, trimStart);

	if (kind !== "audio") {
		const x = clamp01(args.x, 0.5);
		const y = clamp01(args.y, 0.5);
		store.getState().updateClipTransform(clipId, {
			position: { x: (x - 0.5) * width, y: (y - 0.5) * height },
			scale: { x: clamp01(args.scale, 1), y: clamp01(args.scale, 1) },
			opacity: clamp01(args.opacity, 1),
			fitMode: str(args.fit, "cover") as Transform["fitMode"],
		});
	}

	// Fades: the picture of an image or video (opacity keyframes, the same ones
	// the Inspector's Entry/Exit Fade writes) and the sound of audio or video.
	let fades: { fadeIn: number; fadeOut: number } | null = null;
	if (args.fadeIn !== undefined || args.fadeOut !== undefined) {
		const fadeIn =
			args.fadeIn === undefined
				? undefined
				: Math.max(0, requireNum(args.fadeIn, "fadeIn", "editor_add_media"));
		const fadeOut =
			args.fadeOut === undefined
				? undefined
				: Math.max(0, requireNum(args.fadeOut, "fadeOut", "editor_add_media"));
		const set = await store.getState().setClipFades(clipId, { fadeIn, fadeOut });
		if (set.error) throw new Error(set.error);
		// What was applied, which is the asked length held to the clip.
		const limit = kind === "audio" ? duration : duration / 2;
		fades = {
			fadeIn: Math.min(limit, fadeIn ?? 0),
			fadeOut: Math.min(limit, fadeOut ?? 0),
		};
	}

	bumpTimelineDuration(store, start + duration);

	// Hard verify the clip is still on a track — host loadProject / generate
	// restore have wiped MCP adds after a successful return in the past.
	const stillThere = store
		.getState()
		.project.timeline.tracks.some(
			(t) =>
				(kind !== "video" || t.type === "video") &&
				(t.clips ?? []).some((c) => c.id === clipId && c.mediaId === mediaId),
		);
	if (!stillThere) {
		throw new Error(
			`editor_add_media: ${kind} clip ${clipId} disappeared from the timeline after add ` +
				`(editor host or generate run likely replaced the project). Retry after the tab is idle.`,
		);
	}
	const videoClipCount = countClipsOnTracksOfType(store, "video");
	if (kind === "video" && videoClipCount < 1) {
		throw new Error(
			"editor_add_media: video imported but no clips remain on any video track — aborting.",
		);
	}
	// Reported for images too, because that is the count that goes up for them and
	// the one the verify step should be checking after an image add.
	const imageClipCount = countClipsOnTracksOfType(store, "image");
	// The resolved placement, so a caller sees the size `scale` gave without
	// rendering a frame: it multiplies the fitted size, not the canvas width.
	const box = kind === "audio" ? undefined : mediaBoxOf(store, clipId);

	return {
		ok: true,
		clipId,
		trackId,
		mediaId,
		kind,
		start,
		duration,
		videoClipCount,
		imageClipCount,
		onVideoTrack: kind === "video",
		...(named?.trackNote ? { trackNote: named.trackNote } : {}),
		...(box ? { canvas: { width, height }, box } : {}),
		...(fades ? { fades } : {}),
	};
}

/**
 * A file that is already in the open project's library, put on the timeline:
 * what a desktop plugin's `editor.call("editor_add_media", { kind, mediaId })`
 * runs (services/plugins/handlers.ts). It is editor_add_media without its
 * first half: nothing is fetched or imported, and `src`, `items`, `provider`,
 * `sourceFileId` and `parts` are never read (services/plugins/editor-tools.ts
 * refuses them before this is reached). The clip is placed by the same code as
 * the tool's (placeMediaClip), so the row rules, the place and the fades are
 * the tool's.
 *
 * Everything that can refuse the call is checked before the first change, so
 * a refused call leaves the project and the undo history as they were. The
 * add is one undo step; inside a group the caller opened, it joins that one.
 *
 * `duration` left out is the rest of the file from `trimStart` (5 s for a
 * picture), and a video's or a sound's range is held to the file.
 */
export async function editorPlaceLibraryMedia(args: Record<string, unknown>) {
	const store = await getStoreForMutation();
	const project = store.getState().project;
	const mediaId = str(args.mediaId);
	// The files media.list gives: not a slot waiting for a file or a generation.
	const item = project.mediaLibrary.items.find(
		(m) => m.id === mediaId && !m.isPlaceholder && !m.isPending,
	);
	if (!mediaId || !item)
		throw new Error("There is no file with that id in the open project.");
	if (item.type !== "image" && item.type !== "video" && item.type !== "audio") {
		throw new Error(
			`${item.name} is a ${item.type === "model" ? "3D model" : item.type}: editor_add_media places a video, a sound or a picture.`,
		);
	}
	const kind = (str(args.kind) || item.type) as "image" | "video" | "audio";
	if (!["image", "video", "audio"].includes(kind))
		throw new Error("kind must be image|video|audio");
	// The words editor_add_media has for a file that is not what was asked for.
	if (kind === "audio" && !mediaItemHasSound(item))
		throw new Error(`${item.name} has no sound to put on an audio track.`);
	if (kind === "video" && item.type === "audio") {
		throw new Error(
			`${item.name} has sound but no picture: add it with kind:"audio".`,
		);
	}
	// A video's sound may go on an audio row; nothing else changes kind.
	if (kind !== item.type && !(kind === "audio" && item.type === "video")) {
		throw new Error(
			`${item.name} is ${item.type === "image" ? "an image" : `a ${item.type}`}: add it with kind:"${item.type}".`,
		);
	}
	const trackId = str(args.trackId);
	if (trackId && !project.timeline.tracks.some((t) => t.id === trackId))
		throw new Error("There is no track with that id in the open project.");
	const fade = (key: "fadeIn" | "fadeOut") => {
		if (args[key] !== undefined) requireNum(args[key], key, "editor_add_media");
	};
	fade("fadeIn");
	fade("fadeOut");

	const start = Math.max(0, num(args.start, 0));
	const whole = kind === "image" ? 0 : Math.max(0, num(item.metadata?.duration, 0));
	let trimStart = kind === "image" ? 0 : Math.max(0, num(args.trimStart, 0));
	if (whole > 0) trimStart = Math.min(trimStart, Math.max(0, whole - 0.05));
	const fallback = whole > 0 ? whole - trimStart : kind === "audio" ? 10 : 5;
	let duration = Math.max(0.05, num(args.duration, fallback));
	if (whole > 0) duration = Math.min(duration, Math.max(0.05, whole - trimStart));

	const history = store.getState().actionHistory;
	history.beginGroup(`Add ${item.name}`);
	let placed: Awaited<ReturnType<typeof placeMediaClip>>;
	try {
		placed = await placeMediaClip(store, args, {
			kind,
			mediaId: item.id,
			start,
			duration,
			trimStart,
		});
	} finally {
		history.endGroup();
	}
	markMcpOwnsStore();
	return { ...placed, name: item.name, trimStart };
}
