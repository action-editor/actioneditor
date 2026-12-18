/**
 * RSS feeds and websites of a pipeline kept in this browser, in IndexedDB
 * (`openreel-local-web-sources`). The rules are in lib/local-web-sources;
 * this file gives them the store, the tab's own fetch (the desktop app when
 * the page is inside it, else a plain fetch), and `sourcesFetch`, which the
 * Sources sections call in place of `fetch`: a request for a local pipeline
 * is answered here, any other goes to the server as before.
 *
 * In the desktop app, an item's or page's media is also saved into the app's
 * library folder and listed under "This computer" (saveMediaHere).
 *
 * Browser-safe; a local pipeline's feeds and pages never reach a server of ours.
 */

import {
	discoverLocalPages,
	checkDueLocalFeeds,
	deleteLocalWebSourcesOf,
	localWebSourcesOf,
	writeLocalWebSources,
	type LocalStoreName,
	type LocalWebDeps,
	type LocalWebStore,
} from "@/lib/local-web-sources/core";
import { answerLocalSourcesRequest, isLocalSourcesRequest } from "@/lib/local-web-sources/router";
import { desktopBridge } from "@/lib/desktop/bridge";
import { omitSelectedFilesForSource } from "@/lib/pipeline/selected-files";
import { fetchPublicInTab } from "@/lib/rss/tab-fetch";
import { RSS_PROVIDER, rssSourceId } from "@/lib/rss/types";
import { WEBSITE_PROVIDER, websiteSourceId } from "@/lib/website/types";
import type { WebSourcesTransfer } from "@/lib/pipeline/bundle/web-sources";
import { patchLocalPipeline, readLocalPipeline } from "./local-pipelines";
import { addLocalDesktopFile } from "./local-sources";

const DB_NAME = "openreel-local-web-sources";
const DB_VERSION = 1;
const STORES: LocalStoreName[] = ["feeds", "items", "sites", "pages"];

let dbPromise: Promise<IDBDatabase | null> | null = null;

function openDb(): Promise<IDBDatabase | null> {
	if (dbPromise) return dbPromise;
	dbPromise = new Promise((resolve) => {
		if (typeof indexedDB === "undefined") {
			resolve(null);
			return;
		}
		let request: IDBOpenDBRequest;
		try {
			request = indexedDB.open(DB_NAME, DB_VERSION);
		} catch {
			resolve(null);
			return;
		}
		request.onupgradeneeded = () => {
			const db = request.result;
			for (const name of STORES) {
				if (!db.objectStoreNames.contains(name)) db.createObjectStore(name, { keyPath: "id" });
			}
		};
		request.onsuccess = () => resolve(request.result);
		request.onerror = () => resolve(null);
		request.onblocked = () => resolve(null);
	});
	return dbPromise;
}

/** One request on one store. A browser with no IndexedDB (or a blocked one) is an error the person sees. */
function run<T>(store: LocalStoreName, mode: IDBTransactionMode, op: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
	return openDb().then(
		(db) =>
			new Promise<T>((resolve, reject) => {
				if (!db) {
					reject(new Error("This browser cannot keep feeds or websites (its storage is off)"));
					return;
				}
				try {
					const req = op(db.transaction(store, mode).objectStore(store));
					req.onsuccess = () => resolve(req.result);
					req.onerror = () => reject(req.error ?? new Error("Could not read this browser's storage"));
				} catch (e) {
					reject(e);
				}
			}),
	);
}

const idbStore: LocalWebStore = {
	all: <T>(store: LocalStoreName) => run<T[]>(store, "readonly", (s) => s.getAll() as IDBRequest<T[]>),
	get: async <T>(store: LocalStoreName, id: string) => (await run<T | undefined>(store, "readonly", (s) => s.get(id) as IDBRequest<T | undefined>)) ?? null,
	put: async (store, row) => {
		await run(store, "readwrite", (s) => s.put(row));
	},
	del: async (store, id) => {
		await run(store, "readwrite", (s) => s.delete(id));
	},
};

/** A deleted feed or website takes its ticked files off the pipeline, as the server does. */
async function unselectFilesOf(kind: "feed" | "site", pipelineId: string, id: string): Promise<void> {
	const row = await readLocalPipeline(pipelineId);
	const selected = row?.generation_settings.selectedFiles;
	if (!row || !selected || typeof selected !== "object") return;
	const next = omitSelectedFilesForSource(
		selected as Record<string, { sourceId?: string; provider?: string }>,
		kind === "feed" ? rssSourceId(id) : websiteSourceId(id),
		kind === "feed" ? RSS_PROVIDER : WEBSITE_PROVIDER,
	);
	if (Object.keys(next).length === Object.keys(selected).length) return;
	await patchLocalPipeline(pipelineId, { generationSettings: { selectedFiles: next } });
}

/**
 * In the desktop app: have the app save a media file into its library folder
 * ("Web media/<feed or site>") and list it under "This computer", where it
 * is transcribed, indexed and cut like any other file here. Undefined in a
 * browser tab, and in an app from before it could.
 */
function saveMediaHere(): LocalWebDeps["saveMedia"] {
	const save = desktopBridge()?.web?.saveMedia;
	if (!save) return undefined;
	return async (url, opts) => {
		const saved = await save(url, opts);
		if (!saved.ok) return { error: saved.error };
		const row = await addLocalDesktopFile({ linkId: saved.link.id, name: saved.link.name, size: saved.link.size, type: saved.link.type, folder: opts.folder });
		return row ? { localFileId: row.id } : { error: "The file was saved, but this browser could not list it" };
	};
}

export function localWebDeps(): LocalWebDeps {
	return { store: idbStore, fetchDoc: (url, opts) => fetchPublicInTab(url, opts), saveMedia: saveMediaHere(), afterDelete: unselectFilesOf };
}

/**
 * A site's pages, found by this tab or the desktop app (no server of ours).
 * Null when the tab could not read the site, so the caller can ask the
 * server, which reads only for a paid plan.
 */
export async function discoverPagesInTab(url: string): Promise<{ title: string; pages: Array<{ url: string; title: string }>; scriptRendered: boolean } | null> {
	try {
		return await discoverLocalPages(localWebDeps(), url);
	} catch {
		return null;
	}
}

/**
 * `fetch` for the feed and website routes. A local pipeline's requests are
 * answered in the tab; everything else is the ordinary request.
 */
export function sourcesFetch(input: string, init?: RequestInit): Promise<Response> {
	if (isLocalSourcesRequest(input, init)) return answerLocalSourcesRequest(localWebDeps(), input, init);
	return fetch(input, init);
}

/** Check the local pipeline's feeds whose time has come; the number that were read. */
export function checkDueFeedsOnThisComputer(pipelineId: string): Promise<number> {
	return checkDueLocalFeeds(localWebDeps(), pipelineId).catch(() => 0);
}

/** A deleted local pipeline's feeds and websites go with it. */
export function deleteWebSourcesOnThisComputer(pipelineId: string): Promise<void> {
	return deleteLocalWebSourcesOf(localWebDeps(), pipelineId).catch(() => {});
}

/** A pipeline's feeds (every kept item) and websites (every page), for moving it. */
export function readLocalWebSources(pipelineId: string): Promise<WebSourcesTransfer> {
	return localWebSourcesOf(localWebDeps(), pipelineId);
}

/** Feeds and websites that came with a pipeline, saved on it in this browser under new ids. */
export function saveLocalWebSources(pipelineId: string, data: WebSourcesTransfer, localFiles?: Map<string, string>) {
	return writeLocalWebSources(localWebDeps(), pipelineId, data, localFiles);
}
