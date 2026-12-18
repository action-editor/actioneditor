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

export async function checkOrganization(opts: { env?: Env; fetch?: Fetch } = {}): Promise<OrgCheck> {
	const env = opts.env ?? process.env;
	const key = (env.TURBOPUFFER_API_KEY ?? "").trim();
	const unknown = (why: string, namespaces = 0): OrgCheck => ({ org: "unknown", namespaces, live: [], liveRows: 0, why });
	if (!key) return unknown("TURBOPUFFER_API_KEY is not set");
	const base = `https://${(env.TURBOPUFFER_REGION ?? "aws-us-east-1").trim()}.turbopuffer.com/v1/namespaces`;
	const get = async (url: string): Promise<{ ok: boolean; status: number; json: Record<string, unknown> | null }> => {
		try {
			const res = await (opts.fetch ?? fetch)(url, { method: "GET", headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(TIMEOUT_MS) });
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
	};
	const names: string[] = [];
	let cursor: string | null = null;
	for (let page = 0; page < PAGES; page++) {
		const got = await get(`${base}?page_size=${PAGE}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
		const list = got.json?.namespaces;
		if (!got.ok || !Array.isArray(list)) return unknown(`the namespaces could not be listed (${got.status || "no answer"})`, names.length);
		for (const n of list) if (n && typeof (n as { id?: unknown }).id === "string") names.push((n as { id: string }).id);
		cursor = typeof got.json?.next_cursor === "string" && got.json.next_cursor ? got.json.next_cursor : null;
		if (!cursor) break;
		if (page === PAGES - 1) return unknown(`more than ${PAGE * PAGES} namespaces`, names.length);
	}
	const live: OrgCheck["live"] = [];
	for (const name of LIVE_NAMESPACES.filter((n) => names.includes(n))) {
		const got = await get(`${base}/${name}/metadata`);
		const rows = Number(got.json?.approx_row_count);
		if (!got.ok || !Number.isFinite(rows)) return unknown(`${name}'s size could not be read (${got.status || "no answer"})`, names.length);
		live.push({ name, rows, bytes: Number(got.json?.approx_logical_bytes) || 0 });
	}
	const liveRows = live.reduce((s, n) => s + n.rows, 0);
	const held = `${names.length} namespaces; the app's live ones hold ${liveRows} rows${live.length ? ` (${live.map((n) => `${n.name} ${n.rows}`).join(", ")})` : ""}`;
	return liveRows > LIVE_ROWS_MAX
		? { org: "production", namespaces: names.length, live, liveRows, why: `${held}: more than ${LIVE_ROWS_MAX}, so production's` }
		: { org: "dev", namespaces: names.length, live, liveRows, why: `${held}: at most ${LIVE_ROWS_MAX}, so not production's` };
}

/** Throws unless the key's organization is told apart from production's as Dev. */
export async function assertDevOrganization(opts: { env?: Env; fetch?: Fetch } = {}): Promise<OrgCheck> {
	const check = await checkOrganization(opts);
	if (check.org !== "dev") throw new OrgGuardError(`refusing to write: this key's organization is ${check.org === "production" ? "production's" : "not known"} (${check.why})`, check);
	return check;
}
