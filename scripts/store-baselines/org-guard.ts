/**
 * Which turbopuffer organization a key belongs to, told by what it holds.
 *
 * Production's organization holds the app's live namespaces full: every
 * indexed file's look windows (source-look-clip-v1, live since 2026-11-14)
 * and its people (source-*-people-v1, source-speaker-v1). The Dev
 * organization holds the same names with the tests' leftovers, which the
 * tests delete (0 rows in each on 2026-11-16). A key whose organization holds
 * more than LIVE_ROWS_MAX rows in them is taken for production; one whose
 * namespaces cannot be listed or read is unknown. A trial writes only to a
 * Dev organization (`assertDevOrganization`); a capture that reads the
 * store's parts of find-similar wants production's (`checkOrganization`).
 *
 * Records are kept by account now (lib/source/store/account.ts): each live
 * name is also counted in every account's own namespace of that name
 * (`a<24 hex>-<name>`). And production's organization is marked, with a
 * namespace of its own (`PRODUCTION_MARKER`, written by
 * scripts/delete-shared-namespaces.ts before it removes the old shared
 * namespaces), so it stays told apart once those are gone and however few
 * rows its accounts hold. An organization with the marker is production's.
 * Never prints or keeps the key.
 */

export const LIVE_NAMESPACES = [
	"source-look-clip-v1",
	"source-face-v1",
	"source-appearance-v1",
	"source-face-people-v1",
	"source-appearance-people-v1",
	"source-speaker-v1",
	"source-text-v1",
	"source-card-v1",
	"source-card-v2",
] as const;

/** The namespace whose presence says "production's organization". One row, never read by the app. */
export const PRODUCTION_MARKER = "ae-production-organization";

/** A live name, or an account's own namespace of one. */
const ACCOUNT_LIVE = new RegExp(`^(?:a[0-9a-f]{24}-)?(?:${LIVE_NAMESPACES.join("|")})$`);
export const isLiveName = (name: string): boolean => ACCOUNT_LIVE.test(name);
/** The most namespaces sized in one check: past it, with no verdict, the organization is unknown. */
const SIZED_MAX = 500;

/** Rows across the live namespaces past which an organization is production's. */
export const LIVE_ROWS_MAX = 5_000;
const PAGE = 1000;
const PAGES = 20;
const TIMEOUT_MS = 10_000;

type Env = Record<string, string | undefined>;
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

export interface OrgCheck {
	org: "dev" | "production" | "unknown";
	namespaces: number;
	live: Array<{ name: string; rows: number; bytes: number }>;
	liveRows: number;
	why: string;
}

export class OrgGuardError extends Error {
	constructor(
		message: string,
		readonly check: OrgCheck,
	) {
		super(message);
		this.name = "OrgGuardError";
	}
}

type Got = { ok: boolean; status: number; json: Record<string, unknown> | null };

function storeBase(env: Env): string {
	return `https://${(env.TURBOPUFFER_REGION ?? "aws-us-east-1").trim()}.turbopuffer.com`;
}

async function getJson(url: string, key: string, fetchFn: Fetch | undefined): Promise<Got> {
	try {
		const res = await (fetchFn ?? fetch)(url, { method: "GET", headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
		const text = await res.text();
		let json: Record<string, unknown> | null = null;
		try {
			json = JSON.parse(text) as Record<string, unknown>;
		} catch {
			json = null;
		}
		return { ok: res.ok, status: res.status, json };
	} catch {
		return { ok: false, status: 0, json: null };
	}
}

/** Every namespace of the key's organization, or why they could not be listed. */
export async function listNamespaces(opts: { env?: Env; fetch?: Fetch } = {}): Promise<{ names: string[]; why: string | null }> {
	const env = opts.env ?? process.env;
	const key = (env.TURBOPUFFER_API_KEY ?? "").trim();
	if (!key) return { names: [], why: "TURBOPUFFER_API_KEY is not set" };
	const base = `${storeBase(env)}/v1/namespaces`;
	const names: string[] = [];
	let cursor: string | null = null;
	for (let page = 0; page < PAGES; page++) {
		const got = await getJson(`${base}?page_size=${PAGE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`, key, opts.fetch);
		const list = got.json?.namespaces;
		if (!got.ok || !Array.isArray(list)) return { names, why: `the namespaces could not be listed (${got.status || "no answer"})` };
		for (const n of list) if (n && typeof (n as { id?: unknown }).id === "string") names.push((n as { id: string }).id);
		cursor = typeof got.json?.next_cursor === "string" && got.json.next_cursor ? got.json.next_cursor : null;
		if (!cursor) break;
		if (page === PAGES - 1) return { names, why: `more than ${PAGE * PAGES} namespaces` };
	}
	return { names, why: null };
}

/** One namespace's size, or null when it could not be read. */
export async function namespaceSize(name: string, opts: { env?: Env; fetch?: Fetch } = {}): Promise<{ rows: number; bytes: number; status: number } | null> {
	const env = opts.env ?? process.env;
	const got = await getJson(`${storeBase(env)}/v1/namespaces/${name}/metadata`, (env.TURBOPUFFER_API_KEY ?? "").trim(), opts.fetch);
	const rows = Number(got.json?.approx_row_count);
	if (!got.ok || !Number.isFinite(rows)) return null;
	return { rows, bytes: Number(got.json?.approx_logical_bytes) || 0, status: got.status };
}

export async function checkOrganization(opts: { env?: Env; fetch?: Fetch } = {}): Promise<OrgCheck> {
	const unknown = (why: string, namespaces = 0): OrgCheck => ({ org: "unknown", namespaces, live: [], liveRows: 0, why });
	const { names, why } = await listNamespaces(opts);
	if (why) return unknown(why, names.length);
	if (names.includes(PRODUCTION_MARKER)) {
		return { org: "production", namespaces: names.length, live: [], liveRows: 0, why: `${names.length} namespaces; ${PRODUCTION_MARKER} is one of them, so production's` };
	}
	const live: OrgCheck["live"] = [];
	let liveRows = 0;
	const held = () => `${names.length} namespaces; the app's live ones hold ${liveRows} rows${live.length ? ` (${live.slice(0, 12).map((n) => `${n.name} ${n.rows}`).join(", ")}${live.length > 12 ? ", ..." : ""})` : ""}`;
	// The shared names first, then every account's own namespaces of those names; enough rows settles it at once.
	const sized = [...LIVE_NAMESPACES.filter((n) => names.includes(n)), ...names.filter((n) => isLiveName(n) && !(LIVE_NAMESPACES as readonly string[]).includes(n)).sort()];
	for (const name of sized.slice(0, SIZED_MAX)) {
		const size = await namespaceSize(name, opts);
		if (!size) return unknown(`${name}'s size could not be read`, names.length);
		live.push({ name, rows: size.rows, bytes: size.bytes });
		liveRows += size.rows;
		if (liveRows > LIVE_ROWS_MAX) return { org: "production", namespaces: names.length, live, liveRows, why: `${held()}: more than ${LIVE_ROWS_MAX}, so production's` };
	}
	if (sized.length > SIZED_MAX) return unknown(`${sized.length} live namespaces, more than the ${SIZED_MAX} one check sizes`, names.length);
	return { org: "dev", namespaces: names.length, live, liveRows, why: `${held()}: at most ${LIVE_ROWS_MAX}, so not production's` };
}

/** Throws unless the key's organization is told apart from production's as Dev. */
export async function assertDevOrganization(opts: { env?: Env; fetch?: Fetch } = {}): Promise<OrgCheck> {
	const check = await checkOrganization(opts);
	if (check.org !== "dev") throw new OrgGuardError(`refusing to write: this key's organization is ${check.org === "production" ? "production's" : "not known"} (${check.why})`, check);
	return check;
}
