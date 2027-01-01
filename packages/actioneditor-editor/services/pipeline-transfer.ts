"use client";

/**
 * Carry a whole pipeline between this browser, a zip and an account: its
 * settings, its source files with their transcripts and vision indexes, and
 * the templates its groups use.
 *
 * Three readers make the same snapshot (a pipeline saved on this device, an
 * account's pipeline, a pipeline zip) and three writers take it (a zip to
 * download, a new pipeline on this device, a new pipeline in the account).
 * Moving a device pipeline into an account is the device reader and the
 * account writer, with no zip in between.
 *
 * Into an account, each video goes to My Files straight from the browser
 * (uploadToSource), and its data goes to storage as JSON and is written by
 * /api/pipeline-import, so neither is a request body. A template's `local://`
 * media is its source video when it was clipped from one, which is then the
 * uploaded copy; anything else is uploaded on its own.
 *
 * The zip format is lib/pipeline/bundle/format.ts; each file inside is the
 * one-file bundle of lib/source/bundle/format.ts.
 *
 * A pipeline saved on a device also carries its Publish → To review videos
 * (services/local-posts.ts): each MP4 with its title, description, hashtags
 * and status, so a pipeline part-way through review moves between the site,
 * the Claude artifact and the desktop app. Into a device they go back to To
 * review; into an account, to its review queue (send-post-to-account.ts). An
 * account pipeline's own review queue lives on our server and does not travel.
 *
 * The brand guide's logo and watermark travel as image files, whoever's
 * pipeline it is: into a device they are kept in the browser
 * (services/local-brand-media.ts), so they show in the Claude artifact, which
 * can load no image from another site; into an account they are uploaded.
 */

import type { FootageGap } from "@/lib/clip/timing";
import { isLocalTemplateId } from "@/lib/editor/session";
import {
	brandImagePath,
	brandImageUrlsIn,
	fileDir,
	localBlobIdsIn,
	PIPELINE_BUNDLE_FORMAT,
	PIPELINE_BUNDLE_MANIFEST,
	PIPELINE_BUNDLE_VERSION,
	type PipelineBundleBrandImage,
	type PipelineBundleFile,
	PipelineBundleError,
	type PipelineBundleManifest,
	type PipelineBundlePost,
	type PipelineBundlePostStatus,
	type PipelineBundleTemplate,
	pipelineBundleZipName,
	postDir,
	readPipelineManifest,
	remapPipelineSettings,
	rewriteBrandImageUrls,
	rewriteLocalSrcs,
	TEMPLATE_JSON,
	templateDir,
	templateIdsIn,
} from "@/lib/pipeline/bundle/format";
import type { FileImportPayload } from "@/lib/pipeline/bundle/file-import";
import { normalizeSelectedFileSource, SHARED_STORAGE_SOURCE_ID } from "@/lib/pipeline/selected-files";
import { sampledFingerprint } from "@/lib/source/bundle/fingerprint";
import {
	emptyWebSources,
	hasWebSources,
	readWebSources,
	WEB_SOURCES_JSON,
	type WebSourcesTransfer,
	webIdMapsFrom,
	webSelectionMap,
	webSourceOf,
} from "@/lib/pipeline/bundle/web-sources";
import {
	BUNDLE_PATHS,
	type BundleData,
	type BundleEntries,
	buildBundleEntries,
	bundleDataPaths,
	matchBundleFile,
	readBundleEntries,
	readBundleManifest,
} from "@/lib/source/bundle/format";

/** A zip is built in memory: videos go in while the whole stays under this. */
export const PIPELINE_ZIP_MEDIA_MAX_BYTES = 2 * 1024 * 1024 * 1024;
const ONE_FILE_MAX_BYTES = 1024 * 1024 * 1024;

export interface TransferFile {
	/** Its key in the settings' selectedFiles. */
	key: string;
	selected: Record<string, unknown>;
	name: string;
	type: string;
	size: number;
	/** Its transcript, vision index, cards and ideas; null when only the selection travels. */
	data: BundleData | null;
	/** The video's bytes, when they can be read. */
	media: () => Promise<Blob | null>;
	/** The `local://` blobs on this device that are this video (templates clipped from it). */
	mediaIds: string[];
	/** Already a file in an account: an account keeps it as it is. */
	inAccount: boolean;
	/** Why the video did not come with it, when it did not. */
	mediaLeftOut?: string;
}

export interface TransferTemplate {
	id: string;
	name: string;
	edit: Record<string, unknown>;
	blobs: Array<{ id: string; type: string; name?: string }>;
	blob: (blobId: string) => Promise<Blob | null>;
}

/** A To review video and its copy. */
export interface TransferPost {
	title: string;
	description: string;
	hashtags: string[];
	status: PipelineBundlePostStatus;
	groupId?: string;
	templateId?: string;
	ratioId?: string;
	durationSec?: number;
	width?: number;
	height?: number;
	footageGaps?: FootageGap[];
	createdAt: number;
	/** The MP4, when it can be read. */
	video: () => Promise<Blob | null>;
	/** Why the video did not come with it, when it did not. */
	videoLeftOut?: string;
}

export interface PipelineSnapshot {
	name: string;
	settings: Record<string, unknown>;
	files: TransferFile[];
	templates: TransferTemplate[];
	/** Its Publish → To review videos: a pipeline saved on a device only. */
	posts: TransferPost[];
	/** Its RSS feeds (every item they kept) and websites (every page). Their ticked items travel with them. */
	web: WebSourcesTransfer;
	/** The brand guide's logo and watermark, by the address the settings name them by. */
	brandImages: TransferBrandImage[];
}

export interface TransferBrandImage {
	/** As `settings.brandGuide` names it: `local://<id>` or a web address. */
	url: string;
	name?: string;
	image: () => Promise<Blob | null>;
}

/**
 * The brand guide's images, read when packed: a `local://` one from this
 * browser, a web one by fetching it (our storage answers any origin; one
 * that cannot be fetched stays a web address in the zip).
 */
function brandImagesOf(settings: Record<string, unknown>): TransferBrandImage[] {
	const guide = (settings.brandGuide ?? {}) as Record<string, { url?: unknown; name?: unknown } | undefined>;
	return brandImageUrlsIn(settings).map((url) => {
		const named = [guide.logo, guide.watermark].find((a) => a?.url === url)?.name;
		return {
			url,
			...(typeof named === "string" && named ? { name: named } : {}),
			image: async () => {
				if (url.startsWith("local://")) return import("./local-brand-media").then((m) => m.loadBrandImage(url));
				const res = await fetch(url).catch(() => null);
				return res?.ok ? res.blob().catch(() => null) : null;
			},
		};
	});
}

export type TransferStep = (message: string) => void;

export interface TransferResult {
	pipelineId: string;
	/** Sentences for the person: what did not come across, and why. */
	notes: string[];
}

type SelectedValue = Record<string, unknown> & { provider?: string; fileId?: string; sourceId?: string; name?: string; url?: string; contentType?: string };

/** The ticked files, less feed items and web pages: those travel with their feed or site (snapshot.web). */
const selectedFilesOf = (settings: Record<string, unknown>): Array<[string, SelectedValue]> => {
	const raw = settings.selectedFiles;
	return raw && typeof raw === "object"
		? (Object.entries(raw as Record<string, SelectedValue>).filter(([, v]) => !!v && typeof v === "object" && !webSourceOf(v.sourceId)) as Array<[string, SelectedValue]>)
		: [];
};

/** The old → new key of each ticked feed item and page, once the feeds and sites have new ids. */
const webTicks = (settings: Record<string, unknown>, ids: Parameters<typeof webIdMapsFrom>[0]) => webSelectionMap(settings, webIdMapsFrom(ids));

/* ------------------------------------------------------------------ */
/*  Readers                                                            */
/* ------------------------------------------------------------------ */

async function deviceTemplate(id: string): Promise<TransferTemplate | null> {
	const [{ readLocalTemplate }, { loadMediaBlob }] = await Promise.all([import("./local-projects"), import("./media-storage")]);
	const row = await readLocalTemplate(id);
	if (!row) return null;
	const media = new Map((row.media ?? []).map((m) => [m.blobId, m]));
	const blobs = [];
	for (const blobId of localBlobIdsIn(row.edit)) {
		const blob = await loadMediaBlob(blobId).catch(() => null);
		blobs.push({ id: blobId, type: blob?.type || "", ...(media.get(blobId)?.name ? { name: media.get(blobId)?.name } : {}) });
	}
	return { id: row.id, name: row.name, edit: row.edit, blobs, blob: (blobId) => loadMediaBlob(blobId).catch(() => null) };
}

/** A pipeline saved in this browser, with its files on This computer and its templates saved here. */
export async function readDevicePipeline(pipelineId: string, step?: TransferStep): Promise<PipelineSnapshot> {
	const [{ readLocalPipeline }, sources, { localBundleData }] = await Promise.all([
		import("./local-pipelines"),
		import("./local-sources"),
		import("./local-source-bundle"),
	]);
	const row = await readLocalPipeline(pipelineId);
	if (!row) throw new PipelineBundleError("That pipeline is no longer saved in this browser.");
	const settings = row.generation_settings ?? {};
	const files: TransferFile[] = [];
	for (const [key, value] of selectedFilesOf(settings)) {
		if (value.provider === "Local" && value.fileId) {
			step?.(`Reading ${value.name ?? "a file"}`);
			const record = await sources.readLocalSourceWithVectors(value.fileId);
			if (!record) {
				files.push({ key, selected: value, name: String(value.name ?? key), type: "", size: 0, data: null, media: async () => null, mediaIds: [], inAccount: false, mediaLeftOut: "it is no longer on This computer" });
				continue;
			}
			const fileId = value.fileId;
			files.push({
				key,
				selected: value,
				name: record.name,
				type: record.type,
				size: record.size,
				data: localBundleData(record),
				media: () => sources.getLocalFile(fileId).catch(() => null),
				mediaIds: record.mediaIds ?? [],
				inAccount: false,
			});
			continue;
		}
		files.push({
			key,
			selected: value,
			name: String(value.name ?? key),
			type: String(value.contentType ?? ""),
			size: 0,
			data: null,
			media: async () => null,
			mediaIds: [],
			inAccount: true,
		});
	}
	const templates: TransferTemplate[] = [];
	for (const id of templateIdsIn(settings).filter(isLocalTemplateId)) {
		const t = await deviceTemplate(id);
		if (t) templates.push(t);
	}
	step?.("Reading feeds and websites");
	const { readLocalWebSources } = await import("./local-web-sources");
	const web = await readLocalWebSources(pipelineId).catch(() => emptyWebSources());
	step?.("Reading videos to review");
	const posts = await devicePosts(pipelineId);
	return { name: row.name, settings, files, templates, posts, web, brandImages: brandImagesOf(settings) };
}

/** The pipeline's To review videos on this device, oldest first, so an import keeps their order. */
async function devicePosts(pipelineId: string): Promise<TransferPost[]> {
	const { listLocalPosts } = await import("./local-posts");
	const rows = await listLocalPosts(pipelineId).catch(() => []);
	return rows
		.slice()
		.sort((a, b) => a.createdAt - b.createdAt)
		.map((p) => ({
			title: p.title,
			description: p.description,
			hashtags: p.hashtags ?? [],
			status: p.status,
			...(p.groupId ? { groupId: p.groupId } : {}),
			...(p.templateId ? { templateId: p.templateId } : {}),
			...(p.ratioId ? { ratioId: p.ratioId } : {}),
			...(p.durationSec ? { durationSec: p.durationSec } : {}),
			...(p.width ? { width: p.width } : {}),
			...(p.height ? { height: p.height } : {}),
			...(p.footageGaps?.length ? { footageGaps: p.footageGaps } : {}),
			createdAt: p.createdAt,
			video: async () => {
				if (p.video) return p.video;
				if (!p.videoUrl) return null;
				// A file in the desktop app's To review folder, or an account pipeline's hosted copy.
				const r = await fetch(p.videoUrl).catch(() => null);
				if (!r?.ok) return null;
				const blob = await r.blob();
				return blob.type ? blob : blob.slice(0, blob.size, "video/mp4");
			},
			...(p.video || p.videoUrl ? {} : { videoLeftOut: "it has no video file any more" }),
		}));
}

/** One of the account's pipelines: each file's saved data read back, each template's edit. */
export async function readAccountPipeline(pipelineId: string, step?: TransferStep): Promise<PipelineSnapshot> {
	const res = await fetch("/api/pipeline-configs", { credentials: "include" });
	if (!res.ok) throw new PipelineBundleError("Your pipelines could not be read. Try again in a moment.");
	const body = (await res.json()) as { configs?: Array<{ id: string; name?: string; generation_settings?: Record<string, unknown> }> };
	const config = (body.configs ?? []).find((c) => c.id === pipelineId);
	if (!config) throw new PipelineBundleError("That pipeline could not be found.");
	const settings = config.generation_settings ?? {};
	const [{ readCloudFileSections }, { cloudBundleData }] = await Promise.all([
		import("./cloud-source-bundle"),
		import("@/lib/source/export/cloud-bundle"),
	]);
	const files: TransferFile[] = [];
	for (const [key, value] of selectedFilesOf(settings)) {
		const provider = String(value.provider ?? "");
		const fileId = String(value.fileId ?? "");
		const name = String(value.name ?? fileId);
		const url = typeof value.url === "string" ? value.url : "";
		if (!provider || !fileId || provider === "Local") {
			files.push({ key, selected: value, name, type: "", size: 0, data: null, media: async () => null, mediaIds: [], inAccount: true });
			continue;
		}
		step?.(`Reading ${name}`);
		let data: BundleData | null = null;
		try {
			const sections = await readCloudFileSections({ provider, fileId, sourceId: value.sourceId, name, url });
			data = cloudBundleData(sections, { name });
		} catch {
			data = null;
		}
		files.push({
			key,
			selected: value,
			name,
			type: String(value.contentType ?? data?.file.type ?? ""),
			size: data?.file.size ?? 0,
			data,
			media: async () => {
				if (!url) return null;
				const r = await fetch(url).catch(() => null);
				return r?.ok ? r.blob() : null;
			},
			mediaIds: [],
			inAccount: true,
			...(url ? {} : { mediaLeftOut: "it has no address to download it from" }),
		});
	}
	const { buildEditorApiContext } = await import("../editor/generate/controls");
	const ctx = buildEditorApiContext();
	const q = ctx.templatesApiQuery ? `?${ctx.templatesApiQuery}` : "";
	const templates: TransferTemplate[] = [];
	for (const id of templateIdsIn(settings)) {
		if (isLocalTemplateId(id)) {
			const t = await deviceTemplate(id);
			if (t) templates.push(t);
			continue;
		}
		step?.("Reading templates");
		const r = await fetch(`${ctx.templatesApiBase}/${id}${q}`, { credentials: "include" }).catch(() => null);
		if (!r?.ok) continue;
		const t = (await r.json().catch(() => null)) as { name?: string; edit?: Record<string, unknown> } | null;
		if (t?.edit) templates.push({ id, name: t.name || "Template", edit: t.edit, blobs: [], blob: async () => null });
	}
	step?.("Reading feeds and websites");
	// An account pipeline's review queue is on our server, not in this browser.
	return {
		name: config.name || "Pipeline",
		settings,
		files,
		templates,
		posts: [],
		web: await accountWebSources(pipelineId),
		brandImages: brandImagesOf(settings),
	};
}

/** An account pipeline's feeds and websites, exported to storage by the server and read from there. */
async function accountWebSources(pipelineId: string): Promise<WebSourcesTransfer> {
	const res = await fetch("/api/pipeline-import", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ exportWebSources: pipelineId }),
	}).catch(() => null);
	if (!res?.ok) throw new PipelineBundleError("The pipeline's feeds and websites could not be read. Try again in a moment.");
	const body = (await res.json()) as { url?: string; path?: string; empty?: boolean };
	if (body.empty || !body.url) return emptyWebSources();
	try {
		const got = await fetch(body.url);
		if (!got.ok) throw new PipelineBundleError("The pipeline's feeds and websites could not be read.");
		return readWebSources(await got.json());
	} finally {
		if (body.path) {
			void fetch("/api/pipeline-import", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ removeStaged: body.path }),
			}).catch(() => {});
		}
	}
}

/** A pipeline zip, read in memory. */
export async function readPipelineZip(zipFile: Blob): Promise<PipelineSnapshot> {
	const { default: JSZip } = await import("jszip");
	let zip: InstanceType<typeof JSZip>;
	try {
		zip = await JSZip.loadAsync(zipFile);
	} catch {
		throw new PipelineBundleError("That is not a zip this editor can open.");
	}
	const entry = zip.file(PIPELINE_BUNDLE_MANIFEST);
	const manifest = readPipelineManifest(entry ? await entry.async("string") : null);
	const files: TransferFile[] = [];
	for (const f of manifest.files) {
		const value = f.selected as SelectedValue;
		const fileManifestEntry = zip.file(`${f.dir}${BUNDLE_PATHS.manifest}`);
		let data: BundleData | null = null;
		let mediaPath: string | null = null;
		if (fileManifestEntry) {
			const fileManifest = readBundleManifest(await fileManifestEntry.async("string"));
			const entries: BundleEntries = { [BUNDLE_PATHS.manifest]: JSON.stringify(fileManifest) };
			for (const path of bundleDataPaths()) {
				const e = zip.file(`${f.dir}${path}`);
				if (e) entries[path] = path.endsWith(".f32") ? await e.async("uint8array") : await e.async("string");
			}
			data = { ...readBundleEntries(entries).data, file: fileManifest.file };
			mediaPath = fileManifest.media ? `${f.dir}${fileManifest.media}` : null;
		}
		const mediaEntry = mediaPath ? zip.file(mediaPath) : null;
		files.push({
			key: f.key,
			selected: f.selected,
			name: data?.file.name ?? String(value.name ?? f.key),
			type: data?.file.type ?? String(value.contentType ?? ""),
			size: data?.file.size ?? 0,
			data,
			media: async () => (mediaEntry ? mediaEntry.async("blob") : null),
			mediaIds: Array.isArray(f.mediaIds) ? f.mediaIds.filter((id) => typeof id === "string") : [],
			inAccount: !mediaEntry && value.provider !== "Local",
			...(f.mediaLeftOut ? { mediaLeftOut: f.mediaLeftOut } : {}),
		});
	}
	const templates: TransferTemplate[] = [];
	for (const t of manifest.templates) {
		const e = zip.file(`${t.dir}${TEMPLATE_JSON}`);
		const parsed = e ? ((JSON.parse(await e.async("string")) as { edit?: Record<string, unknown> }) ?? null) : null;
		if (!parsed?.edit) continue;
		templates.push({
			id: t.id,
			name: t.name,
			edit: parsed.edit,
			blobs: t.blobs ?? [],
			blob: async (blobId) => {
				const b = zip.file(`${t.dir}media/${blobId}`);
				if (!b) return null;
				const type = t.blobs?.find((x) => x.id === blobId)?.type || "";
				return new Blob([await b.async("arraybuffer")], { type });
			},
		});
	}
	const posts: TransferPost[] = manifest.posts.map((p) => {
		const entry = p.video ? zip.file(`${p.dir}${p.video}`) : null;
		const { dir: _dir, video: _video, videoLeftOut, ...copy } = p;
		return {
			...copy,
			video: async () => (entry ? new Blob([await entry.async("arraybuffer")], { type: "video/mp4" }) : null),
			...(entry ? {} : { videoLeftOut: videoLeftOut ?? "the video is not in the zip" }),
		};
	});
	const webEntry = zip.file(WEB_SOURCES_JSON);
	const web = webEntry ? readWebSources(JSON.parse(await webEntry.async("string"))) : emptyWebSources();
	const brandImages: TransferBrandImage[] = manifest.brandImages.map((b) => {
		const entry = zip.file(b.path);
		return {
			url: b.url,
			...(b.name ? { name: b.name } : {}),
			image: async () => (entry ? new Blob([await entry.async("arraybuffer")], { type: b.type || "" }) : null),
		};
	});
	return { name: manifest.name, settings: manifest.generationSettings, files, templates, posts, web, brandImages };
}

/* ------------------------------------------------------------------ */
/*  Writers                                                            */
/* ------------------------------------------------------------------ */

/** The snapshot as a zip. Videos go in while the whole stays under PIPELINE_ZIP_MEDIA_MAX_BYTES. */
export async function writePipelineZip(
	snapshot: PipelineSnapshot,
	opts: { includeMedia?: boolean; step?: TransferStep } = {},
): Promise<{ blob: Blob; fileName: string; notes: string[] }> {
	const { default: JSZip } = await import("jszip");
	const zip = new JSZip();
	const notes: string[] = [];
	const files: PipelineBundleFile[] = [];
	let mediaBytes = 0;
	for (const [i, f] of snapshot.files.entries()) {
		const dir = fileDir(i);
		let media: Blob | null = null;
		let leftOut = f.mediaLeftOut;
		// Every video that can be read goes in, an account's too: the zip is a copy that stands alone.
		const wantsMedia = opts.includeMedia !== false && (!f.inAccount || !!f.data);
		if (wantsMedia || f.data) {
			opts.step?.(`Packing ${f.name}`);
			const blob = await f.media();
			if (blob && f.data) f.data.file.fingerprint = f.data.file.fingerprint ?? (await sampledFingerprint(blob).catch(() => null));
			if (wantsMedia && blob) {
				if (blob.size > ONE_FILE_MAX_BYTES || mediaBytes + blob.size > PIPELINE_ZIP_MEDIA_MAX_BYTES) {
					leftOut = "it is too large to put in a zip made in the browser; copy the video itself";
				} else {
					media = blob;
					mediaBytes += blob.size;
				}
			} else if (wantsMedia && !leftOut) {
				leftOut = "it could not be read from this computer";
			}
		}
		if (f.data) {
			const built = buildBundleEntries(f.data, { includeMedia: !!media });
			for (const [path, entry] of Object.entries(built.entries)) zip.file(`${dir}${path}`, entry, { compression: "DEFLATE" });
			if (built.mediaPath && media) zip.file(`${dir}${built.mediaPath}`, media, { compression: "STORE" });
		}
		if (leftOut && wantsMedia) notes.push(`${f.name}: the video is not in the zip, because ${leftOut}.`);
		files.push({
			dir,
			key: f.key,
			selected: f.selected,
			media: !!media,
			...(leftOut && wantsMedia ? { mediaLeftOut: leftOut } : {}),
			...(f.mediaIds.length ? { mediaIds: f.mediaIds } : {}),
		});
	}
	const templates: PipelineBundleTemplate[] = [];
	for (const [i, t] of snapshot.templates.entries()) {
		const dir = templateDir(i);
		zip.file(`${dir}${TEMPLATE_JSON}`, JSON.stringify({ id: t.id, name: t.name, edit: t.edit }), { compression: "DEFLATE" });
		const blobs = [];
		for (const b of t.blobs) {
			// A clip's media is its source video, which is already in the zip under its file.
			if (snapshot.files.some((f) => f.mediaIds.includes(b.id))) {
				blobs.push(b);
				continue;
			}
			const blob = await t.blob(b.id);
			if (!blob) continue;
			zip.file(`${dir}media/${b.id}`, blob, { compression: "STORE" });
			blobs.push({ ...b, type: blob.type || b.type });
		}
		templates.push({ dir, id: t.id, name: t.name, blobs });
	}
	const posts: PipelineBundlePost[] = [];
	if (snapshot.posts.length) {
		const { postFileName } = await import("./local-posts");
		for (const [i, p] of snapshot.posts.entries()) {
			const dir = postDir(i);
			const { video: readVideo, videoLeftOut: _left, ...copy } = p;
			let leftOut = p.videoLeftOut;
			let video: string | undefined;
			if (opts.includeMedia !== false) {
				opts.step?.(`Packing ${p.title || "a video to review"}`);
				const blob = leftOut ? null : await readVideo().catch(() => null);
				if (blob) {
					if (blob.size > ONE_FILE_MAX_BYTES || mediaBytes + blob.size > PIPELINE_ZIP_MEDIA_MAX_BYTES) {
						leftOut = "it is too large to put in a zip made in the browser; download the video itself";
					} else {
						video = postFileName(p);
						zip.file(`${dir}${video}`, blob, { compression: "STORE" });
						mediaBytes += blob.size;
					}
				} else if (!leftOut) {
					leftOut = "it could not be read from this computer";
				}
				if (leftOut) notes.push(`To review "${p.title || "untitled"}": the video is not in the zip, because ${leftOut}.`);
			}
			posts.push({ dir, ...copy, ...(video ? { video } : {}), ...(leftOut && opts.includeMedia !== false ? { videoLeftOut: leftOut } : {}) });
		}
	}
	const brandImages: PipelineBundleBrandImage[] = [];
	if (opts.includeMedia !== false) {
		for (const b of snapshot.brandImages) {
			const blob = await b.image().catch(() => null);
			if (!blob) {
				// A web address still works where the zip opens, except in the Claude artifact.
				if (b.url.startsWith("local://")) notes.push(`The brand guide's ${b.name || "image"} is not in the zip: it could not be read from this computer.`);
				continue;
			}
			const path = brandImagePath(brandImages.length);
			zip.file(path, blob, { compression: "STORE" });
			mediaBytes += blob.size;
			brandImages.push({ path, url: b.url, ...(b.name ? { name: b.name } : {}), type: blob.type || "" });
		}
	}
	const manifest: PipelineBundleManifest = {
		format: PIPELINE_BUNDLE_FORMAT,
		version: PIPELINE_BUNDLE_VERSION,
		exportedAt: new Date().toISOString(),
		name: snapshot.name,
		generationSettings: snapshot.settings,
		files,
		templates,
		posts,
		brandImages,
	};
	zip.file(PIPELINE_BUNDLE_MANIFEST, JSON.stringify(manifest, null, 2));
	if (hasWebSources(snapshot.web)) zip.file(WEB_SOURCES_JSON, JSON.stringify(snapshot.web), { compression: "DEFLATE" });
	opts.step?.("Zipping");
	const blob = await zip.generateAsync({ type: "blob", streamFiles: true });
	return { blob, fileName: pipelineBundleZipName(snapshot.name), notes };
}

/** The data a file's import stages for the server. */
export function fileImportPayload(file: { provider: string; fileId: string; sourceId?: string | null; name: string; contentType?: string | null }, data: BundleData): Omit<FileImportPayload, "provider" | "fileId"> & { name: string } {
	const v = data.vision;
	const clip = v?.clip;
	return {
		sourceId: file.sourceId ?? null,
		name: file.name,
		contentType: file.contentType ?? null,
		transcript: data.transcript ?? null,
		transcriptEdits: data.transcriptEdits ?? null,
		clipIdeas: Array.isArray(data.clipIdeas) ? data.clipIdeas : null,
		vision:
			v && v.status === "done"
				? {
						durationSec: v.durationSec ?? data.file.durationSec,
						faceModel: v.faceModel ?? null,
						faces: (v.faces ?? []) as never,
						appearance: (v.appearance ?? []) as never,
						objects: (v.objects ?? []) as never,
						text: (v.text ?? []) as never,
						moments: v.momentsStatus === "done" ? (v.moments ?? []) : [],
						momentsModel: v.momentsModel ?? null,
						look:
							clip && clip.dim > 0 && clip.times.length
								? { model: clip.model, dim: clip.dim, times: clip.times, embeddings: Array.from(clip.embeddings) }
								: null,
					}
				: null,
	};
}

/** Whether there is anything for the server to write. */
function payloadHasData(p: ReturnType<typeof fileImportPayload>): boolean {
	return !!(p.transcript || p.transcriptEdits?.length || p.clipIdeas?.length || p.vision);
}

async function stageAndImport(
	file: { provider: string; fileId: string; sourceId?: string | null },
	payload: ReturnType<typeof fileImportPayload>,
): Promise<{ sections: string[]; failed: Array<{ section: string; error: string }> }> {
	const stage = await fetch("/api/pipeline-import", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ stage: true }),
	});
	if (!stage.ok) throw new Error(`Could not start the upload (${stage.status})`);
	const { path, signedUrl } = (await stage.json()) as { path: string; signedUrl: string };
	const put = await fetch(signedUrl, {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: new Blob([JSON.stringify(payload)], { type: "application/json" }),
	});
	if (!put.ok) throw new Error(`The data upload failed (${put.status})`);
	const res = await fetch("/api/pipeline-import", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ path, provider: file.provider, fileId: file.fileId, sourceId: file.sourceId ?? null }),
	});
	const body = (await res.json().catch(() => ({}))) as { sections?: string[]; failed?: Array<{ section: string; error: string }>; error?: string };
	if (!res.ok) throw new Error(body.error || `The data could not be saved (${res.status})`);
	return { sections: body.sections ?? [], failed: body.failed ?? [] };
}

/** Stage the feeds and websites in storage, then have the server write them onto the pipeline. */
async function stageWebSources(pipelineId: string, web: WebSourcesTransfer) {
	const stage = await fetch("/api/pipeline-import", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ stage: true }),
	});
	if (!stage.ok) throw new Error(`Could not start the upload (${stage.status})`);
	const { path, signedUrl } = (await stage.json()) as { path: string; signedUrl: string };
	const put = await fetch(signedUrl, {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		body: new Blob([JSON.stringify(web)], { type: "application/json" }),
	});
	if (!put.ok) throw new Error(`The upload failed (${put.status})`);
	const res = await fetch("/api/pipeline-import", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ path, webSourcesFor: pipelineId }),
	});
	const body = (await res.json().catch(() => ({}))) as {
		error?: string;
		feeds?: Array<[string, string]>;
		items?: Array<[string, string]>;
		sites?: Array<[string, string]>;
		pages?: Array<[string, string]>;
		failed?: Array<{ kind: "feed" | "site"; url: string; error: string }>;
	};
	if (!res.ok) throw new Error(body.error || `Could not save them (${res.status})`);
	return { feeds: body.feeds ?? [], items: body.items ?? [], sites: body.sites ?? [], pages: body.pages ?? [], failed: body.failed ?? [] };
}

/** A new pipeline in the account from the snapshot. */
export async function importSnapshotToAccount(snapshot: PipelineSnapshot, step?: TransferStep): Promise<TransferResult> {
	const notes: string[] = [];
	const [{ uploadToSource }, { uploadToAppStorage }] = await Promise.all([
		import("./pipeline-source-upload"),
		import("@/lib/storage/app-upload"),
	]);
	const fileMap = new Map<string, { key: string; value: Record<string, unknown> } | null>();
	const urlByBlob = new Map<string, string>();
	for (const f of snapshot.files) {
		if (f.inAccount) continue;
		step?.(`Uploading ${f.name}`);
		const blob = await f.media();
		if (!blob) {
			notes.push(`${f.name} was left out: ${f.mediaLeftOut ?? "the video could not be read"}.`);
			fileMap.set(f.key, null);
			continue;
		}
		const file = blob instanceof File ? blob : new File([blob], f.name, { type: f.type || blob.type });
		let uploaded: Awaited<ReturnType<typeof uploadToSource>>;
		try {
			uploaded = await uploadToSource({
				provider: "SharedStorage",
				sourceId: SHARED_STORAGE_SOURCE_ID,
				parentFolderId: "",
				file,
				onProgress: (msg) => step?.(`${f.name}: ${msg}`),
			});
		} catch (e) {
			notes.push(`${f.name} could not be uploaded: ${e instanceof Error ? e.message : String(e)}`);
			fileMap.set(f.key, null);
			continue;
		}
		const where = normalizeSelectedFileSource("SharedStorage", SHARED_STORAGE_SOURCE_ID, uploaded.url);
		const selected: Record<string, unknown> = {
			fileId: uploaded.fileId,
			sourceId: where.sourceId,
			provider: where.provider,
			name: uploaded.name || f.name,
			...(uploaded.url ? { url: uploaded.url } : {}),
			contentType: uploaded.contentType || f.type || blob.type,
			...(uploaded.parts ? { parts: uploaded.parts } : {}),
			...(uploaded.totalDurationSec ? { totalDurationSec: uploaded.totalDurationSec } : {}),
		};
		fileMap.set(f.key, { key: `${where.sourceId}::${uploaded.fileId}`, value: selected });
		if (uploaded.url) for (const id of f.mediaIds) urlByBlob.set(id, uploaded.url);
		if (f.data) {
			const payload = fileImportPayload(
				{ provider: where.provider, fileId: uploaded.fileId, sourceId: where.sourceId, name: String(selected.name), contentType: String(selected.contentType ?? "") },
				f.data,
			);
			if (payloadHasData(payload)) {
				step?.(`Saving ${f.name}'s transcript and vision data`);
				try {
					const out = await stageAndImport({ provider: where.provider, fileId: uploaded.fileId, sourceId: where.sourceId }, payload);
					for (const miss of out.failed) notes.push(`${f.name}: its ${miss.section} was not saved (${miss.error}).`);
				} catch (e) {
					notes.push(`${f.name}: its transcript and vision data were not saved (${e instanceof Error ? e.message : String(e)}). Transcribe or index it again in the account.`);
				}
			}
		}
	}

	const { buildEditorApiContext } = await import("../editor/generate/controls");
	const ctx = buildEditorApiContext();
	const q = ctx.templatesApiQuery ? `?${ctx.templatesApiQuery}` : "";
	const templateMap = new Map<string, string>();
	for (const t of snapshot.templates) {
		if (!isLocalTemplateId(t.id) && snapshot.files.every((f) => f.inAccount)) continue;
		step?.(`Saving template ${t.name}`);
		const urls = new Map<string, string>();
		let missing = 0;
		for (const blobId of localBlobIdsIn(t.edit)) {
			const known = urlByBlob.get(blobId);
			if (known) {
				urls.set(blobId, known);
				continue;
			}
			const blob = await t.blob(blobId);
			if (!blob) {
				missing += 1;
				continue;
			}
			try {
				const name = t.blobs.find((b) => b.id === blobId)?.name || blobId;
				const { url } = await uploadToAppStorage({ blob, filename: name, contentType: blob.type || undefined });
				if (url) urls.set(blobId, url);
				else missing += 1;
			} catch {
				missing += 1;
			}
		}
		const res = await fetch(`${ctx.templatesApiBase}${q}`, {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name: t.name, edit: rewriteLocalSrcs(t.edit, urls) }),
		}).catch(() => null);
		const created = res?.ok ? ((await res.json().catch(() => null)) as { id?: string; templateId?: string } | null) : null;
		const newId = created?.id || created?.templateId;
		if (!newId) {
			notes.push(`The template ${t.name} could not be saved to the account.`);
			continue;
		}
		templateMap.set(t.id, newId);
		if (missing) notes.push(`The template ${t.name} is missing ${missing} media file(s) that could not be read.`);
	}

	// A brand image kept in a browser is uploaded; a web address is kept as it is.
	const brandUrls = new Map<string, string>();
	for (const b of snapshot.brandImages) {
		if (!b.url.startsWith("local://")) continue;
		step?.("Uploading the brand guide's images");
		const blob = await b.image().catch(() => null);
		const uploaded = blob
			? await uploadToAppStorage({ blob, filename: b.name || "brand-image", contentType: blob.type || undefined, kind: "image" }).catch(() => null)
			: null;
		if (uploaded?.url) brandUrls.set(b.url, uploaded.url);
		else notes.push(`The brand guide's ${b.name || "image"} could not be uploaded; add it again under Brand guide.`);
	}
	const settingsIn = rewriteBrandImageUrls(snapshot.settings, brandUrls);

	step?.("Saving the pipeline");
	// Feed items and pages are ticked once their feeds and sites exist on it.
	const withoutWeb = new Map([...fileMap, ...webTicks(settingsIn, {})]);
	const res = await fetch("/api/pipeline-configs", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ name: snapshot.name, generationSettings: remapPipelineSettings(settingsIn, withoutWeb, templateMap) }),
	});
	if (!res.ok) throw new PipelineBundleError(`The pipeline could not be saved to your account (${res.status}).`);
	const { config } = (await res.json()) as { config?: { id?: string } };
	if (!config?.id) throw new PipelineBundleError("The pipeline could not be saved to your account.");
	if (hasWebSources(snapshot.web)) {
		step?.("Saving feeds and websites");
		try {
			const ids = await stageWebSources(config.id, snapshot.web);
			for (const miss of ids.failed) notes.push(`The ${miss.kind === "feed" ? "feed" : "website"} ${miss.url} did not come across: ${miss.error}`);
			const settings = remapPipelineSettings(settingsIn, new Map([...fileMap, ...webTicks(settingsIn, ids)]), templateMap);
			const patch = await fetch("/api/pipeline-configs", {
				method: "PATCH",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ id: config.id, generationSettings: settings }),
			});
			if (!patch.ok) notes.push(`The feeds and websites came across, but their ticked items could not be ticked again (${patch.status}).`);
		} catch (e) {
			notes.push(`The feeds and websites did not come across (${e instanceof Error ? e.message : String(e)}).`);
		}
	}
	if (snapshot.posts.length) await sendPostsToAccount(snapshot.posts, config.id, notes, step);
	return { pipelineId: config.id, notes };
}

/**
 * The zip's To review videos into the account's review queue on the new
 * pipeline. The queue starts each one at review: one approved or rejected on
 * the device is reviewed again there, and the notes say so.
 */
async function sendPostsToAccount(posts: TransferPost[], pipelineId: string, notes: string[], step?: TransferStep): Promise<void> {
	const { sendVideoToAccount } = await import("./send-post-to-account");
	let decided = 0;
	for (const p of posts) {
		const label = p.title || "untitled";
		step?.(`Sending "${label}" to the review queue`);
		const video = await p.video().catch(() => null);
		if (!video) {
			notes.push(`To review "${label}" was left out: ${p.videoLeftOut ?? "the video could not be read"}.`);
			continue;
		}
		try {
			await sendVideoToAccount(video, p, { guest: false, pipelineId });
			if (p.status !== "review") decided += 1;
		} catch (e) {
			notes.push(`To review "${label}" could not be sent to the review queue: ${e instanceof Error ? e.message : String(e)}.`);
		}
	}
	if (decided) notes.push(`${decided} video(s) you had approved or rejected are back in review in the account.`);
}

/** A new pipeline saved in this browser from the snapshot, its videos added to This computer. */
export async function importSnapshotToDevice(snapshot: PipelineSnapshot, step?: TransferStep): Promise<TransferResult> {
	const notes: string[] = [];
	const [sources, projects, { saveMediaBlob, loadMediaBlob }, pipelines] = await Promise.all([
		import("./local-sources"),
		import("./local-projects"),
		import("./media-storage"),
		import("./local-pipelines"),
	]);
	const fileMap = new Map<string, { key: string; value: Record<string, unknown> } | null>();
	const localByBlob = new Map<string, string>();
	let anyVision = false;
	for (const f of snapshot.files) {
		if (f.inAccount && !f.data) continue;
		step?.(`Adding ${f.name}`);
		let fileId: string | null = null;
		const blob = await f.media();
		// The same video already on This computer, by size and content.
		if (f.data?.file.size) {
			const sameSize = (await sources.listLocalSources()).filter((s) => s.size === f.data?.file.size);
			const candidates = [];
			for (const s of sameSize) {
				const bytes = f.data.file.fingerprint ? await sources.getLocalFile(s.id).catch(() => null) : null;
				candidates.push({ id: s.id, name: s.name, size: s.size, fingerprint: bytes ? await sampledFingerprint(bytes) : null });
			}
			fileId = matchBundleFile(f.data.file, candidates);
		}
		if (!fileId && blob) {
			const file = new File([blob], f.name, { type: f.type || blob.type, lastModified: f.data?.file.lastModified ?? Date.now() });
			const { added, skipped } = await sources.addLocalFiles([file]);
			if (added[0]) fileId = added[0].id;
			else notes.push(`${f.name} could not be added: ${skipped[0] ?? "unknown error"}.`);
		}
		if (!fileId) {
			if (!f.inAccount) {
				notes.push(`${f.name} was left out: ${f.mediaLeftOut ?? "the video is not in the zip"}. Add it to This computer and import its data.`);
				fileMap.set(f.key, null);
			}
			continue;
		}
		if (f.data) {
			await sources.patchLocalSourceData(fileId, {
				...("transcript" in f.data ? { transcript: f.data.transcript ?? null, transcriptEdits: f.data.transcriptEdits ?? null } : {}),
				...(f.data.vision ? { vision: f.data.vision as never } : {}),
				...(f.data.cards ? { cards: f.data.cards as never } : {}),
				...(f.data.clipIdeas ? { clipIdeas: f.data.clipIdeas } : {}),
			});
			if (f.data.vision?.status === "done") anyVision = true;
		}
		for (const id of f.mediaIds) localByBlob.set(id, fileId);
		fileMap.set(f.key, {
			key: `__local__::${fileId}`,
			value: { fileId, sourceId: "__local__", provider: "Local", name: f.name, contentType: f.type },
		});
	}
	const templateMap = new Map<string, string>();
	for (const t of snapshot.templates) {
		step?.(`Saving template ${t.name}`);
		const id = projects.newLocalTemplateId();
		for (const b of t.blobs) {
			if (await loadMediaBlob(b.id).catch(() => null)) continue;
			const sourceId = localByBlob.get(b.id);
			const blob = (await t.blob(b.id)) ?? (sourceId ? await sources.getLocalFile(sourceId).catch(() => null) : null);
			if (!blob) continue;
			// The facts are measured again when the template opens.
			await saveMediaBlob(id, b.id, blob, { duration: 0, width: 0, height: 0, frameRate: 0, codec: "", sampleRate: 0, channels: 0, fileSize: blob.size });
			if (sourceId) await sources.linkLocalSourceMedia(sourceId, b.id);
		}
		await projects.writeLocalTemplate({ id, name: t.name, edit: t.edit, background: true });
		templateMap.set(t.id, id);
	}
	if (anyVision) await import("./local-vision").then((m) => m.reclusterLocalFiles()).catch(() => {});
	// The brand guide's images are kept in this browser, so they show with no other site to load them from.
	const brandUrls = new Map<string, string>();
	if (snapshot.brandImages.length) {
		const { saveBrandImage } = await import("./local-brand-media");
		for (const b of snapshot.brandImages) {
			step?.("Adding the brand guide's images");
			const blob = await b.image().catch(() => null);
			if (blob) {
				const saved = await saveBrandImage(blob, { name: b.name }).catch(() => null);
				if (saved) brandUrls.set(b.url, saved.url);
			}
			if (!brandUrls.has(b.url) && b.url.startsWith("local://")) {
				notes.push(`The brand guide's ${b.name || "image"} did not come across; add it again under Brand guide.`);
			}
		}
	}
	const settingsIn = rewriteBrandImageUrls(snapshot.settings, brandUrls);
	const row = await pipelines.createLocalPipeline(snapshot.name);
	let webMap = webTicks(settingsIn, {});
	if (hasWebSources(snapshot.web)) {
		step?.("Saving feeds and websites");
		// A media copy the desktop app saved goes with its This computer file, when that came too.
		const localFiles = new Map<string, string>();
		for (const [oldKey, to] of fileMap) {
			const oldId = oldKey.startsWith("__local__::") ? oldKey.slice("__local__::".length) : null;
			const newId = to?.value.fileId;
			if (oldId && typeof newId === "string") localFiles.set(oldId, newId);
		}
		try {
			const { saveLocalWebSources } = await import("./local-web-sources");
			webMap = webTicks(settingsIn, await saveLocalWebSources(row.id, snapshot.web, localFiles));
		} catch (e) {
			notes.push(`The feeds and websites did not come across (${e instanceof Error ? e.message : String(e)}).`);
		}
	}
	await pipelines.patchLocalPipeline(row.id, { generationSettings: remapPipelineSettings(settingsIn, new Map([...fileMap, ...webMap]), templateMap) });
	if (snapshot.posts.length) {
		const { addLocalPost } = await import("./local-posts");
		for (const p of snapshot.posts) {
			const label = p.title || "untitled";
			step?.(`Adding the video to review "${label}"`);
			const video = await p.video().catch(() => null);
			if (!video) {
				notes.push(`To review "${label}" was left out: ${p.videoLeftOut ?? "the video could not be read"}.`);
				continue;
			}
			const { video: _read, videoLeftOut: _left, templateId, ...copy } = p;
			try {
				await addLocalPost({
					...copy,
					pipelineId: row.id,
					...(templateId ? { templateId: templateMap.get(templateId) ?? templateId } : {}),
					video,
				});
			} catch (e) {
				notes.push(`To review "${label}" could not be saved: ${e instanceof Error ? e.message : String(e)}.`);
			}
		}
	}
	return { pipelineId: row.id, notes };
}

/** Hand a zip to the browser's downloads (the desktop app asks where to save it). */
export async function downloadPipeline(
	source: { device: string } | { account: string },
	opts: { includeMedia?: boolean; step?: TransferStep } = {},
): Promise<{ fileName: string; notes: string[] }> {
	const snapshot = "device" in source ? await readDevicePipeline(source.device, opts.step) : await readAccountPipeline(source.account, opts.step);
	const { blob, fileName, notes } = await writePipelineZip(snapshot, opts);
	const { saveBlobAs } = await import("./local-source-bundle");
	saveBlobAs(blob, fileName);
	return { fileName, notes };
}
