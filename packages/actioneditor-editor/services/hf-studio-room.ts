/**
 * A set's room run from the tab on the person's own Hugging Face: "Where work runs" → Set rooms in 3D puts My Hugging Face first and it is connected.
 *
 * 1. Our server checks a folder of the person's own could keep the model and holds the room as
 *    generating (`op: "tab"`, answering the spec Blender reads).
 * 2. On the studio Space, with their sign-in: each wall is straightened or filled, and the floor and
 *    ceiling painted, by Qwen Image Edit 2511 on their ZeroGPU minutes, by the rules a machine has for the
 *    same studio (lib/sets/room-walls.ts). The ceiling is the strip of an uploaded wall that shows it, cut
 *    here, where that strip is a plain ceiling. Then Blender builds the room on the Space's CPU (no GPU time).
 * 3. The tab saves the model (a .glb, which HighLevel refuses, so it goes to their own folder: the
 *    outputs folder first, then the uploads folder, services/model-save.ts) and
 *    the edited walls (My Files), and our server files them on the room (`op: "attach"`). A run that
 *    fails or is stopped lets the room go (`op: "release"`).
 *
 * A set kept in this browser (services/local-library.ts) is answered here instead of by our server:
 * its `local://` photos are sent to the Space first, and the model and walls are kept in this
 * browser.
 *
 * Every bake draws from the photos the person gave (room-walls.ts roomSources), never from the walls the
 * last one made. A surface whose edit fails is left as it was, as on the box; minutes running out or Stop
 * ends the whole run with nothing filed.
 */

import {
	isPlainSurface,
	pictureCells,
	roomEditName,
	roomEditPhoto,
	roomEditPrompt,
	roomEdits,
	roomPictures,
	roomSources,
	ROOM_CEILING_BAND,
	ROOM_CEILING_BAND_SIZE,
	ROOM_CEILING_PLAIN,
	type RoomPhoto,
} from "@/lib/sets/room-walls";
import type { SetFace } from "@/lib/sets/types";
import { uploadToAppStorage } from "@/lib/storage/app-upload";
import { HfMinutesOutError, openStudioSession, uploadToSpace } from "./hf-studio-runner";
import { saveModelFromTab } from "./model-save";
import { isLocalSetId, libraryFetch, loadLibraryMedia, saveLibraryMedia } from "./local-library";

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface StudioRoomResult {
	glbUrl: string;
	/** The set as its owner sees it after the room was filed (the route's answer). */
	set: unknown;
	/** Surfaces whose edit failed and were left as they were. */
	skipped: SetFace[];
	/** Surfaces made and built into the room whose photo could not be saved to My Files (the room keeps its old one). */
	unsaved: SetFace[];
}

async function roomRoute<T>(fetchImpl: FetchLike, setId: string, body: Record<string, unknown>): Promise<T> {
	const res = await fetchImpl(`/api/sets/${encodeURIComponent(setId)}/generate-room`, {
		method: "POST",
		credentials: "same-origin",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const out = (await res.json().catch(() => ({}))) as T & { error?: string };
	if (!res.ok) throw new Error(out.error || `The room could not be saved (${res.status}).`);
	return out;
}

/** The ceiling strip of a wall photo, as a picture: null when the photo cannot be read here, or shows no plain ceiling there. */
async function ceilingStrip(fetchImpl: FetchLike, url: string, signal?: AbortSignal, held?: Blob): Promise<File | null> {
	if (typeof createImageBitmap !== "function" || typeof document === "undefined") return null;
	try {
		let source = held;
		if (!source) {
			const res = await fetchImpl(url, { signal });
			if (!res.ok) return null;
			source = await res.blob();
		}
		const bitmap = await createImageBitmap(source);
		const canvas = document.createElement("canvas");
		canvas.width = ROOM_CEILING_BAND_SIZE.width;
		canvas.height = ROOM_CEILING_BAND_SIZE.height;
		const band = ROOM_CEILING_BAND;
		const draw = canvas.getContext("2d");
		draw?.drawImage(bitmap, bitmap.width * band.x, bitmap.height * band.y, bitmap.width * band.w, bitmap.height * band.h, 0, 0, canvas.width, canvas.height);
		bitmap.close();
		const pixels = draw?.getImageData(0, 0, canvas.width, canvas.height).data;
		if (!pixels || !isPlainSurface(pictureCells(pixels, canvas.width, canvas.height, ROOM_CEILING_PLAIN.columns, ROOM_CEILING_PLAIN.rows))) return null;
		const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
		return blob?.size ? new File([blob], "ceiling.jpg", { type: "image/jpeg" }) : null;
	} catch {
		return null;
	}
}

async function download(fetchImpl: FetchLike, url: string, signal?: AbortSignal): Promise<Blob> {
	const res = await fetchImpl(url, { signal });
	if (!res.ok) throw new Error(`Couldn't download the result from Hugging Face (${res.status}).`);
	return res.blob();
}

function slug(text: unknown): string {
	return (
		String(text ?? "")
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "")
			.slice(0, 40) || "room"
	);
}

export async function runRoomOnHuggingFace(opts: {
	setId: string;
	roomId: string;
	signal?: AbortSignal;
	/** A line for the person: which wall is being made, Blender, saving. */
	onStatus?: (text: string) => void;
	fetchImpl?: FetchLike;
}): Promise<StudioRoomResult> {
	const fetchImpl = opts.fetchImpl ?? ((url, init) => fetch(url, init));
	// The room steps: our server, or this browser for a set kept here.
	const routeFetch: FetchLike = opts.fetchImpl ?? libraryFetch;
	const local = isLocalSetId(opts.setId);
	const say = (text: string) => opts.onStatus?.(text);
	const { room } = await roomRoute<{ room: Record<string, unknown> }>(routeFetch, opts.setId, { roomId: opts.roomId, op: "tab" });
	try {
		const session = await openStudioSession({ signal: opts.signal, fetchImpl, onWaking: () => say("Waking your Hugging Face studio…") });
		// A photo kept in this browser keeps its local:// address here, with its bytes. The Space reads
		// only addresses and deletes a file sent to its upload when the job that used it ends, so each
		// job gets a fresh upload (toSpace). The bytes also cut the ceiling strip: the Space answers 403
		// to a download of a file sent to it.
		const heldBytes = new Map<string, Blob>();
		if (Array.isArray(room.photos)) {
			const kept: unknown[] = [];
			for (const p of room.photos as Array<Record<string, unknown>>) {
				const here = async (url: unknown) => {
					if (typeof url !== "string" || !url.startsWith("local://")) return true;
					const blob = await loadLibraryMedia(url);
					if (blob) heldBytes.set(url, blob);
					return Boolean(blob);
				};
				if (!(await here(p?.url))) continue;
				const { original, ...rest } = p;
				kept.push(original && (await here(original)) ? p : rest);
			}
			room.photos = kept;
		}
		const toSpace = async (url: string): Promise<string> => {
			const blob = heldBytes.get(url);
			if (!blob) return url;
			const type = blob.type || "image/jpeg";
			const [at] = await uploadToSpace(fetchImpl, [new File([blob], "photo", { type })], [type]);
			return at;
		};
		// The person's own photos: every surface is drawn from one of these.
		const uploaded = roomSources(room.photos);
		const ownCeiling = uploaded.some((p) => p.face === "ceiling");
		// Each surface made, with its bytes when this tab has them (the ceiling strip, cut here: the
		// Space answers 403 to a download of a file sent to its upload).
		const made: Array<RoomPhoto & { bytes?: Blob }> = [];
		const skipped: SetFace[] = [];
		const edits = roomEdits(uploaded);
		for (const [i, edit] of edits.entries()) {
			if (opts.signal?.aborted) throw new Error("Stopped.");
			const photo = roomEditPhoto(uploaded, edit.face);
			if (!photo) continue;
			say(`${edit.kind === "rectify" ? "Straightening" : edit.kind === "fill" ? "Filling" : "Painting"} ${edit.face} (${i + 1} of ${edits.length})…`);
			try {
				let url: string | undefined;
				let bytes: Blob | undefined;
				const strip = edit.face === "ceiling" && !ownCeiling ? await ceilingStrip(fetchImpl, photo, opts.signal, heldBytes.get(photo)) : null;
				if (strip) {
					[url] = await uploadToSpace(fetchImpl, [strip], ["image/jpeg"]);
					bytes = strip;
				} else {
					const { files } = await session.run({
						kind: "edit",
						params: { prompt: roomEditPrompt(edit), images: [await toSpace(photo)], model: "qwen", size: "same", budget: 3 },
					});
					url = files[0];
				}
				if (!url) throw new Error("no picture");
				made.push({ url, face: edit.face, name: roomEditName(edit), ...(bytes ? { bytes } : {}) });
			} catch (e) {
				if (e instanceof HfMinutesOutError || opts.signal?.aborted) throw e;
				console.warn(`[room] ${edit.kind} ${edit.face} skipped`, e instanceof Error ? e.message : e);
				skipped.push(edit.face);
			}
		}

		say("Building the room in Blender…");
		const pictures = roomPictures(room.photos, made.map(({ url, face, name }) => ({ url, face, name })));
		const sentPhotos = await Promise.all(pictures.map(async ({ url, face, name }) => ({ url: await toSpace(url), face, name })));
		const built = await session.run({ kind: "room", params: { room: { ...room, photos: sentPhotos } } });
		const glbAt = built.files.find((f) => /\.glb$/i.test(f)) ?? built.files[0];
		if (!glbAt) throw new Error(built.status ? `Hugging Face: ${built.status}` : "Blender made no room.");

		say("Saving the room to your storage…");
		const glb = await download(fetchImpl, glbAt, opts.signal);
		const savedUrl = local
			? await saveLibraryMedia(new Blob([glb], { type: "model/gltf-binary" }))
			: await saveModelFromTab(glb, `room-${slug(room.name)}-${Date.now()}.glb`, { fetchImpl, signal: opts.signal });

		// The edited walls go to My Files; one that does not save keeps the room's old photo.
		const walls: RoomPhoto[] = [];
		const unsaved: SetFace[] = [];
		for (const { bytes, ...wall } of made) {
			try {
				const blob = bytes ?? (await download(fetchImpl, wall.url, opts.signal));
				const ext = blob.type === "image/jpeg" ? "jpg" : blob.type === "image/webp" ? "webp" : "png";
				const keptUrl = local
					? await saveLibraryMedia(blob)
					: (await uploadToAppStorage({ blob, filename: `${slug(room.name)}-${slug(wall.name)}.${ext}`, kind: "generated" })).url;
				if (keptUrl) walls.push({ ...wall, url: keptUrl });
				else unsaved.push(wall.face);
			} catch (e) {
				console.warn(`[room] ${wall.face} photo not saved`, e instanceof Error ? e.message : e);
				unsaved.push(wall.face);
			}
		}

		const filed = await roomRoute<{ glbUrl: string; set: unknown }>(routeFetch, opts.setId, {
			roomId: opts.roomId,
			op: "attach",
			glbUrl: savedUrl,
			photos: walls,
			startedWith: room.photos,
		});
		return { glbUrl: filed.glbUrl, set: filed.set, skipped, unsaved };
	} catch (e) {
		await roomRoute(routeFetch, opts.setId, { roomId: opts.roomId, op: "release" }).catch(() => null);
		throw e;
	}
}

