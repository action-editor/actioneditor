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

/** What is true of an object once a model is on it (filedModel). */
export interface FiledModel {
	/** False: the object had a model already and still uses that one. */
	objectUsesThisModel: boolean;
	/** The model the object uses. */
	objectModelUrl: string;
	/** Where the new model is, and how to switch to it. */
	modelNote?: string;
}

/**
 * An object keeps the model it uses: one made later is added beside it (mergeObjectMedia). The AI
 * app that made it is told which of the two happened, and how to switch.
 */
export function filedModel(objectId: string, glbUrl: string, inUse: string | null): FiledModel {
	if (!inUse || inUse === glbUrl) return { objectUsesThisModel: true, objectModelUrl: glbUrl };
	return {
		objectUsesThisModel: false,
		objectModelUrl: inUse,
		modelNote: `This object had a 3D model already and still uses that one; the new model is on the object beside it. To make the object use the new one: object_update ${JSON.stringify({ objectId, modelUrl: glbUrl })}. The other model stays on the object.`,
	};
}

/**
 * The object's media with `modelUrl` in use and its other models kept beside it. Changing only
 * `model_url` would lose the model in use so far, which is stored nowhere else.
 */
export function withModelInUse(
	photos: ObjectMediaRef[],
	inUse: string | null | undefined,
	modelUrl: string,
): { photos: ObjectMediaRef[]; modelUrl: string | null } {
	const url = modelUrl.trim();
	const { stills, models } = splitObjectMedia(photos, inUse);
	return mergeObjectMedia(stills, [{ url, kind: "model" }, ...models.filter((m) => m.url !== url)]);
}
