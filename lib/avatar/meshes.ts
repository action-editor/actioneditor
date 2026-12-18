import type { AvatarMediaRef } from "@/lib/avatar/types";

/** A stored character GLB, not a photo. */
export function isAvatarMeshRef(ref: { kind?: string | null; url?: string | null }): boolean {
	if (ref.kind === "model") return true;
	const url = typeof ref.url === "string" ? ref.url : "";
	return /\.(glb|gltf|vrm)(\?|$)/i.test(url);
}

export function avatarStillRefs<T extends { kind?: string | null; url: string }>(refs: T[]): T[] {
	return refs.filter((ref) => ref.url && !isAvatarMeshRef(ref));
}

/** Photo this mesh was baked from, when we recorded it. */
export function meshSourceUrl(ref: { editedFrom?: string[] | null }): string | null {
	const url = ref.editedFrom?.find((item) => typeof item === "string" && item.startsWith("http"));
	return url ?? null;
}

function uniqueByUrl(refs: AvatarMediaRef[]): AvatarMediaRef[] {
	const seen = new Set<string>();
	const out: AvatarMediaRef[] = [];
	for (const ref of refs) {
		if (!ref.url || seen.has(ref.url)) continue;
		seen.add(ref.url);
		out.push(ref);
	}
	return out;
}

/**
 * Stills stay stills. Each GLB is kept, including the current model_url when
 * it was saved before we recorded which photo it came from.
 */
export function avatarMeshRefs(
	sourceImages: AvatarMediaRef[],
	modelUrl?: string | null,
): AvatarMediaRef[] {
	const listed = sourceImages.filter((ref) => isAvatarMeshRef(ref)).map((ref) => ({
		...ref,
		kind: "model" as const,
	}));
	const current = typeof modelUrl === "string" ? modelUrl.trim() : "";
	if (current && !listed.some((ref) => ref.url === current)) {
		listed.unshift({ url: current, name: "3D character", kind: "model" });
	}
	return uniqueByUrl(listed);
}

/** Append a finished character GLB and remember the photo it was built from. */
export function avatarPatchWithGeneratedMesh(opts: {
	sourceImages: AvatarMediaRef[];
	modelUrl: string | null;
	glbUrl: string;
	sourcePhotoUrl?: string | null;
}): { sourceImages: AvatarMediaRef[]; modelUrl: string; changed: boolean } {
	const stills = avatarStillRefs(opts.sourceImages);
	const prior = avatarMeshRefs(opts.sourceImages, opts.modelUrl);
	const source = opts.sourcePhotoUrl?.trim() || "";
	const existing = prior.find((ref) => ref.url === opts.glbUrl);
	let meshes: AvatarMediaRef[];
	if (!existing) {
		meshes = [
			...prior,
			{
				url: opts.glbUrl,
				name: "3D character",
				kind: "model",
				...(source ? { editedFrom: [source] } : {}),
			},
		];
	} else if (source && !(existing.editedFrom ?? []).includes(source)) {
		meshes = prior.map((ref) =>
			ref.url === opts.glbUrl
				? { ...ref, kind: "model" as const, editedFrom: [...(ref.editedFrom ?? []), source] }
				: ref,
		);
	} else {
		meshes = prior;
	}
	const sourceImages = [...stills, ...meshes];
	const changed =
		opts.glbUrl !== (opts.modelUrl ?? null) ||
		sourceImages.length !== opts.sourceImages.length ||
		sourceImages.some((ref, index) => {
			const prev = opts.sourceImages[index];
			return !prev || prev.url !== ref.url || meshSourceUrl(prev) !== meshSourceUrl(ref);
		});
	return { sourceImages, modelUrl: opts.glbUrl, changed };
}

export function meshesFromFinishedJobs(
	rows: Array<{ args?: unknown; result?: unknown }>,
	avatarId: string,
	stillUrls: ReadonlySet<string>,
): AvatarMediaRef[] {
	const out: AvatarMediaRef[] = [];
	const seen = new Set<string>();
	for (const row of rows) {
		const args =
			row.args && typeof row.args === "object" && !Array.isArray(row.args)
				? (row.args as Record<string, unknown>)
				: {};
		const result =
			row.result && typeof row.result === "object" && !Array.isArray(row.result)
				? (row.result as Record<string, unknown>)
				: {};
		const glb =
			typeof result.glbUrl === "string" && result.glbUrl
				? result.glbUrl
				: typeof result.url === "string" && result.url
					? result.url
					: "";
		if (!glb || seen.has(glb) || !/\.(glb|gltf|vrm)(\?|$)/i.test(glb)) continue;
		const image =
			typeof args.image === "string" && args.image.startsWith("http")
				? args.image
				: typeof args.imageUrl === "string" && args.imageUrl.startsWith("http")
					? args.imageUrl
					: "";
		const jobAvatar =
			typeof args.avatarId === "string"
				? args.avatarId
				: typeof result.avatarId === "string"
					? result.avatarId
					: "";
		const belongs = jobAvatar === avatarId || (image !== "" && stillUrls.has(image));
		if (!belongs) continue;
		seen.add(glb);
		out.push({
			url: glb,
			name: "3D character",
			kind: "model",
			...(image ? { editedFrom: [image] } : {}),
		});
	}
	return out;
}

/** Add finished-job meshes the avatar row does not already list. */
export function mergeMeshHistory(
	existing: AvatarMediaRef[],
	incoming: AvatarMediaRef[],
): AvatarMediaRef[] {
	const next = [...existing];
	const index = new Map(next.map((ref, i) => [ref.url, i]));
	for (const mesh of incoming) {
		if (!mesh.url) continue;
		const at = index.get(mesh.url);
		if (at == null) {
			index.set(mesh.url, next.length);
			next.push(mesh);
			continue;
		}
		const prev = next[at];
		if (!prev) continue;
		const source = meshSourceUrl(mesh);
		if (source && !(prev.editedFrom ?? []).includes(source)) {
			next[at] = {
				...prev,
				kind: "model",
				editedFrom: [...(prev.editedFrom ?? []), source],
			};
		}
	}
	return next;
}
