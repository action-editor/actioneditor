/**
 * The feed and website routes, answered in the tab for a pipeline that lives
 * only in this browser. The Sources sections send the same requests either
 * way (`/api/pipeline-rss-feeds…`, `/api/pipeline-websites…`); one whose
 * pipeline is `lpipe_*`, or whose feed or website id is a local one, is
 * answered here from core.ts and never leaves the tab.
 */

import { isLocalPipelineId } from "@/lib/editor/session";
import {
	checkLocalFeed,
	createLocalFeed,
	createLocalSite,
	deleteLocalFeed,
	deleteLocalSite,
	discoverLocalPages,
	isLocalFeedId,
	isLocalSiteId,
	listLocalFeedItems,
	listLocalFeeds,
	listLocalSitePages,
	listLocalSites,
	LocalSourceError,
	type LocalWebDeps,
	readLocalFeedItem,
	readLocalSitePage,
	refreshLocalSite,
	updateLocalFeed,
} from "./core";

const FEEDS = "/api/pipeline-rss-feeds";
const SITES = "/api/pipeline-websites";

interface Parsed {
	kind: "feeds" | "sites";
	/** Path parts after the collection: [], [id], [id, "items"], [id, "items", itemId], ["discover"]… */
	rest: string[];
	pipelineId: string | null;
	method: string;
	body: Record<string, unknown>;
}

function parse(input: string, init?: RequestInit): Parsed | null {
	let url: URL;
	try {
		url = new URL(input, "http://local.invalid");
	} catch {
		return null;
	}
	const kind = url.pathname === FEEDS || url.pathname.startsWith(`${FEEDS}/`) ? "feeds" : url.pathname === SITES || url.pathname.startsWith(`${SITES}/`) ? "sites" : null;
	if (!kind) return null;
	const rest = url.pathname
		.slice((kind === "feeds" ? FEEDS : SITES).length)
		.split("/")
		.filter(Boolean)
		.map(decodeURIComponent);
	let body: Record<string, unknown> = {};
	if (typeof init?.body === "string") {
		try {
			const parsed = JSON.parse(init.body) as unknown;
			if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
		} catch {
			/* not JSON: no body */
		}
	}
	const pipelineId = url.searchParams.get("pipelineId") ?? (typeof body.pipelineId === "string" ? body.pipelineId : null);
	return { kind, rest, pipelineId, method: (init?.method ?? "GET").toUpperCase(), body };
}

/** Whether a request is for a feed or website kept in this browser. */
export function isLocalSourcesRequest(input: string, init?: RequestInit): boolean {
	const p = parse(input, init);
	if (!p) return false;
	const id = p.rest[0];
	if (id && id !== "discover") return p.kind === "feeds" ? isLocalFeedId(id) : isLocalSiteId(id);
	return isLocalPipelineId(p.pipelineId);
}

function json(data: unknown, status = 200): Response {
	return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json" } });
}

/** Answer one request from the local store. Call only when `isLocalSourcesRequest` is true. */
export async function answerLocalSourcesRequest(deps: LocalWebDeps, input: string, init?: RequestInit): Promise<Response> {
	const p = parse(input, init);
	if (!p) return json({ error: "Not found" }, 404);
	const [id, sub, subId] = p.rest;
	try {
		if (p.kind === "feeds") {
			if (!id) {
				if (p.method === "GET") return json({ feeds: await listLocalFeeds(deps, p.pipelineId ?? "") });
				if (p.method === "POST") return json(await createLocalFeed(deps, p.body), 201);
			} else if (!sub) {
				if (p.method === "PATCH") return json(await updateLocalFeed(deps, id, p.body));
				if (p.method === "DELETE") {
					await deleteLocalFeed(deps, id);
					return json({ ok: true });
				}
			} else if (sub === "check" && p.method === "POST") {
				return json({ ok: true, via: "browser", result: await checkLocalFeed(deps, id) });
			} else if (sub === "items" && p.method === "GET") {
				if (subId) return json({ item: await readLocalFeedItem(deps, id, subId) });
				return json({ items: await listLocalFeedItems(deps, id) });
			}
		} else {
			if (!id) {
				if (p.method === "GET") return json({ websites: await listLocalSites(deps, p.pipelineId ?? "") });
				if (p.method === "POST") return json(await createLocalSite(deps, p.body), 201);
			} else if (id === "discover" && p.method === "POST") {
				return json(await discoverLocalPages(deps, String(p.body.url ?? "")));
			} else if (!sub) {
				if (p.method === "DELETE") {
					await deleteLocalSite(deps, id);
					return json({ ok: true });
				}
				// PATCH moves a website between an account's pipelines; a local one has one home.
				if (p.method === "PATCH") return json({ error: "A website on this computer stays on its pipeline" }, 400);
			} else if (sub === "refresh" && p.method === "POST") {
				return json({ ok: true, via: "browser", result: await refreshLocalSite(deps, id) });
			} else if (sub === "pages" && p.method === "GET") {
				if (subId) return json({ page: await readLocalSitePage(deps, id, subId) });
				return json({ pages: await listLocalSitePages(deps, id) });
			}
		}
		return json({ error: "Not found" }, 404);
	} catch (e) {
		if (e instanceof LocalSourceError) return json({ error: e.message }, e.status);
		return json({ error: e instanceof Error ? e.message : String(e) }, 500);
	}
}
