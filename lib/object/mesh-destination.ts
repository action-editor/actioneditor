/**
 * Where a finished generated GLB is filed. HighLevel rejects `.glb`, so the
 * model is kept in a folder of the person's own storage (lib/storage/models.ts)
 * and named on a `user_objects` row. The
 * destination is chosen before the GPU job starts and is stored on the job, so
 * attach still runs if the dialog closes or the browser is gone.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
	assertAvatarAccess,
	AvatarAccessError,
} from "@/lib/avatar/access";
import { avatarPatchWithGeneratedMesh } from "@/lib/avatar/meshes";
import { parseMediaRefs, type AvatarMediaRef } from "@/lib/avatar/types";
import {
	assertObjectAccess,
	ObjectAccessError,
} from "@/lib/object/access";
import { filedModel, mergeObjectMedia, splitObjectMedia } from "@/lib/object/models";

export type MeshDestination = {
	objectId: string | null;
	name: string | null;
};

export function parseMeshDestination(raw: {
	objectId?: unknown;
	name?: unknown;
}): MeshDestination {
	const objectId =
		typeof raw.objectId === "string" && raw.objectId.trim()
			? raw.objectId.trim()
			: null;
	const name =
		typeof raw.name === "string" && raw.name.trim() ? raw.name.trim() : null;
	return { objectId, name };
}

export function requireMeshDestination(raw: {
	objectId?: unknown;
	name?: unknown;
}): MeshDestination {
	const dest = parseMeshDestination(raw);
	if (!dest.objectId && !dest.name) {
		throw new Error(
			"Choose an object to save the 3D model to, or name a new one",
		);
	}
	return dest;
}

function photoRef(
	url: string | null | undefined,
	name?: string | null,
): AvatarMediaRef | null {
	const trimmed = typeof url === "string" ? url.trim() : "";
	if (!trimmed) return null;
	return { url: trimmed, name: name?.trim() || "Photo", kind: "photo" };
}

/** Merge a new GLB (and optional source still) onto an object's stored media. */
export function objectPatchWithGeneratedMesh(opts: {
	photos: AvatarMediaRef[];
	modelUrl: string | null;
	glbUrl: string;
	sourcePhoto?: AvatarMediaRef | null;
}): { photos: AvatarMediaRef[]; modelUrl: string | null; changed: boolean } {
	const split = splitObjectMedia(opts.photos, opts.modelUrl);
	let stills = split.stills;
	const photo = opts.sourcePhoto;
	if (photo?.url && !stills.some((s) => s.url === photo.url)) {
		stills = [...stills, photo];
	}
	const models = split.models.some((m) => m.url === opts.glbUrl)
		? split.models
		: [...split.models, { url: opts.glbUrl, name: "Generated mesh", kind: "model" as const }];
	const merged = mergeObjectMedia(stills, models);
	const changed =
		merged.modelUrl !== (opts.modelUrl ?? null) ||
		merged.photos.length !== opts.photos.length ||
		merged.photos.some((p, i) => p.url !== opts.photos[i]?.url);
	return { ...merged, changed };
}

export async function ensureMeshDestinationObject(opts: {
	supabase: SupabaseClient;
	userId: string;
	objectId?: string | null;
	name?: string | null;
	photoUrl?: string | null;
	photoName?: string | null;
	photos?: unknown;
}): Promise<{ objectId: string; name: string; created: boolean }> {
	const photo = photoRef(opts.photoUrl, opts.photoName);
	if (opts.objectId) {
		const membership = await assertObjectAccess(
			opts.supabase,
			opts.objectId,
			opts.userId,
			"owner",
		);
		if (photo && !membership.object.photos.some((p) => p.url === photo.url)) {
			await opts.supabase
				.from("user_objects")
				.update({
					photos: [...membership.object.photos, photo],
					updated_at: new Date().toISOString(),
				})
				.eq("id", membership.objectId);
		}
		return {
			objectId: membership.objectId,
			name: membership.object.name,
			created: false,
		};
	}

	const name = opts.name?.trim() || "";
	if (!name) {
		throw new Error(
			"Choose an object to save the 3D model to, or name a new one",
		);
	}
	const stills = parseMediaRefs(opts.photos);
	if (photo && !stills.some((s) => s.url === photo.url)) {
		stills.unshift(photo);
	}
	const { data, error } = await opts.supabase
		.from("user_objects")
		.insert({
			user_id: opts.userId,
			name,
			photos: stills,
			videos: [],
			model_url: null,
			generation_prompts: [],
		})
		.select("id, name")
		.single();
	if (error || !data?.id) {
		throw new ObjectAccessError(error?.message || "Could not create object", 500);
	}
	return { objectId: String(data.id), name: String(data.name ?? name), created: true };
}

export async function ensureMeshDestinationAvatar(opts: {
	supabase: SupabaseClient;
	userId: string;
	avatarId?: string | null;
	name?: string | null;
	photoUrl?: string | null;
	photoName?: string | null;
}): Promise<{ avatarId: string; name: string; created: boolean }> {
	const photo = photoRef(opts.photoUrl, opts.photoName);
	if (opts.avatarId) {
		const membership = await assertAvatarAccess(
			opts.supabase,
			opts.avatarId,
			opts.userId,
			"owner",
		);
		if (photo && !membership.avatar.source_images.some((p) => p.url === photo.url)) {
			await opts.supabase
				.from("user_avatars")
				.update({
					source_images: [...membership.avatar.source_images, photo],
					updated_at: new Date().toISOString(),
				})
				.eq("id", membership.avatarId);
		}
		return {
			avatarId: membership.avatarId,
			name: membership.avatar.name,
			created: false,
		};
	}

	const name = opts.name?.trim() || "";
	if (!name) {
		throw new Error(
			"Choose an avatar to save the 3D character to, or name a new one",
		);
	}
	const stills = photo ? [photo] : [];
	const { data, error } = await opts.supabase
		.from("user_avatars")
		.insert({
			user_id: opts.userId,
			name,
			subject_kind: "ai",
			source_images: stills,
			generation_prompts: [],
			model_url: null,
		})
		.select("id, name")
		.single();
	if (error || !data?.id) {
		throw new AvatarAccessError(error?.message || "Could not create avatar", 500);
	}
	return { avatarId: String(data.id), name: String(data.name ?? name), created: true };
}

export async function attachMeshToAvatar(opts: {
	supabase: SupabaseClient;
	userId: string;
	avatarId: string;
	glbUrl: string;
	sourcePhotoUrl?: string | null;
}): Promise<{ avatarId: string; changed: boolean }> {
	const membership = await assertAvatarAccess(
		opts.supabase,
		opts.avatarId,
		opts.userId,
		"owner",
	);
	const patch = avatarPatchWithGeneratedMesh({
		sourceImages: membership.avatar.source_images,
		modelUrl: membership.avatar.model_url,
		glbUrl: opts.glbUrl,
		sourcePhotoUrl: opts.sourcePhotoUrl,
	});
	if (!patch.changed) {
		return { avatarId: membership.avatarId, changed: false };
	}
	const { error } = await opts.supabase
		.from("user_avatars")
		.update({
			source_images: patch.sourceImages,
			model_url: patch.modelUrl,
			updated_at: new Date().toISOString(),
		})
		.eq("id", membership.avatarId);
	if (error) throw new AvatarAccessError(error.message, 500);
	return { avatarId: membership.avatarId, changed: true };
}

export async function attachMeshToObject(opts: {
	supabase: SupabaseClient;
	userId: string;
	objectId: string;
	glbUrl: string;
	sourcePhoto?: AvatarMediaRef | null;
}): Promise<{ objectId: string; changed: boolean; /** The model the object uses now. */ modelUrl: string | null }> {
	const membership = await assertObjectAccess(
		opts.supabase,
		opts.objectId,
		opts.userId,
		"owner",
	);
	const patch = objectPatchWithGeneratedMesh({
		photos: membership.object.photos,
		modelUrl: membership.object.model_url,
		glbUrl: opts.glbUrl,
		sourcePhoto: opts.sourcePhoto,
	});
	if (!patch.changed) {
		return { objectId: membership.objectId, changed: false, modelUrl: patch.modelUrl };
	}
	const { error } = await opts.supabase
		.from("user_objects")
		.update({
			photos: patch.photos,
			model_url: patch.modelUrl,
			updated_at: new Date().toISOString(),
		})
		.eq("id", membership.objectId);
	if (error) throw new ObjectAccessError(error.message, 500);
	return { objectId: membership.objectId, changed: true, modelUrl: patch.modelUrl };
}

function sourceImageFromArgs(args: Record<string, unknown>): string | null {
	if (typeof args.image === "string" && args.image.trim()) return args.image.trim();
	if (typeof args.imageUrl === "string" && args.imageUrl.trim()) {
		return args.imageUrl.trim();
	}
	return null;
}

function destIdFromArgs(
	args: Record<string, unknown>,
	key: "objectId" | "avatarId",
	already: string | null,
): string | null {
	const fromArgs =
		typeof args[key] === "string" && args[key].trim()
			? String(args[key]).trim()
			: null;
	return fromArgs || already;
}

/** File the finished GLB onto the object or avatar named in the job args. Idempotent. */
export async function attachGeneratedMeshFromJob(opts: {
	supabase: SupabaseClient;
	userId: string;
	args: Record<string, unknown>;
	result: unknown;
}): Promise<Record<string, unknown>> {
	const raw: Record<string, unknown> =
		opts.result && typeof opts.result === "object" && !Array.isArray(opts.result)
			? { ...(opts.result as Record<string, unknown>) }
			: { ok: true };
	const glb =
		typeof raw.glbUrl === "string" && raw.glbUrl
			? raw.glbUrl
			: typeof raw.url === "string" && raw.url
				? raw.url
				: null;
	if (!glb) return raw;

	const image = sourceImageFromArgs(opts.args);
	const alreadyAvatar =
		typeof raw.avatarId === "string" && raw.avatarId.trim()
			? raw.avatarId.trim()
			: null;
	const avatarId = destIdFromArgs(opts.args, "avatarId", alreadyAvatar);
	const avatarName =
		typeof opts.args.name === "string" && opts.args.name.trim() && avatarId === null
			? opts.args.name.trim()
			: null;
	if (avatarId || (opts.args.avatarId !== undefined && avatarName)) {
		const ensured = await ensureMeshDestinationAvatar({
			supabase: opts.supabase,
			userId: opts.userId,
			avatarId,
			name: avatarId ? null : avatarName ?? (typeof opts.args.name === "string" ? opts.args.name : null),
			photoUrl: image,
		});
		await attachMeshToAvatar({
			supabase: opts.supabase,
			userId: opts.userId,
			avatarId: ensured.avatarId,
			glbUrl: glb,
			sourcePhotoUrl: image,
		});
		raw.avatarId = ensured.avatarId;
		raw.avatarName = ensured.name;
		return raw;
	}

	const dest = parseMeshDestination(opts.args);
	const alreadyId =
		typeof raw.objectId === "string" && raw.objectId.trim()
			? raw.objectId.trim()
			: null;
	const objectId = dest.objectId || alreadyId;
	if (!objectId && !dest.name) return raw;

	const ensured = await ensureMeshDestinationObject({
		supabase: opts.supabase,
		userId: opts.userId,
		objectId,
		name: objectId ? null : dest.name,
		photoUrl: image,
	});
	const filed = await attachMeshToObject({
		supabase: opts.supabase,
		userId: opts.userId,
		objectId: ensured.objectId,
		glbUrl: glb,
		sourcePhoto: photoRef(image),
	});
	raw.objectId = ensured.objectId;
	raw.objectName = ensured.name;
	return Object.assign(raw, filedModel(ensured.objectId, glb, filed.modelUrl));
}
