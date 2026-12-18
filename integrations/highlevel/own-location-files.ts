/**
 * Which media ids are files in a HighLevel location of a person's own, as
 * HighLevel itself answers now.
 *
 * The caller hands in the locations and the ids. The locations are server
 * rows: an active location on a connection the person is a member of, never
 * the shared location, never one a request, a manifest or a file URL named
 * (`ownHighLevelLocations`). Each is asked with its own token, so HighLevel
 * answers for that location alone, and an id counts only when the answer
 * lists it as a file there. Nothing else is taken: not a name, not a URL, not
 * a folder a client named.
 *
 * Reads only: GET /medias/files. No folder is made, nothing is written, here
 * or in HighLevel. The token may be refreshed on the way, as for every read
 * the app makes of a location (lib/ghl/index.ts getValidLocationToken saves the new
 * pair on the location's row).
 *
 * Bounded. A page is one request of up to 1,000 rows, newest first (HighLevel
 * answers that many, measured 2026-11-17; after it refuses the size, its
 * documented 100):
 *   1. the files HighLevel lists for the location with no folder named (the
 *      root, where an upload link's upload lands: app/api/upload-link/reserve
 *      gives no folder in the person's own location);
 *   2. then the folders, breadth first from the root, each folder's files
 *      after it is found, at most `maxDepth` levels down;
 *   3. locations in the order given (newest first, so the one uploads go to
 *      comes first), at most `maxLocations`.
 * It stops as soon as every id is found, after `budget` requests in all, and
 * at `deadlineMs`. A refusal (a 429 above all), a failure, the budget or the
 * deadline ends the asking: the ids not found are then unknown, not absent
 * (`unfinished` says why), and the caller leaves them unproven for a later
 * try. `circuit`, shared by the calls of one run, stops every later call
 * after a 429.
 */

/** A HighLevel location of the person's own, as the server holds it. */
export interface OwnLocation {
	/** ghl_locations.id: the row whose token asks. */
	rowId: string;
	/** The HighLevel location id. */
	locationId: string;
}

/** One page of GET /medias/files in one location. */
export interface MediaPageRequest {
	token: string;
	locationId: string;
	kind: "file" | "folder";
	/** Null: no folder named, HighLevel's own listing of the location. */
	parentId: string | null;
	offset: number;
	limit: number;
	/** When the request is given up on (ms). */
	timeoutMs: number;
}

export type MediaPageAnswer = { ok: true; rows: Record<string, unknown>[] } | { ok: false; status: number };

/** Asks HighLevel for one page; never throws (a failure is status 0). */
export type MediaPage = (req: MediaPageRequest) => Promise<MediaPageAnswer>;

export interface OwnLocationsAnswer {
	/** The ids HighLevel listed as files in one of the locations asked. */
	found: Set<string>;
	/** HighLevel requests made (pages), tokens not counted. */
	requests: number;
	/**
	 * Set when some id was not found and the asking stopped before every
	 * location was listed whole: a 429, a failure, the budget, a location not
	 * asked, a folder too deep or too large. Those ids may still be there.
	 */
	unfinished?: string;
}

export interface AskOptions {
	/** HighLevel requests at most, over every location (LIVE_SAVE_BUDGET). */
	budget?: number;
	/** Locations asked at most, in the order given (MAX_LOCATIONS). */
	maxLocations?: number;
	/** Folder levels walked below the root (4, as a walk of My Files). */
	maxDepth?: number;
	/** Pages of one folder's listing at most (20). */
	maxPages?: number;
	/** No request is sent after this long (ms) from the start, and none outlives it. Unset: no deadline. */
	deadlineMs?: number;
	/** Shared by the calls of one run: after a 429, nothing more is asked. */
	circuit?: { stopped?: string };
	/** A location's token by its row (lib/ghl/index.ts getValidLocationToken). */
	token?: (rowId: string) => Promise<string>;
	/** One page of HighLevel's answer (mediaPage). */
	page?: MediaPage;
	/** The clock the deadline is read from. */
	now?: () => number;
}

/** Requests a manifest's save may spend: the save waits for them. */
export const LIVE_SAVE_BUDGET = 12;
/** How long a manifest's save waits for HighLevel at most. */
export const LIVE_SAVE_DEADLINE_MS = 30_000;
/** Requests the join script spends on one manifest unless told otherwise. */
export const SCRIPT_BUDGET = 40;
/** Own locations asked, newest first. Our own listings cover every one. */
export const MAX_LOCATIONS = 5;
/** Folder levels below the root, as a walk of My Files (lib/media/access.ts). */
const MAX_DEPTH = 4;
const MAX_PAGES = 20;
/** Rows asked for a page: HighLevel answers 1,000 in one call (measured 2026-11-17: 2,351 files in three). */
const BIG_PAGE = 1000;
/** HighLevel's documented page size for GET /medias/files: asked after it refuses BIG_PAGE. */
const PAGE = 100;

const MEDIAS_API_VERSION = "2021-07-28";
/** A request the client gives up on. */
const REQUEST_MS = 15_000;

function idOf(row: Record<string, unknown>): string {
	return String(row.id || row._id || "").trim();
}

function said(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** GET /medias/files for one location, one page, newest first. */
export function mediaPage(fetchImpl: typeof fetch = fetch): MediaPage {
	return async (req) => {
		// Read when asked: a script loads its .env.local after its imports.
		const base = process.env.GHL_API_BASE || "https://services.leadconnectorhq.com";
		const url = new URL(`${base}/medias/files`);
		url.searchParams.set("altType", "location");
		url.searchParams.set("altId", req.locationId);
		url.searchParams.set("type", req.kind);
		url.searchParams.set("offset", String(req.offset));
		url.searchParams.set("limit", String(req.limit));
		url.searchParams.set("sortBy", "createdAt");
		url.searchParams.set("sortOrder", "desc");
		if (req.parentId) url.searchParams.set("parentId", req.parentId);
		try {
			const res = await fetchImpl(url.toString(), {
				method: "GET",
				headers: {
					Accept: "application/json",
					Authorization: `Bearer ${req.token}`,
					Version: MEDIAS_API_VERSION,
				},
				signal: AbortSignal.timeout(Math.max(1, req.timeoutMs)),
			});
			if (!res.ok) return { ok: false, status: res.status };
			const data = (await res.json()) as { files?: unknown; medias?: unknown } | null;
			const rows = data?.files ?? data?.medias ?? [];
			return {
				ok: true,
				rows: Array.isArray(rows)
					? rows.filter((r): r is Record<string, unknown> => !!r && typeof r === "object" && !Array.isArray(r))
					: [],
			};
		} catch {
			return { ok: false, status: 0 };
		}
	};
}

/** A location's token, refreshed when it is due (server only: loaded here, it reads the service keys). */
async function locationToken(rowId: string): Promise<string> {
	const { getValidLocationToken } = await import("@/lib/ghl");
	return getValidLocationToken(rowId);
}

/** Why the asking ended early: carried out of the walk, never out of askOwnLocations. */
class Stop extends Error {}

/**
 * The ids among `ids` HighLevel lists as files in one of `locations`, each
 * asked with its own token. Never throws: whatever stops it is `unfinished`.
 */
export async function askOwnLocations(
	locations: readonly OwnLocation[],
	ids: readonly string[],
	opts: AskOptions = {},
): Promise<OwnLocationsAnswer> {
	const wanted = new Set(ids.map((id) => id.trim()).filter(Boolean));
	const found = new Set<string>();
	const budget = Math.max(0, Math.floor(opts.budget ?? LIVE_SAVE_BUDGET));
	const maxLocations = Math.max(0, Math.floor(opts.maxLocations ?? MAX_LOCATIONS));
	const maxDepth = Math.max(0, Math.floor(opts.maxDepth ?? MAX_DEPTH));
	const maxPages = Math.max(1, Math.floor(opts.maxPages ?? MAX_PAGES));
	const page = opts.page ?? mediaPage();
	const tokenOf = opts.token ?? locationToken;
	const circuit = opts.circuit ?? {};
	const now = opts.now ?? Date.now;
	const started = now();
	const deadline = opts.deadlineMs != null && opts.deadlineMs >= 0 ? opts.deadlineMs : null;
	let requests = 0;
	const done = () => found.size === wanted.size;
	const answer = (unfinished?: string): OwnLocationsAnswer => ({
		found,
		requests,
		...(unfinished && !done() ? { unfinished } : {}),
	});
	if (!wanted.size) return answer();
	if (circuit.stopped) return answer(circuit.stopped);

	/** Rows asked a page: BIG_PAGE until HighLevel refuses it, then PAGE for the rest of this check. */
	let size = BIG_PAGE;
	/** One page; "too big" when HighLevel refused the size (the request still counts). */
	const ask = async (req: Omit<MediaPageRequest, "timeoutMs">): Promise<Record<string, unknown>[] | "too big"> => {
		if (requests >= budget) throw new Stop(`stopped after ${budget} HighLevel requests`);
		const left = deadline === null ? REQUEST_MS : deadline - (now() - started);
		if (left <= 0) throw new Stop(`stopped after ${Math.round((deadline ?? 0) / 1000)} s`);
		requests++;
		const got = await page({ ...req, timeoutMs: Math.min(REQUEST_MS, left) }).catch(
			(): MediaPageAnswer => ({ ok: false, status: 0 }),
		);
		if (got.ok) return got.rows;
		if ((got.status === 400 || got.status === 422) && req.limit > PAGE) return "too big";
		if (got.status === 429) {
			circuit.stopped = "HighLevel answered 429 (rate limit)";
			throw new Stop(circuit.stopped);
		}
		throw new Stop(got.status ? `HighLevel answered ${got.status}` : "HighLevel could not be reached");
	};

	/**
	 * Every page of one listing (null parent: the location's own), each row
	 * handed to `each`; a files listing stops once every id is found. A page
	 * shorter than asked ends it, unless it holds exactly HighLevel's
	 * documented 100 (it may have answered no more than that); a page with no
	 * id not seen before ends it too, as the app's own listing does
	 * (lib/ghl/media-list.ts). Null when it was read to its end (or every id
	 * found), else why not.
	 */
	const pages = async (
		locationId: string,
		token: string,
		kind: "file" | "folder",
		parentId: string | null,
		each: (row: Record<string, unknown>, id: string) => void,
	): Promise<string | null> => {
		const seen = new Set<string>();
		let offset = 0;
		for (let p = 0; p < maxPages; ) {
			const rows = await ask({ token, locationId, kind, parentId, offset, limit: size });
			if (rows === "too big") {
				size = PAGE;
				continue;
			}
			p++;
			let added = 0;
			for (const row of rows) {
				const id = idOf(row);
				if (!id || seen.has(id)) continue;
				seen.add(id);
				added++;
				each(row, id);
			}
			offset += rows.length;
			const short = rows.length < size && !(size > PAGE && rows.length === PAGE);
			if ((kind === "file" && done()) || short || added === 0) return null;
		}
		return `a folder holds more than ${offset} ${kind}s`;
	};

	/** One folder's files: a row counts when it is a file and an id asked for. */
	const files = (locationId: string, token: string, parentId: string | null) =>
		pages(locationId, token, "file", parentId, (row, id) => {
			if (row.type !== "folder" && wanted.has(id)) found.add(id);
		});

	/** One folder's folders. */
	const folders = async (locationId: string, token: string, parentId: string | null) => {
		const ids: string[] = [];
		const cut = await pages(locationId, token, "folder", parentId, (row, id) => {
			// HighLevel has been seen listing a folder as its own child.
			if (row.type === "folder" && id !== parentId) ids.push(id);
		});
		return { ids, cut };
	};

	/** Null when the location was listed whole (or every id found), else why not. */
	const walk = async (locationId: string, token: string): Promise<string | null> => {
		let cut = await files(locationId, token, null);
		if (done()) return null;
		const seen = new Set<string>();
		let frontier: Array<string | null> = [null];
		for (let depth = 0; depth < maxDepth && frontier.length; depth++) {
			const next: string[] = [];
			for (const parent of frontier) {
				const listed = await folders(locationId, token, parent);
				cut = cut ?? listed.cut;
				for (const id of listed.ids) {
					if (seen.has(id)) continue;
					seen.add(id);
					const inner = await files(locationId, token, id);
					cut = cut ?? inner;
					if (done()) return null;
					next.push(id);
				}
			}
			frontier = next;
		}
		if (frontier.length) cut = cut ?? `folders more than ${maxDepth} levels deep were not listed`;
		return cut;
	};

	const asked = locations.slice(0, maxLocations);
	let unfinished: string | undefined =
		locations.length > asked.length ? `${locations.length - asked.length} of its ${locations.length} locations were not asked` : undefined;
	for (const location of asked) {
		if (done()) break;
		let token: string;
		try {
			token = await tokenOf(location.rowId);
		} catch (err) {
			unfinished = unfinished ?? `a location's token could not be had (${said(err)})`;
			continue;
		}
		try {
			const cut = await walk(location.locationId, token);
			unfinished = unfinished ?? cut ?? undefined;
		} catch (err) {
			// A refusal, the budget or the deadline ends the asking: nothing more is sent.
			return answer(err instanceof Stop ? err.message : `the check failed (${said(err)})`);
		}
	}
	return answer(unfinished);
}
