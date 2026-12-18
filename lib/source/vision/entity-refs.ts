/**
 * Avatar / object reference photos become indexable files (provider avatar|object).
 * Entity link compares those embeddings to stored source embeddings — it does
 * not re-index the library.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { parseMediaRefs } from "@/lib/avatar/types";
import type { SourceVisionFileRef } from "./types";

export const ENTITY_PROVIDERS = new Set(["avatar", "object"]);

export function isEntityVisionProvider(provider: string): boolean {
	return ENTITY_PROVIDERS.has(provider);
}

export function entityIdFromFileId(fileId: string): string {
	const i = fileId.indexOf("::");
	return i > 0 ? fileId.slice(0, i) : fileId;
}

/** Two 32-bit FNV-1a passes: an id for a URL, not a secret. */
function urlId(url: string): string {
	let a = 0x811c9dc5;
	let b = 0x01000193;
	for (let i = 0; i < url.length; i++) {
		const c = url.charCodeAt(i);
		a = Math.imul(a ^ c, 0x01000193);
		b = Math.imul(b ^ c, 0x811c9dc5) ^ (b >>> 13);
	}
	return `${(a >>> 0).toString(16).padStart(8, "0")}${(b >>> 0).toString(16).padStart(8, "0")}`;
}

/**
 * Named by the media's URL, not its place in the list: removing a photo must not
 * make the ones after it look new, and a different photo at the same place must
 * not look already done. Rows from before this end in a list position; the next
 * change to that avatar or object drops them, and its photos index once more.
 */
export function entityFileId(entityId: string, url: string): string {
	return `${entityId}::${urlId(url)}`;
}

export function clusterKey(
	fromProvider: string,
	fromFileId: string,
	fromClusterId: number,
): string {
	return `${fromProvider}:${fromFileId}:${fromClusterId}`;
}

function isVideo(url: string, contentType?: string): boolean {
	if (/^video\//i.test(contentType ?? "")) return true;
	return !/^image\//i.test(contentType ?? "") && /\.(mp4|mov|webm|m4v)(\?|$)/i.test(url);
}

function refsToFiles(
	provider: "avatar" | "object",
	entityId: string,
	urls: Array<{ url: string; name?: string; contentType?: string }>,
): SourceVisionFileRef[] {
	const out: SourceVisionFileRef[] = [];
	const seen = new Set<string>();
	urls.forEach((u, i) => {
		const url = String(u.url ?? "").trim();
		if (!url || seen.has(url)) return;
		seen.add(url);
		out.push({
			provider,
			fileId: entityFileId(entityId, url),
			url,
			name: u.name || `${provider}-${i}`,
			contentType: u.contentType || (isVideo(url) ? "video/mp4" : "image/jpeg"),
		});
	});
	return out;
}

export function isVideoEntityFile(file: SourceVisionFileRef): boolean {
	return isVideo(String(file.url ?? ""), file.contentType);
}

export async function resolveEntityIndexFiles(opts: {
	supabase: SupabaseClient;
	avatarIds?: string[];
	objectIds?: string[];
	/** Leave out clips and videos, which take far longer to index than a photo. */
	photosOnly?: boolean;
}): Promise<SourceVisionFileRef[]> {
	const out: SourceVisionFileRef[] = [];
	const avatarIds = [...new Set(opts.avatarIds ?? [])].filter(Boolean);
	const objectIds = [...new Set(opts.objectIds ?? [])].filter(Boolean);

	if (avatarIds.length) {
		const { data: avatars } = await opts.supabase
			.from("user_avatars")
			.select("id, source_images")
			.in("id", avatarIds);
		const { data: clips } = await opts.supabase
			.from("avatar_clips")
			.select("avatar_id, url, name, kind")
			.in("avatar_id", avatarIds);
		const clipsByAvatar = new Map<string, Array<{ url: string; name?: string }>>();
		for (const c of clips ?? []) {
			const id = String(c.avatar_id);
			const url = typeof c.url === "string" ? c.url.trim() : "";
			if (!url) continue;
			const list = clipsByAvatar.get(id) ?? [];
			list.push({ url, name: typeof c.name === "string" ? c.name : undefined });
			clipsByAvatar.set(id, list);
		}
		for (const row of avatars ?? []) {
			// A 3D character sits in the same list as the photos; nothing here can read one.
			const images = parseMediaRefs(row.source_images).filter((p) => p.kind !== "model");
			const extra = clipsByAvatar.get(String(row.id)) ?? [];
			out.push(
				...refsToFiles("avatar", String(row.id), [
					...images.map((p) => ({
						url: p.url,
						name: p.name,
						contentType: p.contentType,
					})),
					...extra.map((clip) => ({ ...clip, contentType: "video/mp4" })),
				]),
			);
		}
	}

	if (objectIds.length) {
		const { data: objects } = await opts.supabase
			.from("user_objects")
			.select("id, photos, videos")
			.in("id", objectIds);
		for (const row of objects ?? []) {
			const photos = parseMediaRefs(row.photos).filter((p) => p.kind !== "model");
			const videos = parseMediaRefs(row.videos);
			out.push(
				...refsToFiles("object", String(row.id), [
					...photos.map((p) => ({
						url: p.url,
						name: p.name,
						contentType: p.contentType,
					})),
					...videos.map((p) => ({
						url: p.url,
						name: p.name,
						contentType: p.contentType || "video/mp4",
					})),
				]),
			);
		}
	}

	return opts.photosOnly ? out.filter((f) => !isVideoEntityFile(f)) : out;
}
