/**
 * Media a feed or a website still has on the site, copied into the person's
 * storage by this computer: the desktop app downloads any public file, a tab
 * the ones the site lets a browser read (./pull-url-file.ts), and each is
 * uploaded to My Files like a file they picked, then the server is told where
 * it went. No server of ours opens a connection to the site. A file that
 * cannot be copied is left for the next check; the read itself still counts.
 *
 * A file that was uploaded but whose report did not arrive (a dropped
 * connection) is remembered on this computer: the next check only reports it
 * again, so it is never uploaded twice.
 */

import { tabFetchTarget } from "@/lib/rss/tab-fetch";

export interface StoredCopy {
	url: string;
	contentType: string | null;
}

export interface MediaToCopy {
	url: string;
	raw: Record<string, unknown>;
}

/** The server's answer to "this file went there". */
export type ReportCopy = (item: MediaToCopy, stored: StoredCopy) => Promise<Response>;

/** Tells the server where a file of a website on a pipeline went. */
export const reportWebsiteCopy =
	(sourceId: string): ReportCopy =>
	({ url, raw }, stored) =>
		fetch(`/api/pipeline-websites/${encodeURIComponent(sourceId)}/pages`, {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ pageId: raw.pageId, originalUrl: url, hostedUrl: stored.url, contentType: stored.contentType }),
		});

export interface CopyMediaDeps {
	pull(url: string, opts: { name: string; mediaType: string; signal?: AbortSignal }): Promise<{ file: File }>;
	upload(file: File): Promise<{ url?: string; contentType?: string }>;
	store: Pick<Storage, "getItem" | "setItem"> | null;
	wait(ms: number): Promise<void>;
	now(): number;
}

const UNREPORTED_KEY = "ae.copied-media.unreported";
/** After this long a remembered copy is forgotten: the person may have deleted the file since. */
const REMEMBER_MS = 30 * 24 * 60 * 60_000;
const REMEMBER_MAX = 200;
/** Waits between tries of one report. */
const REPORT_RETRY_MS = [1_000, 3_000];

type Unreported = Record<string, StoredCopy & { at: number }>;

function readUnreported(deps: CopyMediaDeps): Unreported {
	try {
		const held = JSON.parse(deps.store?.getItem(UNREPORTED_KEY) ?? "{}") as Unreported;
		return Object.fromEntries(Object.entries(held).filter(([, c]) => typeof c?.url === "string" && deps.now() - c.at < REMEMBER_MS));
	} catch {
		return {};
	}
}

/** Read again before each write: another tab may have written since. */
function remember(deps: CopyMediaDeps, key: string, copy: StoredCopy | null): void {
	const held = readUnreported(deps);
	delete held[key];
	if (copy) held[key] = { ...copy, at: deps.now() };
	try {
		deps.store?.setItem(UNREPORTED_KEY, JSON.stringify(Object.fromEntries(Object.entries(held).slice(-REMEMBER_MAX))));
	} catch {
		// No room in this browser's storage: the next check copies the file again.
	}
}

/** Told, gone (the item or page is no longer there to hold it), or still to be told. */
async function report(deps: CopyMediaDeps, tell: ReportCopy, item: MediaToCopy, copy: StoredCopy): Promise<"told" | "gone" | "waiting"> {
	for (let attempt = 0; ; attempt++) {
		const status = await tell(item, copy).then((r) => r.status, () => 0);
		if (status >= 200 && status < 300) return "told";
		if (status === 404) return "gone";
		// No answer, or the server's own trouble: worth another try. A refusal is not.
		if ((status !== 0 && status < 500) || attempt >= REPORT_RETRY_MS.length) return "waiting";
		await deps.wait(REPORT_RETRY_MS[attempt]);
	}
}

async function browserDeps(): Promise<CopyMediaDeps> {
	const [{ pullFileToThisComputer }, { uploadToSource }] = await Promise.all([import("./pull-url-file"), import("./pipeline-source-upload")]);
	let store: CopyMediaDeps["store"] = null;
	try {
		store = window.localStorage;
	} catch {
		// Storage is blocked in this browser.
	}
	return {
		pull: pullFileToThisComputer,
		upload: (file) => uploadToSource({ provider: "SharedStorage", sourceId: "", parentFolderId: "", file }),
		store,
		wait: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		now: Date.now,
	};
}

export async function copyMediaIntoStorage(
	media: unknown,
	/** What names the file on our side (the feed item, the page): the same at every check. */
	ownerOf: (raw: Record<string, unknown>) => string,
	tell: ReportCopy,
	onProgress?: (p: { message: string }) => void,
	signal?: AbortSignal,
	given?: CopyMediaDeps,
): Promise<{ copied: number; left: number }> {
	const items = Array.isArray(media) ? media.filter((m): m is Record<string, unknown> => !!m && typeof m === "object" && typeof (m as { url?: unknown }).url === "string") : [];
	let copied = 0;
	if (items.length === 0) return { copied, left: 0 };
	const deps = given ?? (await browserDeps());
	for (const raw of items) {
		if (signal?.aborted) break;
		const url = String(raw.url);
		const key = `${ownerOf(raw)} ${url}`;
		try {
			if ("error" in tabFetchTarget(url)) continue;
			onProgress?.({ message: `Copying media into your storage (${copied + 1} of ${items.length})…` });
			let copy: StoredCopy | undefined = readUnreported(deps)[key];
			if (!copy) {
				const got = await deps.pull(url, { name: String(raw.name ?? "").trim(), mediaType: String(raw.mediaType ?? ""), signal });
				const up = await deps.upload(got.file);
				if (!up.url) continue;
				copy = { url: up.url, contentType: got.file.type || up.contentType || null };
				// Before the report, so a tab closed in between still knows.
				remember(deps, key, copy);
			}
			const told = await report(deps, tell, { url, raw }, { url: copy.url, contentType: copy.contentType });
			if (told !== "waiting") remember(deps, key, null);
			if (told === "told") copied++;
		} catch {
			// Left on the site; offered again at the next check.
		}
	}
	return { copied, left: items.length - copied };
}
