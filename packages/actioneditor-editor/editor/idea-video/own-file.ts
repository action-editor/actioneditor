/**
 * A person's own photo or clip for a shot of an idea's video: what the browser reads of a chosen file, the
 * part of a photo the video shows, and the pictures of the websites on the pipeline. A website's picture is
 * copied into the person's storage by this computer (services/copy-media.ts); no server of ours reads the site.
 */
import { cutOf, type IdeaDraft, keptPart, type Own, type Ratio } from "@/lib/business/idea-video";
import { dimensionsForRatio } from "@/lib/mcp/video-format";

/** This browser cannot open the file. */
export class UnreadableFile extends Error {}
/** The website does not let this computer copy the picture. */
export class NotCopied extends Error {}

const OPEN_MS = 30_000;

/** A chosen file with its size and length, as this browser reads them. */
export function openOwn(kind: Own["kind"], file: { url: string; name: string }): Promise<Own> {
	return new Promise((resolve, reject) => {
		const el = kind === "clip" ? document.createElement("video") : new Image();
		const timer = setTimeout(() => done(0, 0), OPEN_MS);
		const done = (width: number, height: number, seconds?: number) => {
			clearTimeout(timer);
			el.onerror = null;
			el.removeAttribute("src");
			if (!(width > 0 && height > 0) || (kind === "clip" && !(seconds && Number.isFinite(seconds)))) return reject(new UnreadableFile(file.name));
			resolve({ kind, url: file.url, name: file.name, width, height, focus: 0.5, ...(kind === "clip" ? { seconds: Math.floor((seconds as number) * 100) / 100, from: 0 } : {}) });
		};
		el.onerror = () => done(0, 0);
		if (el instanceof HTMLVideoElement) {
			el.preload = "metadata";
			el.muted = true;
			el.onloadedmetadata = () => done(el.videoWidth, el.videoHeight, el.duration);
		} else el.onload = () => done(el.naturalWidth, el.naturalHeight);
		el.src = file.url;
	});
}

/** The part of a photo the video shows, as a picture of the video's shape. */
export async function cutPhoto(own: Own, ratio: IdeaDraft["ratio"]): Promise<Blob> {
	const { blobFromStillUrl } = await import("../save-stills-to-folder");
	const photo = await createImageBitmap(await blobFromStillUrl(own.url)).catch(() => {
		throw new UnreadableFile(own.name);
	});
	try {
		const part = keptPart({ ...own, width: photo.width, height: photo.height }, ratio);
		const full = dimensionsForRatio(ratio, "1080p");
		const scale = Math.min(1, full.width / (part.width * photo.width));
		const canvas = document.createElement("canvas");
		canvas.width = Math.round(part.width * photo.width * scale);
		canvas.height = Math.round((canvas.width * full.height) / full.width);
		const ctx = canvas.getContext("2d");
		if (!ctx) throw new Error("This browser cannot crop a photo.");
		// A see-through logo or drawing is laid on white, as it is on most pages.
		ctx.fillStyle = "#ffffff";
		ctx.fillRect(0, 0, canvas.width, canvas.height);
		ctx.drawImage(photo, part.x * photo.width, part.y * photo.height, part.width * photo.width, part.height * photo.height, 0, 0, canvas.width, canvas.height);
		const made = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/jpeg", 0.92));
		if (!made) throw new Error("The photo could not be cropped.");
		return made;
	} finally {
		photo.close();
	}
}

export const withCut = (own: Own, ratio: Ratio, url: string): Own => ({ ...own, cut: { url, of: cutOf(own, ratio) } });

export interface SitePicture {
	pageId: string;
	page: string;
	/** On the website. */
	url: string;
	/** In the person's storage, once it was copied. */
	hosted: string | null;
}
export interface Site {
	id: string;
	url: string;
	/** Its pages were read at least once. */
	read: boolean;
	error: string | null;
	pictures: SitePicture[];
}

async function answer<T>(res: Response): Promise<T> {
	const body = (await res.json().catch(() => ({}))) as T & { error?: string };
	if (!res.ok) throw new Error(body.error || `HTTP ${res.status}`);
	return body;
}

async function picturesOf(id: string): Promise<{ pictures: SitePicture[]; read: boolean; error: string | null }> {
	const { pages = [] } = await fetch(`/api/pipeline-websites/${encodeURIComponent(id)}/pages`, { credentials: "include" }).then((r) =>
		answer<{ pages?: Array<{ id: string; url: string; title: string | null; status: string; error: string | null; assets: Array<{ kind: string; originalUrl: string; hostedUrl: string | null }> }> }>(r),
	);
	const seen = new Set<string>();
	const pictures = pages.flatMap((p) =>
		p.assets.flatMap((a) => {
			if (a.kind !== "image" || seen.has(a.originalUrl)) return [];
			seen.add(a.originalUrl);
			return [{ pageId: p.id, page: p.title || p.url, url: a.originalUrl, hosted: a.hostedUrl }];
		}),
	);
	return { pictures, read: pages.some((p) => p.status === "ingested"), error: pages.find((p) => p.error)?.error ?? null };
}

/** The websites on this pipeline with the pictures found on them. Reads what is kept; asks no website. */
export async function sitesOf(pipelineId: string): Promise<Site[]> {
	const { websites = [] } = await fetch(`/api/pipeline-websites?pipelineId=${encodeURIComponent(pipelineId)}`, { credentials: "include" }).then((r) => answer<{ websites?: Array<{ id: string; url: string; onPipeline?: boolean; lastError: string | null }> }>(r));
	return Promise.all(
		websites
			.filter((w) => w.onPipeline !== false)
			.map(async (w) => {
				const { error, ...found } = await picturesOf(w.id);
				return { id: w.id, url: w.url, ...found, error: w.lastError ?? error };
			}),
	);
}

/** Has the website read by the person's own tab, desktop app or Hugging Face Space. */
export const readSite = async (id: string): Promise<void> => {
	await answer(await fetch(`/api/pipeline-websites/${encodeURIComponent(id)}/refresh`, { method: "POST", credentials: "include" }));
};

/** A website's picture in the person's own storage: copied there when it was not yet. */
export async function copySitePicture(site: string, picture: SitePicture): Promise<{ url: string; name: string }> {
	const name = picture.page.slice(0, 80);
	if (picture.hosted) return { url: picture.hosted, name };
	const { copyMediaIntoStorage, reportWebsiteCopy } = await import("../../services/copy-media");
	const { copied } = await copyMediaIntoStorage([{ url: picture.url, name, pageId: picture.pageId, mediaType: "image" }], (raw) => String(raw.pageId), reportWebsiteCopy(site));
	const url = copied ? (await picturesOf(site)).pictures.find((p) => p.url === picture.url)?.hosted : null;
	if (!url) throw new NotCopied(picture.url);
	return { url, name };
}
