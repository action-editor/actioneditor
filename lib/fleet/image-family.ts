/**
 * Worker image families.
 *
 * A box used to work out what it is from the `WORKER_IMAGE_TAG` string, and
 * the app matched tag prefixes. A sha-suffixed tag, or an order env that
 * disagreed with the image, made a browser-editor box classify itself as the
 * Comfy image and skip its weight download. The family is now its own value:
 * the image bakes it into `/opt/ec/image-family`, the order env carries
 * `WORKER_IMAGE_FAMILY`, the heartbeat reports it, and `worker_instances`
 * stores it. Tags stay as labels. `familyFromTag` keeps rows and boxes from
 * before the marker file classified the same way they were.
 */

export type ImageFamily = "ai-image-video" | "browser-editor" | "vision" | "transcribe";

export type ImageFamilySpec = {
	/** GHCR package name under the registry owner. */
	pkg: string;
	/** Floating tag the workflow always pushes. */
	floating: string;
	/** Prefix of the immutable per-commit tag. */
	shaPrefix: string;
	/** Pin file the workflow publishes to the model mirror bucket. */
	pin: string;
	provider: "clore" | "salad";
};

export const IMAGE_FAMILIES: Record<ImageFamily, ImageFamilySpec> = {
	"ai-image-video": {
		pkg: "action-editor-ai-image-video",
		floating: "ai-image-video",
		shaPrefix: "ai-image-video-sha-",
		pin: "ai-image-video-image.json",
		provider: "clore",
	},
	"browser-editor": {
		pkg: "action-editor-browser-editor",
		floating: "browser-editor",
		shaPrefix: "browser-editor-sha-",
		pin: "browser-editor-image.json",
		provider: "clore",
	},
	vision: {
		pkg: "action-editor-vision",
		floating: "vision",
		shaPrefix: "vision-sha-",
		pin: "vision-image.json",
		provider: "salad",
	},
	transcribe: {
		pkg: "action-editor-transcribe",
		floating: "transcribe",
		shaPrefix: "transcribe-sha-",
		pin: "transcribe-image.json",
		provider: "salad",
	},
};

export const IMAGE_FAMILY_NAMES = Object.keys(IMAGE_FAMILIES) as ImageFamily[];

export function isImageFamily(value: unknown): value is ImageFamily {
	return typeof value === "string" && value in IMAGE_FAMILIES;
}

export function parseImageFamily(raw: unknown): ImageFamily | null {
	const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
	return isImageFamily(s) ? s : null;
}

/**
 * Family of a tag from before the marker file. Order matters: the vision and
 * light editors share the `browser-editor` prefix, and the old Comfy image was
 * tagged `clore` / `clore-sha-*` before it was renamed.
 */
export function familyFromTag(tag: string | null | undefined): ImageFamily | null {
	const t = (tag ?? "").trim().toLowerCase();
	if (!t) return null;
	if (t.startsWith("browser-editor-vision")) return "vision";
	if (t.startsWith("browser-editor")) return "browser-editor";
	if (t.startsWith("transcribe")) return "transcribe";
	if (t === "clore" || t.startsWith("clore-sha-")) return "ai-image-video";
	if (t.startsWith("ai-image-video")) return "ai-image-video";
	if (t.startsWith("vision")) return "vision";
	return null;
}

/** Column first, tag second. Own machines and manual boxes have neither. */
export function machineFamily(
	m: { imageFamily?: ImageFamily | null; imageTag?: string | null },
): ImageFamily | null {
	return m.imageFamily ?? familyFromTag(m.imageTag);
}

/** `name:tag` for a family under the registry owner `CLORE_IMAGE` names. */
export function familyImageRef(owner: string, family: ImageFamily, tag?: string | null): string {
	const spec = IMAGE_FAMILIES[family];
	const base = owner.replace(/\/$/, "");
	return `${base}/${spec.pkg}:${tag || spec.floating}`;
}

/** The immutable tag for a commit, as the workflows and marker files write it. */
export function familyShaTag(family: ImageFamily, gitSha: string): string {
	return `${IMAGE_FAMILIES[family].shaPrefix}${gitSha.trim().toLowerCase().slice(0, 7)}`;
}

export function isFamilyShaTag(family: ImageFamily, tag: string | null | undefined): boolean {
	const t = (tag ?? "").trim().toLowerCase();
	const prefix = IMAGE_FAMILIES[family].shaPrefix;
	return t.startsWith(prefix) && /^[0-9a-f]{7,40}$/.test(t.slice(prefix.length));
}
