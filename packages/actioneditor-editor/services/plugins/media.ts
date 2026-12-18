/**
 * The checks behind `media.list`, `media.open` and `media.add`.
 *
 * How a file reaches a plugin: as a Blob over its message line. A Blob that
 * crosses the line is a reference to the file the editor already keeps (in
 * IndexedDB or on disk), not a copy of its bytes, so a two-gigabyte video
 * costs the editor nothing to hand over; the frame makes its own address for
 * it (`URL.createObjectURL`) and plays it with seeking. The other way that
 * was weighed, a short-lived keyed address on the app's file server, needs
 * the bytes to be on disk under that server, an entry in the frame's policy
 * and an exception to the request lock, for no gain.
 *
 * `media.open` also gives a handle: a short name for that Blob that the
 * plugin can pass back (to `media.add` now, to `fetch` as a body in stage 4)
 * without the Blob crossing the line again.
 *
 * Pure: no DOM, no stores. Tested in test/plugin-media.test.ts.
 */
import { PluginCallFailure } from "./line";

/** The largest file a plugin may add. The editor's own import checks the disk has room. */
export const PLUGIN_MEDIA_ADD_MAX_BYTES = 4 * 1024 * 1024 * 1024;
export const PLUGIN_MEDIA_NAME_MAX = 200;
export const PLUGIN_MEDIA_ID_MAX = 200;
/** Handles one plugin's frame holds at once; the oldest is dropped past this. */
export const PLUGIN_MEDIA_HANDLES_MAX = 32;

/** The kinds of file a plugin may add, by the ending of the name: what the editor's import decodes. No SVG or HTML: those are markup, not media. */
export const PLUGIN_MEDIA_TYPES: Readonly<Record<string, string>> = Object.freeze({
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
	mp4: "video/mp4",
	m4v: "video/mp4",
	mov: "video/quicktime",
	webm: "video/webm",
	mp3: "audio/mpeg",
	wav: "audio/wav",
	m4a: "audio/mp4",
	aac: "audio/aac",
	ogg: "audio/ogg",
	flac: "audio/flac",
});

function record(params: unknown): Record<string, unknown> {
	return params && typeof params === "object" && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
}

function bad(message: string): never {
	throw new PluginCallFailure("failed", message);
}

/** What is enough of a Blob to check before it is handed to the editor's import. */
export interface BlobLike {
	size: number;
	type: string;
}

function isBlobLike(value: unknown): value is BlobLike {
	if (typeof Blob !== "undefined" && value instanceof Blob) return true;
	// A stand-in in tests; a real message can only carry a real Blob.
	return Boolean(value) && typeof value === "object" && typeof (value as BlobLike).size === "number" && typeof (value as { slice?: unknown }).slice === "function";
}

/** `media.open`: the id `media.list` gave. */
export function mediaOpenParams(params: unknown): { id: string } {
	const { id } = record(params);
	if (typeof id !== "string" || !id || id.length > PLUGIN_MEDIA_ID_MAX) bad("media.open needs the id of a file from media.list.");
	return { id: id as string };
}

/** The file's name as the project will show it, or a refusal. Returns the name and the type its ending stands for. */
export function mediaFileName(value: unknown): { name: string; type: string } {
	if (typeof value !== "string" || !value.trim()) bad("media.add needs a name for the file, such as cover.png.");
	const name = (value as string).trim();
	if (name.length > PLUGIN_MEDIA_NAME_MAX) bad(`A file's name is ${PLUGIN_MEDIA_NAME_MAX} characters at most.`);
	// A name, not a path: nothing that a folder or a drive is written with, and nothing unprintable.
	const unprintable = [...name].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
	if (/[/\\:]/.test(name) || unprintable || name.startsWith(".")) bad("A file's name cannot hold slashes, colons or control characters, or start with a dot.");
	const dot = name.lastIndexOf(".");
	const ending = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
	if (!Object.hasOwn(PLUGIN_MEDIA_TYPES, ending)) {
		bad(`The name must end in a kind of file the editor imports: ${Object.keys(PLUGIN_MEDIA_TYPES).join(", ")}.`);
	}
	return { name, type: PLUGIN_MEDIA_TYPES[ending] };
}

export type MediaAddSource<B extends BlobLike = BlobLike> = { kind: "blob"; blob: B } | { kind: "handle"; handle: string } | { kind: "url"; url: string };

/** As `PLUGIN_URL_MAX` in lib/desktop/plugin-manifest.ts. */
export const PLUGIN_MEDIA_URL_MAX = 2048;

/**
 * `media.add`: a name, and the file as exactly one of a Blob the plugin made,
 * a handle it was given, or an address. An address is fetched by the app
 * itself (the page and the plugin's frame never touch the network), and only
 * when it is one the plugin's `network:` permissions cover; that is decided
 * where the request is made, in the main process.
 */
export function mediaAddParams<B extends BlobLike = BlobLike>(params: unknown, maxBytes = PLUGIN_MEDIA_ADD_MAX_BYTES): { name: string; type: string; source: MediaAddSource<B> } {
	const { name, blob, handle, url } = record(params);
	const given = [blob, handle, url].filter((value) => value !== undefined && value !== null).length;
	if (given !== 1) bad("media.add takes one of blob, handle or url.");
	const file = mediaFileName(name);
	if (url !== undefined && url !== null) {
		if (typeof url !== "string" || !url || url.length > PLUGIN_MEDIA_URL_MAX || !/^https?:\/\//i.test(url)) bad("media.add's url must be an http or https address.");
		return { ...file, source: { kind: "url", url: url as string } };
	}
	if (handle !== undefined && handle !== null) {
		if (typeof handle !== "string" || !handle || handle.length > 80) bad("That is not a handle this plugin was given.");
		return { ...file, source: { kind: "handle", handle: handle as string } };
	}
	if (!isBlobLike(blob)) bad("media.add's blob must be a Blob.");
	const size = (blob as BlobLike).size;
	if (!(size > 0)) bad("The file is empty.");
	if (size > maxBytes) bad(`The file is larger than ${Math.round(maxBytes / (1024 * 1024 * 1024))} GB.`);
	return { ...file, source: { kind: "blob", blob: blob as B } };
}

// ---------------------------------------------------------------- the list

/** As much of a project's media item as the list needs (`MediaItem` in @actioneditor/core). */
export interface MediaItemLike {
	id: string;
	name: string;
	type: string;
	isPlaceholder?: boolean;
	isPending?: boolean;
	metadata?: { duration?: number; width?: number; height?: number; fileSize?: number } | null;
}

export interface PluginMediaEntry {
	id: string;
	name: string;
	/** "video", "audio", "image" or "model". */
	kind: string;
	/** Bytes; 0 when the project does not say. */
	size: number;
	/** Seconds; 0 for a picture. */
	duration: number;
	width: number;
	height: number;
}

function count(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** `media.list`: the files in the open project that are really there (not a slot waiting for a file or for a generation). */
export function mediaListEntries(items: readonly MediaItemLike[]): PluginMediaEntry[] {
	return items
		.filter((item) => !item.isPlaceholder && !item.isPending)
		.map((item) => ({
			id: item.id,
			name: item.name,
			kind: item.type,
			size: count(item.metadata?.fileSize),
			duration: count(item.metadata?.duration),
			width: count(item.metadata?.width),
			height: count(item.metadata?.height),
		}));
}

// ---------------------------------------------------------------- handles

/**
 * The Blobs one plugin's frame was handed, by handle. Kept per frame and
 * dropped with it, so a handle means nothing to another plugin or after a
 * reload.
 */
export class PluginMediaHandles<B = Blob> {
	private readonly held = new Map<string, B>();
	private made = 0;

	constructor(
		private readonly random: () => string = () => Math.random().toString(36).slice(2, 12),
		private readonly max = PLUGIN_MEDIA_HANDLES_MAX,
	) {}

	/** A new handle for this Blob. */
	give(blob: B): string {
		const handle = `h${++this.made}_${this.random()}`;
		this.held.set(handle, blob);
		while (this.held.size > this.max) {
			const oldest = this.held.keys().next().value;
			if (oldest === undefined) break;
			this.held.delete(oldest);
		}
		return handle;
	}

	take(handle: string): B {
		const blob = this.held.get(handle);
		if (blob === undefined) throw new PluginCallFailure("failed", "That is not a handle this plugin was given, or it is no longer kept. Open the file again.");
		return blob;
	}

	get size(): number {
		return this.held.size;
	}

	clear(): void {
		this.held.clear();
	}
}
