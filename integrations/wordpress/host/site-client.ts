/**
 * The WordPress host surface's client for one site's REST routes
 * (namespace action-editor/v1, served by the Action Editor plugin). Every
 * call goes from this browser straight to the site, with the session token
 * the site put in the address fragment when it opened the editor.
 */

export const WP_TOKEN_HEADER = "X-ActionEditor-Token";

export interface WpLaunch {
	/** The site's REST base for the plugin: pretty (/wp-json/action-editor/v1) or plain (?rest_route=/action-editor/v1). */
	rest: string;
	token: string;
	attachment: number;
	/** The site project this launch opens (0: none). */
	project?: number;
	site: string;
	/**
	 * A site-signed launch token (integrations/hosts/launch-token.ts), single use,
	 * present only on the launch read from the address itself. Never stored.
	 */
	launchToken?: string;
}

/** The tiers a launch token can ask for (integrations/hosts/launch-token.ts). */
export type WpCloudTier = "free" | "site" | "own";

export interface WpMediaItem {
	id: number;
	title: string;
	mime: string;
	url: string;
	size: number;
	date: number;
	/** A small preview address (images, or a video with cover art). Older plugins leave these out. */
	thumb?: string | null;
	width?: number | null;
	height?: number | null;
	duration?: number | null;
	/** The site project an editor upload was saved for. */
	project?: number | null;
}

/** What this user may do on the site (GET /session `can`). Older plugins leave it out. */
export interface WpCan {
	cloud: boolean;
	upload: boolean;
	share: boolean;
	publish: boolean;
}

export interface WpSession {
	site: string;
	user: { id: number; name: string };
	attachment: WpMediaItem | null;
	/** The project this launch opened, when the site launched one. */
	project?: { id: number } | null;
	can?: WpCan;
	chunkBytes: number;
	/** Largest file the editor may save to the site; 0 = no limit there. */
	maxUploadBytes?: number;
	accountMode?: string;
	expires: number;
	wordpress: string;
}

export type WpMediaType = "video" | "image" | "audio";

export interface WpMediaQuery {
	search?: string;
	type?: WpMediaType | "";
	page?: number;
	perPage?: number;
}

export interface WpMediaPage {
	items: WpMediaItem[];
	total: number;
	pages: number;
	page: number;
	perPage: number;
}

export type WpProjectAccess = "owner" | "editor" | "viewer";

/** A project saved on the site (custom post type ae_project). */
export interface WpProject {
	id: number;
	name: string;
	/** Milliseconds; strictly increasing on every save. */
	modified: number;
	created: number;
	owner: { id: number; name: string };
	access: WpProjectAccess;
}

export interface WpProjectWithEdit extends WpProject {
	edit: Record<string, unknown> | null;
}

export type WpProjectScope = "both" | "mine" | "shared" | "all";

export type WpShareAccess = "viewer" | "editor";

export interface WpShares {
	users: { id: number; name: string; access: WpShareAccess }[];
	roles: { role: string; access: WpShareAccess }[];
	canChange: boolean;
}

/** The query string of GET /media: only what differs from the site's defaults, per_page held to 1–100. */
export function wpMediaQuery(q: WpMediaQuery = {}): Record<string, string | number> {
	const out: Record<string, string | number> = {};
	const search = (q.search ?? "").trim();
	if (search) out.search = search;
	if (q.type) out.type = q.type;
	if (q.page && q.page > 1) out.page = Math.floor(q.page);
	if (q.perPage) out.per_page = Math.min(100, Math.max(1, Math.floor(q.perPage)));
	return out;
}

/** Reads what the site put after the # when it opened the editor. Null when it is not a launch address. */
export function parseWpLaunch(hash: string): WpLaunch | null {
	const params = new URLSearchParams(hash.replace(/^#/, ""));
	const rest = params.get("rest") ?? "";
	const token = params.get("token") ?? "";
	if (!/^[a-f0-9]{64}$/.test(token)) return null;
	let url: URL;
	try {
		url = new URL(rest);
	} catch {
		return null;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return null;
	const launchToken = params.get("launch") ?? "";
	return {
		rest: url.toString(),
		token,
		attachment: Number(params.get("attachment")) || 0,
		project: Number(params.get("project")) || 0,
		site: params.get("site") ?? url.host,
		...(isSiteSignedToken(launchToken) ? { launchToken } : {}),
	};
}

/** The shape of a site-signed token: two base64url segments (payload "." signature). */
export function isSiteSignedToken(value: unknown): value is string {
	return typeof value === "string" && value.length <= 4096 && /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value);
}

/**
 * The address of one route. A site without pretty permalinks carries the
 * route inside the query (?rest_route=/action-editor/v1), so the path is
 * appended there and the route's own parameters follow with &.
 */
export function wpRouteUrl(rest: string, path: string, query: Record<string, string | number> = {}): string {
	const url = new URL(rest);
	const plain = url.searchParams.get("rest_route");
	if (plain !== null) {
		url.searchParams.set("rest_route", plain.replace(/\/$/, "") + path);
	} else {
		url.pathname = url.pathname.replace(/\/$/, "") + path;
	}
	for (const [key, value] of Object.entries(query)) url.searchParams.set(key, String(value));
	return url.toString();
}

export class WpSiteError extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly code: string = "",
	) {
		super(message);
	}
}

/** PUT /projects/{id} with a stale `ifModified`: someone else saved the project after this copy was read. */
export class WpConflictError extends WpSiteError {
	constructor(
		message: string,
		/** The project's `modified` on the site now. */
		readonly modified: number,
	) {
		super(message, 409, "actioneditor_conflict");
	}
}

/** The typed error for a site's error body ({code, message, data:{status}}). */
export function wpErrorFromBody(status: number, body: unknown): WpSiteError {
	const b = (body && typeof body === "object" ? body : {}) as {
		code?: unknown;
		message?: unknown;
		modified?: unknown;
		data?: { modified?: unknown } | null;
	};
	const message = typeof b.message === "string" && b.message ? b.message : `The site answered ${status}.`;
	const code = typeof b.code === "string" ? b.code : "";
	if (status === 409 && code === "actioneditor_conflict") {
		const modified = Number(b.modified ?? b.data?.modified) || 0;
		return new WpConflictError(message, modified);
	}
	return new WpSiteError(message, status, code);
}

async function readError(res: Response): Promise<WpSiteError> {
	let body: unknown = null;
	try {
		body = await res.json();
	} catch {
		// Not JSON: the status line is all there is.
	}
	return wpErrorFromBody(res.status, body);
}

/** Reads a response body in parts, reporting bytes as they arrive. */
async function readBlob(res: Response, onProgress?: (got: number, total: number) => void): Promise<Blob> {
	const total = Number(res.headers.get("Content-Length")) || 0;
	if (!onProgress || !res.body) return res.blob();
	const reader = res.body.getReader();
	const parts: BlobPart[] = [];
	let got = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) break;
		parts.push(value as Uint8Array<ArrayBuffer>);
		got += value.byteLength;
		onProgress(got, total);
	}
	return new Blob(parts, { type: res.headers.get("Content-Type") ?? "" });
}

export function createWpSiteClient(launch: WpLaunch) {
	const headers = { [WP_TOKEN_HEADER]: launch.token };

	async function json<T>(path: string, init: RequestInit = {}, query: Record<string, string | number> = {}): Promise<T> {
		const res = await fetch(wpRouteUrl(launch.rest, path, query), {
			...init,
			// The site's own cookies stay out of it: the token is the whole identity.
			credentials: "omit",
			headers: { ...headers, ...(init.headers ?? {}) },
		});
		if (!res.ok) throw await readError(res);
		return (await res.json()) as T;
	}

	/**
	 * A fresh site-signed token from one of the site routes added for cloud
	 * work. Null when the site's plugin has no such route (404, today's plugin)
	 * or answers without a token.
	 */
	async function siteToken(path: string, body: Record<string, unknown>): Promise<string | null> {
		const res = await fetch(wpRouteUrl(launch.rest, path), {
			method: "POST",
			credentials: "omit",
			headers: { ...headers, "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		if (res.status === 404) return null;
		if (!res.ok) throw await readError(res);
		const answer = (await res.json().catch(() => null)) as { token?: unknown } | null;
		return isSiteSignedToken(answer?.token) ? answer.token : null;
	}

	return {
		session: () => json<WpSession>("/session"),

		/** POST {rest}/launch-token: a new launch token for this user (the last one was used up). */
		launchToken: (opts: { tier?: WpCloudTier } = {}) => siteToken("/launch-token", opts.tier ? { tier: opts.tier } : {}),

		/** POST {rest}/link-token: a link token (purpose "link") for this user. */
		linkToken: () => siteToken("/link-token", {}),
		media: () => json<{ items: WpMediaItem[] }>("/media").then((r) => r.items),

		/** GET {rest}/media: one page of the Media Library (a user who cannot edit others' posts sees their own uploads). */
		async mediaPage(q: WpMediaQuery = {}): Promise<WpMediaPage> {
			const r = await json<Partial<WpMediaPage> & { items?: WpMediaItem[] }>("/media", {}, wpMediaQuery(q));
			const items = Array.isArray(r.items) ? r.items : [];
			return {
				items,
				total: Number(r.total) || items.length,
				pages: Math.max(1, Number(r.pages) || 1),
				page: Number(r.page) || q.page || 1,
				perPage: Number(r.perPage) || q.perPage || items.length,
			};
		},

		/** GET {rest}/projects: the projects this user can open, newest save first. */
		projects: (scope: WpProjectScope = "both") =>
			json<{ items: WpProject[]; total: number }>("/projects", {}, scope === "both" ? {} : { scope }).then((r) =>
				Array.isArray(r.items) ? r.items : [],
			),

		project: (id: number) => json<WpProjectWithEdit>(`/projects/${id}`),

		/** POST {rest}/projects: a new project owned by this user. */
		createProject: (body: { name?: string; edit?: Record<string, unknown> }) =>
			json<WpProject>("/projects", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			}),

		/**
		 * PUT {rest}/projects/{id}. With `ifModified`, a project someone saved
		 * since throws WpConflictError instead of being overwritten.
		 */
		updateProject: (id: number, body: { name?: string; edit?: Record<string, unknown>; ifModified?: number }) =>
			json<WpProject>(`/projects/${id}`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			}),

		deleteProject: (id: number) => json<{ deleted: boolean; id: number }>(`/projects/${id}`, { method: "DELETE" }),

		shares: (id: number) => json<WpShares>(`/projects/${id}/shares`),

		/** PUT {rest}/projects/{id}/shares: replaces every share. */
		setShares: (
			id: number,
			body: { users: { id: number; access: WpShareAccess }[]; roles: { role: string; access: WpShareAccess }[] },
		) =>
			json<WpShares>(`/projects/${id}/shares`, {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			}),

		/** GET {rest}/users: people a project can be shared with (the caller left out). */
		users: (search = "") =>
			json<{ users: { id: number; name: string }[] }>("/users", {}, search.trim() ? { search: search.trim() } : {}).then(
				(r) => (Array.isArray(r.users) ? r.users : []),
			),

		/** A file address a media element can load by itself (it cannot send the header). */
		fileUrl: (id: number) => wpRouteUrl(launch.rest, `/media/${id}/file`, { t: launch.token }),

		/** The file's bytes, or one range of them. */
		async fileBytes(
			id: number,
			range?: { start: number; end: number } | null,
			onProgress?: (got: number, total: number) => void,
		): Promise<Blob> {
			const res = await fetch(wpRouteUrl(launch.rest, `/media/${id}/file`), {
				credentials: "omit",
				headers: range ? { ...headers, Range: `bytes=${range.start}-${range.end}` } : headers,
			});
			if (!res.ok) throw await readError(res);
			return readBlob(res, onProgress);
		},

		/** Sends a file to the site's Media Library in parts the site can accept. */
		async upload(
			file: Blob,
			name: string,
			opts: { source?: number; project?: number; onProgress?: (sent: number, total: number) => void } = {},
		): Promise<WpMediaItem> {
			const started = await json<{ upload: string; chunkBytes: number }>("/uploads", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					name,
					size: file.size,
					source: opts.source ?? 0,
					...(opts.project ? { project: opts.project } : {}),
				}),
			});
			let offset = 0;
			while (offset < file.size) {
				const part = file.slice(offset, offset + started.chunkBytes);
				const res = await fetch(wpRouteUrl(launch.rest, `/uploads/${started.upload}/chunk`, { offset }), {
					method: "POST",
					credentials: "omit",
					headers: { ...headers, "Content-Type": "application/octet-stream" },
					body: part,
				});
				// 409: the site already has this part (an answer was lost). It says how far it got.
				if (!res.ok && res.status !== 409) throw await readError(res);
				offset = ((await res.json()) as { received: number }).received;
				opts.onProgress?.(offset, file.size);
			}
			return json<WpMediaItem>(`/uploads/${started.upload}/finish`, { method: "POST" });
		},
	};
}

export type WpSiteClient = ReturnType<typeof createWpSiteClient>;
