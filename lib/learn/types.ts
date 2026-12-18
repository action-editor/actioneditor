/**
 * Action Editor's training and community on another site: the rules both the server and the page read. Pure.
 *
 * A site's own courses and boards come from /api/training and /api/community. Action
 * Editor's come from the same routes on actioneditor.com, through this site's
 * server at /api/ae/<same path> (lib/learn/link.ts), which adds the member's
 * `learn` token when they linked their account. The token never reaches the page.
 */

import { ACTION_EDITOR_SOURCE, type LearnSource, learnSourceApiBase } from "./sources";

export { ACTION_EDITOR_SOURCE, DEFAULT_LEARN_REMOTE, isLearnRemote, type LearnSource } from "./sources";

/** The base the page calls for a course's or board's routes (lib/learn/sources.ts). */
export function learnApiBase(source: LearnSource | null | undefined): string {
	return learnSourceApiBase(source);
}

const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** The routes passed on to Action Editor, by method. Anything else is refused. */
const ROUTES: readonly { methods: readonly string[]; path: RegExp }[] = [
	{ methods: ["GET"], path: /^training$/ },
	{ methods: ["GET"], path: /^training\/search$/ },
	{ methods: ["GET"], path: new RegExp(`^training/lessons/${UUID}$`, "i") },
	{ methods: ["GET", "HEAD"], path: new RegExp(`^training/media/${UUID}$`, "i") },
	{ methods: ["POST"], path: /^training\/progress$/ },
	{ methods: ["GET"], path: /^community$/ },
	{ methods: ["GET", "POST"], path: new RegExp(`^community/boards/${UUID}$`, "i") },
	{ methods: ["GET", "POST"], path: new RegExp(`^community/threads/${UUID}$`, "i") },
	{ methods: ["PATCH", "DELETE"], path: new RegExp(`^community/posts/${UUID}$`, "i") },
	{ methods: ["POST"], path: new RegExp(`^community/posts/${UUID}/report$`, "i") },
	{ methods: ["GET"], path: /^access\/offers$/ },
];

/**
 * The path on Action Editor for `/api/ae/<segments>`, or null when it is not one
 * of the routes above. Query strings pass on only for reads. The same list
 * holds for every remote source (`/api/ae/@<host>/<segments>`).
 */
export function learnProxyPath(method: string, segments: readonly string[], search: string): string | null {
	const path = segments.join("/");
	if (segments.some((s) => !s || s === "." || s === "..")) return null;
	const m = method.toUpperCase();
	const route = ROUTES.find((r) => r.methods.includes(m) && r.path.test(path));
	if (!route) return null;
	const query = (m === "GET" || m === "HEAD") && search && search !== "?" ? (search.startsWith("?") ? search : `?${search}`) : "";
	return `/api/${path}${query}`;
}

/** Whether a list answer gets its items marked (the page tells sources apart by it). */
export function learnListKind(segments: readonly string[]): "courses" | "boards" | null {
	if (segments.length !== 1) return null;
	return segments[0] === "training" ? "courses" : segments[0] === "community" ? "boards" : null;
}

/**
 * Marks a remote source's courses or boards with their source (Action Editor's
 * unless another is named) and says whether this member is linked. Owners of
 * this site are never owners there.
 */
export function tagLearnList(
	body: unknown,
	kind: "courses" | "boards",
	linked: boolean,
	source: LearnSource = ACTION_EDITOR_SOURCE,
): Record<string, unknown> {
	const data = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
	const items = Array.isArray(data[kind]) ? (data[kind] as unknown[]) : [];
	return {
		...data,
		[kind]: items
			.filter((i): i is Record<string, unknown> => !!i && typeof i === "object")
			.map((i) => ({ ...i, source })),
		owner: false,
		linked,
	};
}

/** The empty list when Action Editor is off here or cannot be reached: the rail shows this site's own. */
export function emptyLearnList(kind: "courses" | "boards", why: "off" | "unavailable"): Record<string, unknown> {
	return { [kind]: [], signedIn: false, owner: false, linked: false, [why]: true };
}

/** The product a popup should unlock after linking: an access product id, or null. */
export function unlockProductParam(raw: string | null | undefined): string | null {
	return raw && /^access_[0-9a-f-]{36}$/i.test(raw) ? raw : null;
}
