import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { extraLearnSourceForHost, extraLearnSources, learnFetch, learnRemote, learnSourceOn, readJsonCapped } from "@/lib/learn/link";
import { handleRemoteLink } from "@/lib/learn/remote-link";
import { ACTION_EDITOR_LEARN_SOURCE, type LearnSourceDef, learnPathOffered, learnSourceInfo } from "@/lib/learn/sources";
import { emptyLearnList, learnListKind, learnProxyPath, tagLearnList } from "@/lib/learn/types";
import { requestOrigin } from "@/lib/oauth/metadata";

const NO_STORE = { "Cache-Control": "private, no-store" };
const MAX_BODY = 64 * 1024;
const PASSED_HEADERS = ["content-type", "content-length", "content-range", "accept-ranges", "etag", "last-modified"];
/** The longest list another remote's answer may be. */
const MAX_REMOTE_LIST = 2 * 1024 * 1024;
/** What another remote's answer may be served as from this site's address: data and media, never a page or script. */
const REMOTE_TYPES = /^(application\/json|application\/octet-stream|video\/[\w.+-]+|audio\/[\w.+-]+|image\/(png|jpeg|webp|gif))(\s*;|$)/i;
/** On every answer passed on from another remote: nothing in it runs or frames on this site. */
const REMOTE_GUARD = { "X-Content-Type-Options": "nosniff", "Content-Security-Policy": "default-src 'none'; sandbox" };

/** Which remote a request is for: Action Editor (`/api/ae/<path>`), or an allowed one (`/api/ae/@<host>/<path>`). */
interface Target {
	source: LearnSourceDef;
	/** Its origin. */
	remote: string;
	/** True for an allowed remote other than Action Editor: its answers are not trusted. */
	extra: boolean;
	on: boolean;
	/** The path after the base. */
	segments: string[];
	name: string;
}

// The one place a request is matched to a learn source (lib/learn/sources.ts). A remote is allowed by the
// owner's `learnRemotes` setting, read through `extraLearnSourceForHost`; no host is named in this file.
function targetFor(origin: string, segments: string[]): Target {
	if (segments[0]?.startsWith("@")) {
		const source = extraLearnSourceForHost(origin, segments[0].slice(1));
		if (source?.origin) return { source, remote: source.origin, extra: true, on: true, segments: segments.slice(1), name: source.label };
		// Not an allowed remote: answered as a source that is off, with nothing sent anywhere.
		return { source: ACTION_EDITOR_LEARN_SOURCE, remote: "", extra: true, on: false, segments: segments.slice(1), name: "that site" };
	}
	return { source: ACTION_EDITOR_LEARN_SOURCE, remote: learnRemote(), extra: false, on: learnSourceOn(origin), segments, name: "Action Editor" };
}

/** Action Editor's list answers also name the other allowed remotes, so the page asks each without another request. */
function withSources(body: Record<string, unknown>, origin: string, target: Target): Record<string, unknown> {
	if (target.extra) return body;
	const more = extraLearnSources(origin);
	return more.length ? { ...body, sources: more.map(learnSourceInfo) } : body;
}

/**
 * /api/ae/<path> — Action Editor's training, community and offers for this
 * site's pages: the same routes as
 * /api/<path>, answered by actioneditor.com as the member's linked account,
 * or signed out when they have not linked (free lessons, board lists).
 * Only the routes in lib/learn/types.ts pass; the member's token stays here.
 *
 * /api/ae/@<host>/<path> — the same for another remote the owner allowed
 * (lib/learn/sources.ts, `extraLearnRemotes`): the same list of routes, the
 * member's link with THAT remote, requests through the SSRF guard, and its
 * answers served as data only. /api/ae/@<host>/link[/start|/callback] links,
 * reads and ends that account link, and `start?product=` goes on to pay on
 * that remote (lib/learn/remote-link.ts; Action Editor's own are app/api/ae/link).
 * This site's cookies are never passed on to any remote.
 */
async function handle(request: AppRequest, allSegments: string[]): Promise<Response> {
	const origin = requestOrigin(request);
	const target = targetFor(origin, allSegments);
	const { segments } = target;
	if (target.extra && segments[0] === "link") {
		// Linking and paying on an allowed remote (lib/learn/remote-link.ts); `target` is from the allow-list or off.
		return handleRemoteLink(request, origin, { on: target.on, remote: target.remote, name: target.name, id: target.source.id, step: segments.slice(1).join("/") });
	}
	const kind = learnListKind(segments);
	if (!target.on) {
		return kind
			? Response.json(withSources(emptyLearnList(kind, "off"), origin, target), { headers: NO_STORE })
			: Response.json({ error: `This site does not show ${target.extra ? "that site's" : "Action Editor's"} training.` }, { status: 404, headers: NO_STORE });
	}
	const path = learnProxyPath(request.method, segments, request.nextUrl.search);
	if (!path || !learnPathOffered(target.source.capabilities, request.method, segments.join("/"))) {
		return Response.json({ error: "Not found." }, { status: 404, headers: NO_STORE });
	}

	const write = request.method !== "GET" && request.method !== "HEAD";
	// The session cookie goes along on other sites' requests too: a write must come from this site's own page.
	if (write && request.headers.get("origin") !== origin) {
		return Response.json({ error: "This request did not come from this site." }, { status: 403, headers: NO_STORE });
	}
	let body: string | undefined;
	if (write) {
		body = await request.text().catch(() => "");
		if (body.length > MAX_BODY) return Response.json({ error: "That is too long." }, { status: 413, headers: NO_STORE });
	}

	const session = await getSessionUserForRequest(request).catch(() => null);
	const userId = session?.ok ? session.internalUserId : null;
	let got: Awaited<ReturnType<typeof learnFetch>>;
	try {
		got = await learnFetch(
			userId,
			path,
			{
				method: request.method,
				body,
				contentType: write ? request.headers.get("content-type") : null,
				range: request.headers.get("range"),
			},
			target.remote,
		);
	} catch (e) {
		console.error("[learn] proxy", target.source.id, path, e);
		return kind
			? Response.json(withSources(emptyLearnList(kind, "unavailable"), origin, target), { headers: NO_STORE })
			: Response.json({ error: `${target.name} could not be reached. Try again in a minute.` }, { status: 502, headers: NO_STORE });
	}
	const { response, linked } = got;

	if (kind) {
		if (!response.ok) {
			void response.body?.cancel().catch(() => {});
			return Response.json(withSources(emptyLearnList(kind, "unavailable"), origin, target), { headers: NO_STORE });
		}
		const list = target.extra ? await readJsonCapped(response, MAX_REMOTE_LIST) : await response.json().catch(() => null);
		return Response.json(withSources(tagLearnList(list, kind, linked, target.source.id), origin, target), { headers: NO_STORE });
	}

	// A lesson video: Action Editor answers with a short-lived address, or the bytes.
	if (response.status >= 300 && response.status < 400) {
		const location = response.headers.get("location");
		void response.body?.cancel().catch(() => {});
		if (!location) return Response.json({ error: "Video not found." }, { status: 404, headers: NO_STORE });
		const to = new URL(location, target.remote);
		if (target.extra && to.protocol !== "https:") return Response.json({ error: "Video not found." }, { status: 404, headers: NO_STORE });
		return new Response(null, { status: 302, headers: { Location: to.toString(), ...NO_STORE } });
	}
	const headers = new Headers(NO_STORE);
	for (const name of PASSED_HEADERS) {
		const v = response.headers.get(name);
		if (v) headers.set(name, v);
	}
	if (target.extra) {
		if (!REMOTE_TYPES.test(headers.get("content-type") ?? "")) headers.set("content-type", "application/octet-stream");
		for (const [name, value] of Object.entries(REMOTE_GUARD)) headers.set(name, value);
	}
	if (request.method === "HEAD") void response.body?.cancel().catch(() => {});
	return new Response(request.method === "HEAD" ? null : response.body, { status: response.status, headers });
}

type Ctx = { params: Promise<{ path: string[] }> };

export async function GET(request: AppRequest, { params }: Ctx) {
	return handle(request, (await params).path);
}
export async function HEAD(request: AppRequest, { params }: Ctx) {
	return handle(request, (await params).path);
}
export async function POST(request: AppRequest, { params }: Ctx) {
	return handle(request, (await params).path);
}
export async function PATCH(request: AppRequest, { params }: Ctx) {
	return handle(request, (await params).path);
}
export async function DELETE(request: AppRequest, { params }: Ctx) {
	return handle(request, (await params).path);
}
