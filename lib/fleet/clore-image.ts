/**
 * Clore create_order image refs, one per image family.
 *
 * `CLORE_IMAGE` names the registry owner (`ghcr.io/<owner>/<any package>`).
 * The package and tags come from the family table in `image-family.ts`, so a
 * browser-editor rental never gets the Comfy image's `clore-sha-*` tag. Hosts
 * that already pulled a floating tag skip a same-server cancel+rerent unless
 * we pass a new immutable sha tag, so each family's workflow publishes its
 * pin (`<family>-image.json`) to the model mirror; env can override the
 * Comfy pin.
 */

import {
	IMAGE_FAMILIES,
	IMAGE_FAMILY_NAMES,
	type ImageFamily,
	familyFromTag,
	familyImageRef,
} from "./image-family";

/** Tag of the Comfy image before it was renamed. Rows and env may still say it. */
export const CLORE_FLOATING_TAG = "clore";
export const LEGACY_CLORE_SHA_PREFIX = "clore-sha-";
/** Package of the Comfy image before it was renamed. */
export const LEGACY_CLORE_PACKAGE = "extensible-content-salad-worker";
/** Pin the renamed workflow still publishes for deployments on the old code. */
export const CLORE_IMAGE_PIN_NAME = "clore-image.json";
/** Where the images built from the public repository (github.com/action-editor/actioneditor) are published. */
export const DEFAULT_REGISTRY_OWNER = "ghcr.io/action-editor";

export type CloreImagePin = {
	tag: string;
	digest?: string;
	image?: string;
	floating?: string;
	gitSha?: string;
	publishedAt?: string;
};

export type CloreCreateImage = {
	image: string;
	imageTag: string;
	family: ImageFamily;
};

const BARE_SHA = /^[0-9a-f]{7,40}$/i;
const DIGEST = /^(?:sha256:)?([a-f0-9]{64})$/i;

export function parseDockerImageRef(ref: string): {
	name: string;
	tag: string | null;
	digest: string | null;
} {
	const raw = ref.trim();
	const at = raw.lastIndexOf("@");
	if (at > 0) {
		return {
			name: raw.slice(0, at),
			tag: null,
			digest: raw.slice(at + 1),
		};
	}
	const slash = raw.lastIndexOf("/");
	const colon = raw.lastIndexOf(":");
	if (colon > slash && colon > 0) {
		return {
			name: raw.slice(0, colon),
			tag: raw.slice(colon + 1),
			digest: null,
		};
	}
	return { name: raw, tag: null, digest: null };
}

/** `ghcr.io/<owner>` from any image ref under it; the default owner when the ref has no path. */
export function registryOwner(ref: string | null | undefined): string {
	const name = parseDockerImageRef(ref ?? "").name;
	const slash = name.lastIndexOf("/");
	if (slash <= 0) return DEFAULT_REGISTRY_OWNER;
	return name.slice(0, slash);
}

/** True when the ref names the Comfy image's package from before the rename. */
export function isLegacyClorePackage(ref: string | null | undefined): boolean {
	const name = parseDockerImageRef(ref ?? "").name;
	return name.endsWith(`/${LEGACY_CLORE_PACKAGE}`) || name === LEGACY_CLORE_PACKAGE;
}

/** The immutable tag regex of one family. */
export function shaTagRegex(family: ImageFamily): RegExp {
	return new RegExp(`^${IMAGE_FAMILIES[family].shaPrefix}[0-9a-f]{7,40}$`, "i");
}

/**
 * A family's immutable tag from a tag, a bare sha, or (for the Comfy family)
 * the pre-rename `clore-sha-*` spelling. Null for anything else, so a pin for
 * one family can never rent another family's image.
 */
export function normalizeFamilyShaTag(
	raw: string | null | undefined,
	family: ImageFamily,
): string | null {
	const s = (raw ?? "").trim().toLowerCase();
	if (!s) return null;
	const prefix = IMAGE_FAMILIES[family].shaPrefix;
	if (shaTagRegex(family).test(s)) return s;
	if (BARE_SHA.test(s)) return `${prefix}${s}`;
	if (family === "ai-image-video" && s.startsWith(LEGACY_CLORE_SHA_PREFIX)) {
		const sha = s.slice(LEGACY_CLORE_SHA_PREFIX.length);
		if (BARE_SHA.test(sha)) return `${prefix}${sha}`;
	}
	return null;
}

/** The Comfy family's tag. Kept for callers from before the rename. */
export function normalizeCloreShaTag(raw: string | null | undefined): string | null {
	return normalizeFamilyShaTag(raw, "ai-image-video");
}

export function normalizeCloreDigest(raw: string | null | undefined): string | null {
	const m = DIGEST.exec((raw ?? "").trim());
	return m ? `sha256:${m[1].toLowerCase()}` : null;
}

/** The family a tag belongs to by its sha prefix or floating name; null for a foreign tag. */
export function familyOfImageTag(tag: string | null | undefined): ImageFamily | null {
	const t = (tag ?? "").trim().toLowerCase();
	if (!t) return null;
	if (t === CLORE_FLOATING_TAG || t.startsWith(LEGACY_CLORE_SHA_PREFIX)) return "ai-image-video";
	// Longest prefix first: `browser-editor-vision-sha-` is not the editor.
	const ordered = [...IMAGE_FAMILY_NAMES].sort(
		(a, b) => IMAGE_FAMILIES[b].shaPrefix.length - IMAGE_FAMILIES[a].shaPrefix.length,
	);
	for (const family of ordered) {
		const spec = IMAGE_FAMILIES[family];
		if (t === spec.floating || t.startsWith(spec.shaPrefix)) return family;
	}
	// Tags from before the marker file (`browser-editor-vision-sha-*`, `browser-editor-light`).
	return familyFromTag(t);
}

/** Rewrite a pinned sha/digest back to the family's floating tag. */
export function floatingCloreImage(ref: string): string {
	const trimmed = ref.trim();
	if (!trimmed) return "";
	const parsed = parseDockerImageRef(trimmed);
	if (!parsed.name) return trimmed;
	if (isLegacyClorePackage(parsed.name)) return `${parsed.name}:${CLORE_FLOATING_TAG}`;
	const family = familyOfImageTag(parsed.tag);
	if (family) return `${parsed.name}:${IMAGE_FAMILIES[family].floating}`;
	if (parsed.digest) {
		for (const name of IMAGE_FAMILY_NAMES) {
			if (parsed.name.endsWith(`/${IMAGE_FAMILIES[name].pkg}`)) {
				return `${parsed.name}:${IMAGE_FAMILIES[name].floating}`;
			}
		}
	}
	return trimmed;
}

export function familyImagePinUrl(
	hfMirrorBase: string | null | undefined,
	family: ImageFamily,
): string | null {
	const base = (hfMirrorBase ?? "").trim().replace(/\/$/, "");
	if (!base) return null;
	return `${base}/${IMAGE_FAMILIES[family].pin}`;
}

/** The Comfy family's pin URL. Kept for callers from before the rename. */
export function cloreImagePinUrl(hfMirrorBase: string | null | undefined): string | null {
	return familyImagePinUrl(hfMirrorBase, "ai-image-video");
}

export function parseCloreImagePin(
	body: unknown,
	family: ImageFamily = "ai-image-video",
): CloreImagePin | null {
	if (!body || typeof body !== "object") return null;
	const rec = body as Record<string, unknown>;
	const tag = normalizeFamilyShaTag(
		typeof rec.tag === "string"
			? rec.tag
			: typeof rec.image === "string"
				? parseDockerImageRef(rec.image).tag
				: null,
		family,
	);
	if (!tag) return null;
	const digest = normalizeCloreDigest(typeof rec.digest === "string" ? rec.digest : null);
	return {
		tag,
		digest: digest ?? undefined,
		image: typeof rec.image === "string" ? rec.image : undefined,
		floating: typeof rec.floating === "string" ? rec.floating : undefined,
		gitSha: typeof rec.gitSha === "string" ? rec.gitSha : undefined,
		publishedAt: typeof rec.publishedAt === "string" ? rec.publishedAt : undefined,
	};
}

let warnedLegacyPackage = false;

/**
 * The ref create_order gets: the family's package under the owner
 * `CLORE_IMAGE` names, tagged with the env override (Comfy only), else the
 * published pin, else the floating tag.
 */
export function cloreImageForCreateOrder(input: {
	cloreImage: string;
	family?: ImageFamily;
	pin?: CloreImagePin | null;
	envSha?: string | null;
}): CloreCreateImage {
	const family = input.family ?? "ai-image-video";
	const owner = registryOwner(input.cloreImage);
	if (isLegacyClorePackage(input.cloreImage) && !warnedLegacyPackage) {
		warnedLegacyPackage = true;
		console.warn(
			`[fleet] CLORE_IMAGE names ${LEGACY_CLORE_PACKAGE}; renting ${IMAGE_FAMILIES["ai-image-video"].pkg} under ${owner} instead. Point CLORE_IMAGE at the new package.`,
		);
	}
	const envTag = family === "ai-image-video" ? normalizeFamilyShaTag(input.envSha, family) : null;
	const pinTag = input.pin?.tag ? normalizeFamilyShaTag(input.pin.tag, family) : null;
	const tag = envTag ?? pinTag ?? IMAGE_FAMILIES[family].floating;
	return { image: familyImageRef(owner, family, tag), imageTag: tag, family };
}

export async function loadCloreImagePin(opts: {
	pinUrl?: string | null;
	family?: ImageFamily;
	fetchImpl?: typeof fetch;
	timeoutMs?: number;
}): Promise<CloreImagePin | null> {
	const url = (opts.pinUrl ?? "").trim();
	if (!url) return null;
	const fetchImpl = opts.fetchImpl ?? fetch;
	const timeoutMs = opts.timeoutMs ?? 3000;
	try {
		const res = await fetchImpl(url, {
			headers: { Accept: "application/json" },
			signal: AbortSignal.timeout(timeoutMs),
			cache: "no-store",
		});
		if (!res.ok) return null;
		return parseCloreImagePin(await res.json(), opts.family ?? "ai-image-video");
	} catch {
		return null;
	}
}

export async function resolveCloreCreateImage(opts: {
	cloreImage: string;
	family?: ImageFamily;
	hfMirrorBase?: string | null;
	cloreImageSha?: string | null;
	cloreImageDigest?: string | null;
	fetchImpl?: typeof fetch;
}): Promise<CloreCreateImage> {
	const family = opts.family ?? "ai-image-video";
	const envSha =
		family === "ai-image-video" ? normalizeFamilyShaTag(opts.cloreImageSha, family) : null;
	const pin = envSha
		? { tag: envSha, digest: normalizeCloreDigest(opts.cloreImageDigest) ?? undefined }
		: await loadCloreImagePin({
				pinUrl: familyImagePinUrl(opts.hfMirrorBase, family),
				family,
				fetchImpl: opts.fetchImpl,
			});
	return cloreImageForCreateOrder({
		cloreImage: opts.cloreImage,
		family,
		pin,
		envSha,
	});
}
