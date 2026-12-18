/**
 * An avatar as a zip a person can carry between the site, the Claude artifact
 * and the desktop app, signed in or not: its details and every picture and
 * video of it, as files.
 *
 *   avatar.json            this manifest
 *   images/<n>-<name>      its pictures (and 3D models)
 *   clips/<n>-<name>       its videos
 *
 * Each picture and video carries its Looks library tags (`look`: top, colours,
 * build, action, activity, location, pinned, when inspected), so an avatar
 * inspected in one place needs no inspecting in the next. Addresses of other
 * files (edited from, duplicate of) stay behind: they mean nothing elsewhere.
 *
 * Pure: read and written by packages/actioneditor-editor/services/avatar-zip.ts.
 * Anything the zip says is checked here before it is trusted: names never
 * reach outside their folder, and unknown values fall back.
 */

import { type AvatarMediaRef, parseMediaRefs } from "./types";

export const AVATAR_BUNDLE_FORMAT = "actioneditor.avatar";
export const AVATAR_BUNDLE_VERSION = 1;
export const AVATAR_BUNDLE_MANIFEST = "avatar.json";

export type AvatarBundleSubject = "ai" | "human";

export interface AvatarBundleMedia {
	/** Its path in the zip: images/… or clips/…. */
	path: string;
	name: string;
	type: string;
	/** Its Looks library tags, when it has any. */
	look?: AvatarLookTags;
}

/** The tags of a picture or video that mean the same wherever the avatar goes. */
export type AvatarLookTags = Pick<
	AvatarMediaRef,
	| "kind"
	| "top"
	| "topColor"
	| "bottom"
	| "bottomColor"
	| "build"
	| "buildRatio"
	| "origin"
	| "editCount"
	| "looksSkipped"
	| "activity"
	| "action"
	| "location"
	| "pinned"
	| "inspectedAt"
	| "contentHash"
>;

const LOOK_TAG_KEYS = [
	"kind",
	"top",
	"topColor",
	"bottom",
	"bottomColor",
	"build",
	"buildRatio",
	"origin",
	"editCount",
	"looksSkipped",
	"activity",
	"action",
	"location",
	"pinned",
	"inspectedAt",
	"contentHash",
] as const satisfies ReadonlyArray<keyof AvatarMediaRef>;

/**
 * A picture's or video's look tags, checked as an avatar's own are
 * (lib/avatar/types.ts), with everything that names another file left out.
 * Undefined when it has none.
 */
export function lookTagsOf(raw: unknown): AvatarLookTags | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const [ref] = parseMediaRefs([{ ...(raw as Record<string, unknown>), url: "x" }]);
	if (!ref) return undefined;
	const out: Record<string, unknown> = {};
	for (const key of LOOK_TAG_KEYS) if (ref[key] !== undefined) out[key] = ref[key];
	return Object.keys(out).length ? (out as AvatarLookTags) : undefined;
}

export interface AvatarBundleManifest {
	format: typeof AVATAR_BUNDLE_FORMAT;
	version: number;
	exportedAt?: string;
	name: string;
	subjectKind: AvatarBundleSubject;
	bio: string | null;
	interests: string | null;
	generationPrompts: string[];
	images: AvatarBundleMedia[];
	clips: AvatarBundleMedia[];
}

export class AvatarBundleError extends Error {}

const MEDIA_PATH = /^(images|clips)\/[A-Za-z0-9._ -]+$/;

/** A file name safe to put in a zip folder: no slashes, no dot-only names. */
export function avatarMediaFileName(index: number, name: string, type: string): string {
	const ext = /\.([A-Za-z0-9]{1,5})$/.exec(name)?.[1] ?? extForType(type);
	const base = name
		.replace(/\.[A-Za-z0-9]{1,5}$/, "")
		.replace(/[^A-Za-z0-9 _-]+/g, "")
		.trim()
		.replace(/\s+/g, "-")
		.slice(0, 50);
	return `${index + 1}-${base || "file"}${ext ? `.${ext.toLowerCase()}` : ""}`;
}

function extForType(type: string): string {
	const t = type.toLowerCase();
	if (t === "image/jpeg") return "jpg";
	if (t === "video/quicktime") return "mov";
	if (t === "model/gltf-binary") return "glb";
	const m = /^(?:image|video|audio)\/([a-z0-9]+)/.exec(t);
	return m ? m[1] : "";
}

/** A zip's name for the avatar: `<name>.avatar.actioneditor.zip`. */
export function avatarBundleZipName(name: string): string {
	const base = name.replace(/[^\w\s-]+/g, "").trim().replace(/\s+/g, "-").slice(0, 60) || "avatar";
	return `${base}.avatar.actioneditor.zip`;
}

function text(v: unknown): string | null {
	return typeof v === "string" && v.trim() ? v.trim() : null;
}

function media(list: unknown, folder: "images" | "clips"): AvatarBundleMedia[] {
	if (!Array.isArray(list)) return [];
	const out: AvatarBundleMedia[] = [];
	for (const raw of list) {
		if (!raw || typeof raw !== "object") continue;
		const m = raw as Record<string, unknown>;
		const path = typeof m.path === "string" ? m.path : "";
		if (!MEDIA_PATH.test(path) || !path.startsWith(`${folder}/`) || /\/\.\.?$/.test(path)) continue;
		const look = lookTagsOf(m.look);
		out.push({
			path,
			name: text(m.name) ?? path.slice(folder.length + 1),
			type: typeof m.type === "string" ? m.type : "",
			...(look ? { look } : {}),
		});
	}
	return out;
}

/** The manifest from `avatar.json`, or an error saying why it is not an avatar zip. */
export function readAvatarManifest(json: string | null): AvatarBundleManifest {
	if (!json) throw new AvatarBundleError("That zip has no avatar in it (avatar.json is missing).");
	let m: Record<string, unknown>;
	try {
		m = JSON.parse(json) as Record<string, unknown>;
	} catch {
		throw new AvatarBundleError("That zip's avatar.json could not be read.");
	}
	if (!m || m.format !== AVATAR_BUNDLE_FORMAT) throw new AvatarBundleError("That zip is not an avatar from Action Editor.");
	const version = typeof m.version === "number" ? m.version : 0;
	if (version > AVATAR_BUNDLE_VERSION) throw new AvatarBundleError("That avatar was made by a newer Action Editor. Reload to update, then try again.");
	return {
		format: AVATAR_BUNDLE_FORMAT,
		version,
		...(typeof m.exportedAt === "string" ? { exportedAt: m.exportedAt } : {}),
		name: text(m.name)?.slice(0, 120) ?? "Avatar",
		subjectKind: m.subjectKind === "human" ? "human" : "ai",
		bio: text(m.bio),
		interests: text(m.interests),
		generationPrompts: Array.isArray(m.generationPrompts)
			? m.generationPrompts.filter((p): p is string => typeof p === "string" && p.trim() !== "").slice(0, 50)
			: [],
		images: media(m.images, "images"),
		clips: media(m.clips, "clips"),
	};
}
