/**
 * A public feed or page read by the tab that is open, with no server of ours
 * in between. Two ways, tried in this order; the first that answers wins:
 *
 * 1. The desktop app (`window.actionEditorDesktop.web.fetch`): its main
 *    process sends the request, so a site's CORS headers do not matter.
 * 2. A plain `fetch` from the page. It reads only what the site allows a
 *    browser to read (`Access-Control-Allow-Origin`); for the rest it fails
 *    at once, with nothing sent that carries the user's cookies.
 *
 * When both fail the caller's job fails. Our server reads no feed and no
 * website: a feed's check ends there, with the desktop app named as the way
 * to read it (lib/rss/poll.ts), and a website's pages go to the owner's own
 * Hugging Face machine when one is up (lib/website/refresh.ts).
 */

import { publicSiteUrl } from "@/lib/site/public-site";
import { desktopBridge } from "../desktop/bridge";
import { plansOnSale } from "../plan/tiers";
import { PUBLIC_DOC_MAX_BYTES, feedTooLargeMessage } from "./types";

export type TabFetchVia = "desktop" | "direct";

export interface TabFetchResult {
	ok: boolean;
	status?: number;
	body?: string;
	etag?: string | null;
	lastModified?: string | null;
	contentType?: string | null;
	notModified?: boolean;
	error?: string;
	/** Which way answered. Absent when neither did. */
	via?: TabFetchVia;
}

export interface TabFetchOptions {
	etag?: string | null;
	lastModified?: string | null;
	timeoutMs?: number;
	/** The largest document to accept. A feed passes its own setting; anything else gets 5 MB. */
	maxBytes?: number;
}

/** Stand-ins for the two ways, for tests. `null` means "not there". */
export interface TabFetchDeps {
	desktop?: ((url: string, opts: { etag: string | null; lastModified: string | null; maxBytes?: number }) => Promise<TabFetchResult>) | null;
	fetchImpl?: typeof fetch | null;
}

/**
 * Our upgrade page, written out in the messages that name it; the editor
 * shows it as a link (packages/actioneditor-editor/editor/SourceErrorText.tsx).
 */
export function upgradePageUrl(): string {
	return publicSiteUrl(UPGRADE_PAGE_PATH);
}
export const UPGRADE_PAGE_PATH = "/upgrade";

/**
 * `clause` (the "upgrade at <the upgrade page>" part of a message) while a plan
 * is on sale, else nothing: none is sold since 2026-12-11 (lib/plan/tiers.ts
 * UPGRADE_TIERS), so the message keeps only the free ways.
 */
export function upgradeClause(clause: string): string {
	return plansOnSale() ? clause : "";
}

/** What the caller is told when neither way could read the address. */
export const TAB_CANNOT_READ = "This site does not let a browser tab read it";

/**
 * Hosts a tab must not be sent to: this computer and private networks. The
 * address comes from a pipeline, which another member may have written.
 */
export function isBlockedTabHost(hostname: string): boolean {
	const host = String(hostname || "")
		.toLowerCase()
		.replace(/^\[|\]$/g, "");
	if (!host) return true;
	if (
		host === "localhost" ||
		host.endsWith(".localhost") ||
		host.endsWith(".local") ||
		host === "metadata.google.internal" ||
		host === "metadata.google.com"
	) {
		return true;
	}
	if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(host) || /^172\.(1[6-9]|2\d|3[0-1])\./.test(host)) return true;
	if (host.includes(":")) {
		// IPv6: loopback, unspecified, unique-local, link-local, IPv4-mapped.
		return host === "::1" || host === "::" || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith("::ffff:");
	}
	return false;
}

/** The parsed address when a tab may fetch it, or why not. */
export function tabFetchTarget(raw: string): { url: URL } | { error: string } {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return { error: "Not a valid URL" };
	}
	if (url.protocol !== "http:" && url.protocol !== "https:") return { error: "Feed URL must be http or https" };
	if (url.username || url.password) return { error: "A URL with a user name or password is not allowed" };
	if (isBlockedTabHost(url.hostname)) return { error: "That host is not allowed" };
	return { url };
}

/**
 * Whether a full answer is the document already held. A plain fetch cannot
 * send `If-None-Match` (a site that allows simple requests only would refuse
 * it), so the validators are compared afterwards. `Last-Modified` is always
 * readable across origins; `ETag` only where the site exposes it.
 */
export function sameAsHeld(
	held: { etag?: string | null; lastModified?: string | null },
	got: { etag: string | null; lastModified: string | null },
): boolean {
	if (held.etag && got.etag) return held.etag === got.etag;
	return !!held.lastModified && !!got.lastModified && held.lastModified === got.lastModified;
}

async function fetchDirect(url: URL, opts: TabFetchOptions, fetchImpl: typeof fetch): Promise<TabFetchResult> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 15_000);
	try {
		// No headers of our own: a header outside the CORS-safelisted few makes
		// the browser ask permission first, and most sites that allow a plain
		// GET do not answer that question.
		const res = await fetchImpl(url.toString(), {
			method: "GET",
			mode: "cors",
			credentials: "omit",
			redirect: "follow",
			cache: "no-cache",
			referrerPolicy: "no-referrer",
			signal: controller.signal,
		});
		if (res.url) {
			const landed = tabFetchTarget(res.url);
			if ("error" in landed) return { ok: false, error: landed.error };
		}
		if (!res.ok) return { ok: false, status: res.status, error: `Feed returned HTTP ${res.status}` };
		const buf = await res.arrayBuffer();
		const maxBytes = opts.maxBytes ?? PUBLIC_DOC_MAX_BYTES;
		if (buf.byteLength > maxBytes) return { ok: false, error: feedTooLargeMessage(maxBytes) };
		const etag = res.headers.get("etag");
		const lastModified = res.headers.get("last-modified");
		const notModified = sameAsHeld(opts, { etag, lastModified });
		return {
			ok: true,
			status: res.status,
			body: notModified ? "" : new TextDecoder("utf-8").decode(buf),
			etag,
			lastModified,
			contentType: res.headers.get("content-type"),
			notModified,
			via: "direct",
		};
	} catch (e) {
		// A CORS refusal, a blocked http address on an https page and a dead
		// host all arrive as the same TypeError; the page is told no more.
		if (e instanceof Error && e.name === "AbortError") return { ok: false, error: "Feed request timed out" };
		return { ok: false, error: TAB_CANNOT_READ };
	} finally {
		clearTimeout(timer);
	}
}

function desktopFetch(): TabFetchDeps["desktop"] {
	const web = desktopBridge()?.web;
	if (!web || typeof web.fetch !== "function") return null;
	return (url, o) => web.fetch(url, o);
}

/**
 * Read a public feed or page from this tab. Never throws: `ok: false` carries
 * the reason, which is the site's own answer (an HTTP status) when one way
 * reached the site, and TAB_CANNOT_READ when neither could.
 */
export async function fetchPublicInTab(url: string, opts: TabFetchOptions = {}, deps: TabFetchDeps = {}): Promise<TabFetchResult> {
	const target = tabFetchTarget(url);
	if ("error" in target) return { ok: false, error: target.error };
	const validators = { etag: opts.etag ?? null, lastModified: opts.lastModified ?? null, ...(opts.maxBytes ? { maxBytes: opts.maxBytes } : {}) };
	let failure: TabFetchResult | null = null;
	// A site's own refusal (404, 403) says more than "a tab cannot read it".
	const keep = (r: TabFetchResult) => {
		if (!failure || (r.status && !failure.status)) failure = r;
	};

	const desktop = deps.desktop === undefined ? desktopFetch() : deps.desktop;
	if (desktop) {
		const r = await desktop(target.url.toString(), validators).catch(
			(e): TabFetchResult => ({ ok: false, error: e instanceof Error ? e.message : String(e) }),
		);
		if (r?.ok) return { ...r, via: "desktop" };
		if (r) keep(r);
	}

	const fetchImpl = deps.fetchImpl === undefined ? (typeof fetch === "function" ? fetch : null) : deps.fetchImpl;
	if (fetchImpl) {
		const r = await fetchDirect(target.url, opts, fetchImpl);
		if (r.ok) return r;
		keep(r);
	}

	return failure ?? { ok: false, error: TAB_CANNOT_READ };
}
