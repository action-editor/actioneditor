/**
 * Which image this box is. Mirrors lib/fleet/image-family.ts.
 *
 * Order: the marker file the Dockerfile wrote, then the order env
 * `WORKER_IMAGE_FAMILY`, then the tag mapping for images built before the
 * marker existed. The tag itself comes from `/opt/ec/image-tag` (the
 * immutable sha tag baked last) or `WORKER_IMAGE_TAG`. An order env that
 * names a tag from another family can no longer change what the box is.
 */

import { readFileSync } from "node:fs";

export const FAMILY_FILE = "/opt/ec/image-family";
export const TAG_FILE = "/opt/ec/image-tag";

export const IMAGE_FAMILIES = ["ai-image-video", "browser-editor", "vision", "transcribe"];

function readLine(path) {
	try {
		return readFileSync(path, "utf8").split("\n")[0].trim().toLowerCase();
	} catch {
		return "";
	}
}

export function parseImageFamily(raw) {
	const s = String(raw ?? "").trim().toLowerCase();
	return IMAGE_FAMILIES.includes(s) ? s : null;
}

export function familyFromTag(tag) {
	const t = String(tag ?? "").trim().toLowerCase();
	if (!t) return null;
	if (t.startsWith("browser-editor-vision")) return "vision";
	if (t.startsWith("browser-editor")) return "browser-editor";
	if (t.startsWith("transcribe")) return "transcribe";
	if (t === "clore" || t.startsWith("clore-sha-")) return "ai-image-video";
	if (t.startsWith("ai-image-video")) return "ai-image-video";
	if (t.startsWith("vision")) return "vision";
	return null;
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {{ familyFile?: string, tagFile?: string }} [files]
 */
export function detectImageTag(env = process.env, files = {}) {
	const baked = readLine(files.tagFile ?? TAG_FILE);
	if (baked) return baked;
	return String(env.WORKER_IMAGE_TAG ?? "").trim().toLowerCase();
}

/**
 * @param {Record<string, string | undefined>} [env]
 * @param {{ familyFile?: string, tagFile?: string }} [files]
 * @returns {"ai-image-video" | "browser-editor" | "vision" | "transcribe" | null}
 */
export function detectImageFamily(env = process.env, files = {}) {
	return (
		parseImageFamily(readLine(files.familyFile ?? FAMILY_FILE)) ??
		parseImageFamily(env.WORKER_IMAGE_FAMILY) ??
		familyFromTag(detectImageTag(env, files))
	);
}

/** Pure form for tests: family from already-read values. */
export function resolveImageFamily({ markerFamily, envFamily, tag }) {
	return parseImageFamily(markerFamily) ?? parseImageFamily(envFamily) ?? familyFromTag(tag);
}
