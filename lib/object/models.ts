export type ObjectStillKind = "photo" | "glb_frame";
export type ObjectMediaKind = ObjectStillKind | "model";

export type ObjectMediaRef = {
	url: string;
	name?: string;
	kind?: ObjectMediaKind;
};

export function isObjectModelRef(item: { kind?: string | null }): boolean {
	return item.kind === "model";
}

export function stillPhotos<T extends { kind?: string | null }>(items: T[]): T[] {
	return items.filter((item) => !isObjectModelRef(item));
}

function uniqueByUrl<T extends { url: string }>(items: T[]): T[] {
	const seen = new Set<string>();
	return items.filter((item) => {
		if (!item.url || seen.has(item.url)) return false;
		seen.add(item.url);
		return true;
	});
}

/** Split stored photos + primary model_url into stills vs attached meshes. */
export function splitObjectMedia(
	photos: ObjectMediaRef[],
	modelUrl: string | null | undefined,
): { stills: ObjectMediaRef[]; models: ObjectMediaRef[] } {
	const stills = stillPhotos(photos);
	const fromPhotos = photos.filter((p) => isObjectModelRef(p) && p.url);
	const models = uniqueByUrl([
		...(modelUrl?.trim()
			? [{ url: modelUrl.trim(), name: "3D model", kind: "model" as const }]
			: []),
		...fromPhotos.map((p) => ({ url: p.url, name: p.name, kind: "model" as const })),
	]);
	return { stills, models };
}

/** Persist: first mesh is model_url; extra meshes ride in photos as kind:model. */
export function mergeObjectMedia(
	stills: ObjectMediaRef[],
	models: ObjectMediaRef[],
): { photos: ObjectMediaRef[]; modelUrl: string | null } {
	const unique = uniqueByUrl(models.filter((m) => m.url));
	const primary = unique[0]?.url ?? null;
	const extras = unique.slice(1).map((m) => ({
		url: m.url,
		name: m.name,
		kind: "model" as const,
	}));
	return {
		photos: [...stillPhotos(stills), ...extras],
		modelUrl: primary,
	};
}
