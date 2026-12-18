"use client";

/**
 * Export an avatar as a zip (lib/avatar/bundle.ts) and import one: a guest's
 * into this browser (services/local-avatars.ts), so it works in the Claude
 * artifact; a signed-in account's into the account, its files uploaded.
 *
 * Every picture and video goes in the zip as a file: a `local://` one from
 * this browser, a web one by fetching it. One that cannot be read is left
 * out and named in the notes.
 */

import {
	AVATAR_BUNDLE_FORMAT,
	AVATAR_BUNDLE_MANIFEST,
	AVATAR_BUNDLE_VERSION,
	type AvatarBundleManifest,
	type AvatarBundleMedia,
	AvatarBundleError,
	avatarBundleZipName,
	avatarMediaFileName,
	type AvatarLookTags,
	lookTagsOf,
	readAvatarManifest,
} from "@/lib/avatar/bundle";
import type { AvatarMediaRef } from "@/lib/avatar/types";
import { localMediaIdOf } from "@/lib/editor/session";
import { getEditorHost } from "@/packages/editor-host";
import type { AvatarPublic } from "../stores/avatars-store";

/** A zip is built in memory: files go in while the whole stays under this. */
const AVATAR_ZIP_MAX_BYTES = 2 * 1024 * 1024 * 1024;

async function readMedia(url: string): Promise<Blob | null> {
	const id = localMediaIdOf(url);
	if (id) return import("./media-storage").then((m) => m.loadMediaBlob(id)).catch(() => null);
	const res = await fetch(url).catch(() => null);
	return res?.ok ? res.blob().catch(() => null) : null;
}

/** The avatar as a zip, downloaded. Notes name anything left out. */
export async function exportAvatarZip(avatar: AvatarPublic): Promise<{ fileName: string; notes: string[] }> {
	const { default: JSZip } = await import("jszip");
	const zip = new JSZip();
	const notes: string[] = [];
	let bytes = 0;
	const pack = async (
		folder: "images" | "clips",
		items: Array<{ url: string; name?: string | null; contentType?: string; look?: unknown }>,
	) => {
		const out: AvatarBundleMedia[] = [];
		for (const [i, item] of items.entries()) {
			const label = item.name || `${folder === "images" ? "picture" : "video"} ${i + 1}`;
			const blob = await readMedia(item.url);
			if (!blob) {
				notes.push(`${label} could not be read, so it is not in the zip.`);
				continue;
			}
			if (bytes + blob.size > AVATAR_ZIP_MAX_BYTES) {
				notes.push(`${label} did not fit: a zip made in the browser holds up to 2 GB.`);
				continue;
			}
			const type = blob.type || item.contentType || "";
			const path = `${folder}/${avatarMediaFileName(i, item.name || label, type)}`;
			zip.file(path, blob, { compression: "STORE" });
			bytes += blob.size;
			const look = lookTagsOf(item.look);
			out.push({ path, name: item.name || label, type, ...(look ? { look } : {}) });
		}
		return out;
	};
	const manifest: AvatarBundleManifest = {
		format: AVATAR_BUNDLE_FORMAT,
		version: AVATAR_BUNDLE_VERSION,
		exportedAt: new Date().toISOString(),
		name: avatar.name,
		subjectKind: avatar.subjectKind,
		bio: avatar.bio ?? null,
		interests: avatar.interests ?? null,
		generationPrompts: avatar.generationPrompts ?? [],
		// A picture's tags are on the picture; a video's are on its `look`.
		images: await pack("images", avatar.sourceImages.map((ref) => ({ ...ref, look: ref }))),
		clips: await pack("clips", avatar.clips),
	};
	zip.file(AVATAR_BUNDLE_MANIFEST, JSON.stringify(manifest, null, 2));
	const blob = await zip.generateAsync({ type: "blob", streamFiles: true });
	const fileName = avatarBundleZipName(avatar.name);
	const { saveBlobAs } = await import("./local-source-bundle");
	saveBlobAs(blob, fileName);
	return { fileName, notes };
}

export interface AvatarZipContents {
	manifest: AvatarBundleManifest;
	read: (m: AvatarBundleMedia) => Promise<Blob | null>;
}

/** Open an avatar zip. Throws an AvatarBundleError with a sentence for the person. */
export async function readAvatarZip(file: Blob): Promise<AvatarZipContents> {
	const { default: JSZip } = await import("jszip");
	let zip: InstanceType<typeof JSZip>;
	try {
		zip = await JSZip.loadAsync(file);
	} catch {
		throw new AvatarBundleError("That is not a zip this editor can open.");
	}
	const entry = zip.file(AVATAR_BUNDLE_MANIFEST);
	const manifest = readAvatarManifest(entry ? await entry.async("string") : null);
	return {
		manifest,
		read: async (m) => {
			const e = zip.file(m.path);
			return e ? new Blob([await e.async("arraybuffer")], { type: m.type || "" }) : null;
		},
	};
}

/**
 * Import an avatar zip: into this browser for a guest, into the account when
 * signed in. Returns the new avatar's id and notes on anything left out.
 */
export async function importAvatarZip(file: Blob): Promise<{ id: string; name: string; notes: string[] }> {
	const { manifest, read } = await readAvatarZip(file);
	const notes: string[] = [];
	const onDevice = !getEditorHost().storage.account;
	const { saveAvatarMedia, saveLocalAvatar } = await import("./local-avatars");
	const uploadToAppStorage = onDevice ? null : (await import("@/lib/storage/app-upload")).uploadToAppStorage;
	const place = async (m: AvatarBundleMedia): Promise<string | null> => {
		const blob = await read(m);
		if (!blob) {
			notes.push(`${m.name} is missing from the zip.`);
			return null;
		}
		try {
			if (!uploadToAppStorage) return await saveAvatarMedia(blob);
			const { url } = await uploadToAppStorage({
				blob,
				filename: m.name,
				contentType: blob.type || undefined,
				kind: blob.type.startsWith("video/") ? "video" : "image",
			});
			if (url) return url;
		} catch {
			/* noted below */
		}
		notes.push(`${m.name} could not be saved.`);
		return null;
	};
	const images: AvatarMediaRef[] = [];
	for (const m of manifest.images) {
		const url = await place(m);
		if (url) images.push({ origin: "upload", ...m.look, url, name: m.name, ...(m.type ? { contentType: m.type } : {}) });
	}
	const clips: Array<{ url: string; name: string; contentType?: string; look?: AvatarLookTags }> = [];
	for (const m of manifest.clips) {
		const url = await place(m);
		if (url) clips.push({ url, name: m.name, ...(m.type ? { contentType: m.type } : {}), ...(m.look ? { look: m.look } : {}) });
	}

	if (onDevice) {
		const saved = await saveLocalAvatar({
			name: manifest.name,
			subjectKind: manifest.subjectKind,
			bio: manifest.bio,
			interests: manifest.interests,
			generationPrompts: manifest.generationPrompts,
			images,
			clips,
		});
		return { id: saved.id, name: saved.name, notes };
	}

	const res = await fetch("/api/avatars", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			name: manifest.name,
			subjectKind: manifest.subjectKind,
			sourceImages: images,
			generationPrompts: manifest.generationPrompts,
			interests: manifest.interests,
			bio: manifest.bio,
			platforms: [],
			voiceId: null,
			voiceSampleUrls: [],
		}),
	});
	const json = (await res.json().catch(() => ({}))) as { avatar?: { id?: string }; error?: string };
	const id = json.avatar?.id;
	if (!res.ok || !id) throw new AvatarBundleError(json.error || `The avatar could not be saved to your account (${res.status}).`);
	for (const c of clips) {
		const added = await fetch(`/api/avatars/${id}/clips`, {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ url: c.url, name: c.name, kind: "source", contentType: c.contentType }),
		}).catch(() => null);
		if (!added?.ok) {
			notes.push(`The video ${c.name} was uploaded but could not be added to the avatar.`);
			continue;
		}
		// Its look tags go on once it is the avatar's.
		const clipId = ((await added.json().catch(() => null)) as { clip?: { id?: string } } | null)?.clip?.id;
		if (!c.look || !clipId) continue;
		const tagged = await fetch(`/api/avatars/${id}/clips`, {
			method: "PATCH",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ clipId, look: c.look }),
		}).catch(() => null);
		if (!tagged?.ok) notes.push(`The video ${c.name} came across without its look tags.`);
	}
	return { id, name: manifest.name, notes };
}
