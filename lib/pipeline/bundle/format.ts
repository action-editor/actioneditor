/**
 * A whole pipeline as one zip: its settings, each source file as the same
 * bundle "Export data" makes for one file (lib/source/bundle/format.ts, in a
 * folder of its own, with the video when it fits), and the templates its
 * groups use. Downloaded from an account or from this browser, it can be
 * opened on another computer, kept as a backup, or uploaded to an account.
 *
 *   pipeline.json                  the manifest below
 *   files/<n>/manifest.json …      one source bundle per file
 *   files/<n>/media/<name>         the video, when included
 *   templates/<n>/template.json    { id, name, edit }
 *   templates/<n>/media/<blobId>   a `local://` blob the edit names
 *   posts/<n>/<name>.mp4           a To review video (its copy and status are in the manifest)
 *   brand/<n>/image                the brand guide's logo or watermark
 *
 * Pure: no DOM, no zip library, no server. Moving a pipeline to an account
 * (packages/actioneditor-editor/services/pipeline-transfer.ts) uses the remapping
 * here without a zip at all.
 */

import type { FootageGap } from "@/lib/clip/timing";
import { LOCAL_MEDIA_SCHEME } from "@/lib/editor/session";
import { readFootageGaps } from "@/lib/render/gate";

export const PIPELINE_BUNDLE_FORMAT = "actioneditor.pipeline-bundle";
export const PIPELINE_BUNDLE_VERSION = 1;
export const PIPELINE_BUNDLE_MANIFEST = "pipeline.json";
/** Ends a pipeline bundle's file name, before `.zip`. */
export const PIPELINE_BUNDLE_SUFFIX = ".pipeline.actioneditor";

export class PipelineBundleError extends Error {}

/** A file the pipeline uses, as the manifest lists it. */
export interface PipelineBundleFile {
	/** Its folder in the zip, ending in "/". */
	dir: string;
	/** Its key in `generationSettings.selectedFiles`. */
	key: string;
	/** Its value there: provider, fileId, sourceId, name, url… */
	selected: Record<string, unknown>;
	/** The video is in the folder. */
	media: boolean;
	/** Why the video was left out, when it was. */
	mediaLeftOut?: string;
	/** The `local://` blobs that are this video: a template clipped from it names one. */
	mediaIds?: string[];
}

export interface PipelineBundleTemplate {
	dir: string;
	id: string;
	name: string;
	/** The `local://` blobs in the folder, with their kind and name. */
	blobs: Array<{ id: string; type: string; name?: string }>;
}

/** A video made by the pipeline and waiting in Publish → To review (services/local-posts.ts). */
export interface PipelineBundlePost {
	dir: string;
	/** The MP4's name in its folder; absent when the video was left out. */
	video?: string;
	/** Why the video was left out, when it was. */
	videoLeftOut?: string;
	title: string;
	description: string;
	hashtags: string[];
	status: PipelineBundlePostStatus;
	groupId?: string;
	/** The template that made it: one of `templates[].id`, remapped on import. */
	templateId?: string;
	ratioId?: string;
	durationSec?: number;
	width?: number;
	height?: number;
	/** Where the video has no footage. */
	footageGaps?: FootageGap[];
	createdAt: number;
}

export type PipelineBundlePostStatus = "review" | "approved" | "rejected";

/** A brand guide image: the file in the zip, and the address the guide names it by. */
export interface PipelineBundleBrandImage {
	/** Its path in the zip. */
	path: string;
	/** As `generationSettings.brandGuide` names it: `local://<id>` or a web address. */
	url: string;
	name?: string;
	type: string;
}

export interface PipelineBundleManifest {
	format: typeof PIPELINE_BUNDLE_FORMAT;
	version: number;
	exportedAt: string;
	name: string;
	generationSettings: Record<string, unknown>;
	files: PipelineBundleFile[];
	templates: PipelineBundleTemplate[];
	/** Absent in zips made before posts travelled. */
	posts: PipelineBundlePost[];
	/** Absent in zips made before brand images travelled. */
	brandImages: PipelineBundleBrandImage[];
}

export const fileDir = (index: number): string => `files/${index + 1}/`;
export const templateDir = (index: number): string => `templates/${index + 1}/`;
export const postDir = (index: number): string => `posts/${index + 1}/`;
export const brandImagePath = (index: number): string => `brand/${index + 1}/image`;
export const TEMPLATE_JSON = "template.json";

export function pipelineBundleZipName(name: string): string {
	const base =
		Array.from(name.trim() || "pipeline", (ch) => (ch.charCodeAt(0) < 32 || /[\\/:*?"<>|]/.test(ch) ? "-" : ch))
			.join("")
			.slice(0, 80) || "pipeline";
	return `${base}${PIPELINE_BUNDLE_SUFFIX}.zip`;
}

export function readPipelineManifest(text: string | null | undefined): PipelineBundleManifest {
	let raw: unknown;
	try {
		raw = JSON.parse(text ?? "");
	} catch {
		throw new PipelineBundleError("This zip is not a pipeline exported from this editor.");
	}
	const m = raw as Partial<PipelineBundleManifest> | null;
	if (!m || m.format !== PIPELINE_BUNDLE_FORMAT) {
		throw new PipelineBundleError("This zip is not a pipeline exported from this editor.");
	}
	if (typeof m.version !== "number" || m.version > PIPELINE_BUNDLE_VERSION) {
		throw new PipelineBundleError("This pipeline was exported by a newer version of the editor. Reload and try again.");
	}
	return {
		format: PIPELINE_BUNDLE_FORMAT,
		version: m.version,
		exportedAt: typeof m.exportedAt === "string" ? m.exportedAt : "",
		name: typeof m.name === "string" && m.name.trim() ? m.name : "Imported pipeline",
		generationSettings:
			m.generationSettings && typeof m.generationSettings === "object" ? (m.generationSettings as Record<string, unknown>) : {},
		files: Array.isArray(m.files) ? m.files.filter((f) => f && typeof f.dir === "string" && typeof f.key === "string") : [],
		templates: Array.isArray(m.templates) ? m.templates.filter((t) => t && typeof t.dir === "string" && typeof t.id === "string") : [],
		posts: Array.isArray(m.posts) ? m.posts.map(readBundlePost).filter((p): p is PipelineBundlePost => p !== null) : [],
		brandImages: Array.isArray(m.brandImages)
			? m.brandImages.filter(
					(b): b is PipelineBundleBrandImage =>
						!!b && typeof b.url === "string" && typeof b.path === "string" && /^brand\/\d+\/image$/.test(b.path),
				)
			: [],
	};
}

const BRAND_IMAGE_KEYS = ["logo", "watermark"] as const;

/** The addresses of the brand guide's logo and watermark in the settings, once each. */
export function brandImageUrlsIn(settings: Record<string, unknown>): string[] {
	const guide = settings.brandGuide as Record<string, unknown> | null | undefined;
	if (!guide || typeof guide !== "object") return [];
	const urls = new Set<string>();
	for (const key of BRAND_IMAGE_KEYS) {
		const url = (guide[key] as { url?: unknown } | null | undefined)?.url;
		if (typeof url === "string" && url.trim()) urls.add(url);
	}
	return [...urls];
}

/** The settings with the brand guide's logo and watermark moved to their new addresses; others stay. */
export function rewriteBrandImageUrls(settings: Record<string, unknown>, urls: ReadonlyMap<string, string>): Record<string, unknown> {
	const guide = settings.brandGuide as Record<string, unknown> | null | undefined;
	if (!urls.size || !guide || typeof guide !== "object") return settings;
	const next: Record<string, unknown> = { ...guide };
	for (const key of BRAND_IMAGE_KEYS) {
		const asset = guide[key] as { url?: unknown } | null | undefined;
		const to = asset && typeof asset.url === "string" ? urls.get(asset.url) : undefined;
		if (asset && to) next[key] = { ...asset, url: to };
	}
	return { ...settings, brandGuide: next };
}

const POST_STATUSES: readonly PipelineBundlePostStatus[] = ["review", "approved", "rejected"];
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v : undefined);

/** One post from a manifest, or null when it is not one. Unknown fields are dropped. */
function readBundlePost(raw: unknown): PipelineBundlePost | null {
	const p = raw as Record<string, unknown> | null;
	if (!p || typeof p !== "object" || typeof p.dir !== "string") return null;
	const video = str(p.video);
	// The video's name is a file in its own folder, never a path out of it.
	if (video && /[\\/]|^\.\.?$/.test(video)) return null;
	return {
		dir: p.dir,
		...(video ? { video } : {}),
		...(str(p.videoLeftOut) ? { videoLeftOut: str(p.videoLeftOut) } : {}),
		title: typeof p.title === "string" ? p.title : "",
		description: typeof p.description === "string" ? p.description : "",
		hashtags: Array.isArray(p.hashtags) ? p.hashtags.filter((h): h is string => typeof h === "string") : [],
		status: POST_STATUSES.includes(p.status as PipelineBundlePostStatus) ? (p.status as PipelineBundlePostStatus) : "review",
		...(str(p.groupId) ? { groupId: str(p.groupId) } : {}),
		...(str(p.templateId) ? { templateId: str(p.templateId) } : {}),
		...(str(p.ratioId) ? { ratioId: str(p.ratioId) } : {}),
		...(num(p.durationSec) ? { durationSec: num(p.durationSec) } : {}),
		...(num(p.width) ? { width: num(p.width) } : {}),
		...(num(p.height) ? { height: num(p.height) } : {}),
		...(readFootageGaps(p.footageGaps).length ? { footageGaps: readFootageGaps(p.footageGaps) } : {}),
		createdAt: num(p.createdAt) ?? 0,
	};
}

/**
 * The settings with each moved file and template under its new id. A file
 * mapped to null is dropped (it did not come across); one not in the map
 * stays as it was. Template slots not in the map stay too.
 */
export function remapPipelineSettings(
	settings: Record<string, unknown>,
	files: ReadonlyMap<string, { key: string; value: Record<string, unknown> } | null>,
	templates: ReadonlyMap<string, string>,
): Record<string, unknown> {
	const next: Record<string, unknown> = { ...settings };
	const selected = settings.selectedFiles;
	if (selected && typeof selected === "object") {
		const out: Record<string, unknown> = {};
		for (const [key, value] of Object.entries(selected as Record<string, unknown>)) {
			if (!files.has(key)) {
				out[key] = value;
				continue;
			}
			const moved = files.get(key);
			if (moved) out[moved.key] = moved.value;
		}
		next.selectedFiles = out;
	}
	const bulk = settings.bulkGenerate as { groups?: unknown } | undefined;
	if (bulk && typeof bulk === "object" && Array.isArray(bulk.groups)) {
		next.bulkGenerate = {
			...bulk,
			groups: (bulk.groups as Array<Record<string, unknown>>).map((group) => {
				const byRatio = group?.templatesByRatio;
				if (!byRatio || typeof byRatio !== "object") return group;
				const mapped: Record<string, string> = {};
				for (const [ratio, id] of Object.entries(byRatio as Record<string, string>)) {
					mapped[ratio] = (id && templates.get(id)) || id;
				}
				return { ...group, templatesByRatio: mapped };
			}),
		};
	}
	return next;
}

/** Every template id a group slot names, once each, in order. */
export function templateIdsIn(settings: Record<string, unknown>): string[] {
	const groups = (settings.bulkGenerate as { groups?: unknown } | undefined)?.groups;
	if (!Array.isArray(groups)) return [];
	const ids = new Set<string>();
	for (const group of groups as Array<{ templatesByRatio?: Record<string, string> }>) {
		for (const id of Object.values(group?.templatesByRatio ?? {})) if (typeof id === "string" && id.trim()) ids.add(id);
	}
	return [...ids];
}

const LOCAL_SRC = new RegExp(`${LOCAL_MEDIA_SCHEME.replace(/[/]/g, "\\/")}([A-Za-z0-9_-]+)`, "g");

/** Every blob a `local://` src names in an edit, once each. */
export function localBlobIdsIn(edit: unknown): string[] {
	return [...new Set([...JSON.stringify(edit ?? null).matchAll(LOCAL_SRC)].map((m) => m[1]))];
}

/** The edit with each `local://<id>` that has a URL in the map replaced by it. */
export function rewriteLocalSrcs<T>(edit: T, urls: ReadonlyMap<string, string>): T {
	const text = JSON.stringify(edit).replace(LOCAL_SRC, (whole, id: string) => {
		const url = urls.get(id);
		return url ? JSON.stringify(url).slice(1, -1) : whole;
	});
	return JSON.parse(text) as T;
}
