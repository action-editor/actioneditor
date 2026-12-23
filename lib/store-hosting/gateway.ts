/**
 * lib/store-hosting/gateway.ts — /api/store-gateway: another install's
 * search store requests, passed to this site's turbopuffer.
 *
 * The install sends exactly what it would send turbopuffer
 * (lib/source/store/turbopuffer.ts storeRequest, with ./endpoint.ts pointing
 * here) and its site key in place of a turbopuffer key. This:
 *
 *   1. answers 404 unless hosting is switched on here (site setting
 *      `storeHosting`) and this site has a turbopuffer key of its own;
 *   2. finds the site by its key (401 otherwise);
 *   3. takes only the three calls the store makes: a write or a delete of
 *      a namespace, a query, and a namespace's metadata. The namespace is
 *      rewritten into the site's own prefix (./sites.ts siteNamespace), so
 *      one site can never read or write another's, or this site's own;
 *   4. refuses with 402 when the site is past what is free and its balance
 *      is used up (./pricing.ts storeAllowed). The install then goes on
 *      without a store (lib/source/store/endpoint.ts);
 *   5. forwards with this site's key, and charges what turbopuffer answered:
 *      a write by its bytes, a query by what the account it runs in keeps
 *      (a site's namespaces are named a<account>-<name>; turbopuffer bills a
 *      query on the namespace it runs in), and keeping by the time since it
 *      was last charged. Nothing is charged for a request turbopuffer
 *      refused.
 *
 * What an account keeps is measured from its namespaces' metadata: when it
 * searches and its measure is six hours old, and, for accounts written to
 * since, before keeping is charged. The site keeps the sum of its accounts.
 *
 * Keeping is charged on whichever request finds an hour has passed, at the
 * size last measured: no timer runs. A site that sends nothing is charged
 * for the whole stretch when it next does, or when its row is opened in
 * /admin (settleKeeping).
 *
 * `GET /api/store-gateway/status` answers the site's own balance, what it
 * keeps and the prices, for the install's setup page.
 *
 * Server only. Never logs or returns either key.
 */

import { hoursIndexed, hoursKept, keepingCharge, queryCharge, readStoreRates, type StoreRates, searchesOf, storeAllowed, usageMonth, writeCharge } from "./pricing";
import { ACCOUNT_NAMESPACE_NAMES, namespaceAccount, type StoreSite, siteNamespace, siteNamespacePrefix, storeSiteKeyOf } from "./sites";

type Env = Record<string, string | undefined>;

/** The largest body passed on: a store write is at most a few megabytes (lib/source/store STORE_WRITE_ROWS). */
export const GATEWAY_MAX_BODY_BYTES = 24 * 1024 * 1024;
/** Keeping is charged when at least this long has passed since it last was. */
export const KEEPING_CHARGE_EVERY_MS = 60 * 60_000;
/** What an account keeps is measured again, when it searches, once the last measure is this old. */
export const STORED_MEASURE_EVERY_MS = 6 * 60 * 60_000;
/** Accounts written to since their measure that one keeping charge measures again first. */
export const DIRTY_ACCOUNTS_PER_CHARGE = 6;
/** A site's row is read again when its copy here is this old. */
const SITE_CACHE_MS = 30_000;
const UPSTREAM_TIMEOUT_MS = 28_000;

export interface GatewayCharge {
	siteId: string;
	month: string;
	writtenBytes: number;
	billedBytes: number;
	writes: number;
	queries: number;
	keptByteHours: number;
	micros: number;
	/** The part of `micros` that is for keeping: left out when another request already charged the stretch. */
	keepingMicros?: number;
	/** Set when keeping is charged: the clock moves from `from` to `to`, unless another request moved it first. */
	storage?: { from: number; to: number };
}

/** What the gateway needs of the database, so a test can stand in for it. */
export interface GatewayData {
	siteForKey(key: string): Promise<StoreSite | null>;
	queriesIn(siteId: string, month: string): Promise<number>;
	/** Record the use and take the charge; answers the balance after it. */
	charge(charge: GatewayCharge): Promise<number>;
	setStored(siteId: string, bytes: number, at: number): Promise<void>;
	/** What one account of the site keeps, as last measured; null when it never was. */
	accountStored(siteId: string, account: string): Promise<{ bytes: number; at: number | null; dirty: boolean } | null>;
	/** Record an account's measure (clears `dirty`) and answer the sum over the site's accounts. */
	setAccountStored(siteId: string, account: string, bytes: number, at: number): Promise<number>;
	/** An account was written to: measure it again before keeping is next charged. */
	markAccountDirty(siteId: string, account: string): Promise<void>;
	/** Some accounts of the site written to since their measure. */
	dirtyAccounts(siteId: string, limit: number): Promise<string[]>;
}

export interface GatewayDeps {
	data: GatewayData;
	/** Whether hosting is on here, and the rates as saved. */
	hosting: { on: boolean; rates: unknown };
	env?: Env;
	fetch?: typeof fetch;
	now?: () => number;
}

interface Held {
	site: StoreSite;
	month: string;
	queries: number;
	at: number;
	/** What each account keeps, as read lately. */
	accounts: Map<string, { bytes: number; at: number }>;
}
const held = new Map<string, Held>();

/** Forget every site read lately (a test, or after a balance was added to). */
export function forgetGatewaySites(): void {
	held.clear();
}

const json = (body: unknown, status: number) => Response.json(body, { status, headers: { "cache-control": "no-store" } });

type Call =
	| { kind: "status" }
	| { kind: "write" | "query" | "metadata" | "delete"; namespace: string; rest: string };

/** The call a path and method name, or null for anything the store does not make. */
export function gatewayCall(method: string, segments: readonly string[]): Call | null {
	if (segments.length === 1 && segments[0] === "status") return method === "GET" ? { kind: "status" } : null;
	if (segments[0] !== "v2" || segments[1] !== "namespaces" || !segments[2]) return null;
	const namespace = segments[2];
	const tail = segments.slice(3);
	if (tail.length === 0 && method === "POST") return { kind: "write", namespace, rest: "" };
	if (tail.length === 0 && method === "DELETE") return { kind: "delete", namespace, rest: "" };
	if (tail.length === 1 && tail[0] === "query" && method === "POST") return { kind: "query", namespace, rest: "/query" };
	if (tail.length === 1 && tail[0] === "metadata" && method === "GET") return { kind: "metadata", namespace, rest: "/metadata" };
	return null;
}

function upstream(env: Env): { base: string; key: string } | null {
	const key = (env.TURBOPUFFER_API_KEY ?? "").trim();
	const region = (env.TURBOPUFFER_REGION ?? "").trim() || "aws-us-east-1";
	return key && /^[a-z0-9-]{3,40}$/.test(region) ? { base: `https://${region}.turbopuffer.com`, key } : null;
}

/** What turbopuffer says one account's namespaces hold, in bytes. A namespace never written to holds nothing. Throws when a size cannot be read. */
export async function measureAccountStored(siteId: string, account: string, at: { base: string; key: string }, doFetch: typeof fetch): Promise<number> {
	const headers = { Authorization: `Bearer ${at.key}` };
	const sizes = await Promise.all(
		ACCOUNT_NAMESPACE_NAMES.map(async (name) => {
			const meta = await doFetch(`${at.base}/v2/namespaces/${siteNamespacePrefix(siteId)}a${account}-${name}/metadata`, { headers, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
			if (meta.status === 404) return 0;
			if (!meta.ok) throw new Error(`a namespace's size could not be read (${meta.status})`);
			return Number(((await meta.json()) as { approx_logical_bytes?: unknown }).approx_logical_bytes) || 0;
		}),
	);
	return sizes.reduce((a, b) => a + b, 0);
}

function statusOf(site: StoreSite, queries: number, rates: StoreRates) {
	return {
		site: { name: site.name, keyPrefix: site.keyPrefix },
		balanceMicros: Math.round(site.balanceMicros),
		kept: { bytes: site.storedBytes, hours: Number(hoursKept(site.storedBytes, rates).toFixed(2)), measuredAt: site.storedAt ? new Date(site.storedAt).toISOString() : null },
		thisMonth: { searches: Math.floor(searchesOf(queries, rates)) },
		canWrite: storeAllowed("write", { balanceMicros: site.balanceMicros, storedBytes: site.storedBytes, queriesThisMonth: queries }, rates),
		canSearch: storeAllowed("read", { balanceMicros: site.balanceMicros, storedBytes: site.storedBytes, queriesThisMonth: queries }, rates),
		prices: {
			indexedHourMicros: rates.indexedHourMicros,
			keptHourMonthMicros: rates.keptHourMonthMicros,
			searchPerThousandPerHourMicros: rates.searchPerThousandPerHourMicros,
			searchFloorPerThousandMicros: rates.searchFloorPerThousandMicros,
			freeKeptHours: rates.freeKeptHours,
			freeSearchesPerMonth: rates.freeSearchesPerMonth,
		},
	};
}

/**
 * Charge a site for keeping what it holds since it was last charged, and
 * measure what it holds when the last measure is old. Used by a request
 * that finds an hour has passed, and by /admin when a site's row is opened.
 * Answers the site as it is afterwards. Never throws: a measure or a charge
 * that fails is left for the next request.
 */
export async function settleKeeping(site: StoreSite, rates: StoreRates, deps: Pick<GatewayDeps, "data" | "env" | "fetch" | "now">, extra?: Omit<GatewayCharge, "siteId" | "month" | "keptByteHours" | "storage">): Promise<StoreSite> {
	const now = (deps.now ?? Date.now)();
	const next: StoreSite = { ...site };
	const charge: GatewayCharge = {
		siteId: site.id,
		month: usageMonth(now),
		writtenBytes: extra?.writtenBytes ?? 0,
		billedBytes: extra?.billedBytes ?? 0,
		writes: extra?.writes ?? 0,
		queries: extra?.queries ?? 0,
		keptByteHours: 0,
		micros: extra?.micros ?? 0,
	};
	const elapsed = now - site.storageChargedAt;
	if (elapsed >= KEEPING_CHARGE_EVERY_MS) {
		// The accounts written to since they were measured, measured first: what follows is charged at the size after them.
		const at = upstream(deps.env ?? process.env);
		if (at) {
			try {
				for (const account of await deps.data.dirtyAccounts(site.id, DIRTY_ACCOUNTS_PER_CHARGE)) {
					const bytes = await measureAccountStored(site.id, account, at, deps.fetch ?? fetch);
					next.storedBytes = await deps.data.setAccountStored(site.id, account, bytes, now);
					next.storedAt = now;
				}
			} catch (err) {
				console.warn(`[store-gateway] what site ${site.id} keeps was not measured: ${err instanceof Error ? err.message : String(err)}`);
			}
		}
		const keeping = keepingCharge(next.storedBytes, elapsed, rates);
		charge.keptByteHours = keeping.byteHours;
		charge.micros += keeping.micros;
		charge.keepingMicros = keeping.micros;
		charge.storage = { from: site.storageChargedAt, to: now };
		next.storageChargedAt = now;
	}
	if (charge.micros > 0 || charge.writes > 0 || charge.queries > 0 || charge.storage) {
		try {
			next.balanceMicros = await deps.data.charge(charge);
		} catch (err) {
			console.warn(`[store-gateway] a charge for site ${site.id} was not recorded: ${err instanceof Error ? err.message : String(err)}`);
			next.storageChargedAt = site.storageChargedAt;
		}
	}
	return next;
}

export async function handleStoreGateway(request: Request, segments: readonly string[], deps: GatewayDeps): Promise<Response> {
	const env = deps.env ?? process.env;
	const at = upstream(env);
	// Off, or nothing to host with: the route does not show.
	if (!deps.hosting.on || !at) return json({ error: "Not found" }, 404);
	const key = storeSiteKeyOf(request.headers);
	if (!key) return json({ error: "A hosted store key is needed.", code: "store_key" }, 401);
	const now = (deps.now ?? Date.now)();
	const month = usageMonth(now);
	let entry = held.get(key);
	if (!entry || now - entry.at > SITE_CACHE_MS || entry.month !== month) {
		const site = await deps.data.siteForKey(key);
		if (!site) {
			held.delete(key);
			return json({ error: "Not a hosted store key of this site.", code: "store_key" }, 401);
		}
		entry = { site, month, queries: await deps.data.queriesIn(site.id, month), at: now, accounts: new Map() };
		held.set(key, entry);
	}
	const rates = readStoreRates(deps.hosting.rates);
	const call = gatewayCall(request.method, segments);
	if (!call) return json({ error: "The hosted store takes a namespace's writes, queries and metadata only." }, 404);
	if (call.kind === "status") {
		entry.site = await settleKeeping(entry.site, rates, deps);
		return json(statusOf(entry.site, entry.queries, rates), 200);
	}
	const namespace = siteNamespace(entry.site.id, call.namespace);
	if (!namespace) return json({ error: "That namespace name cannot be used." }, 400);
	const kind = call.kind === "query" || call.kind === "metadata" ? "read" : "write";
	// Taking records away is always allowed: a site out of balance can still shrink what it keeps.
	const removing = call.kind === "delete";
	if (!removing && !storeAllowed(kind, { balanceMicros: entry.site.balanceMicros, storedBytes: entry.site.storedBytes, queriesThisMonth: entry.queries }, rates)) {
		return json(
			{
				error: "This site's hosted search store balance is used up. Add to it on the site that hosts the store, or set a turbopuffer key of your own.",
				code: "store_balance",
				balanceMicros: Math.round(entry.site.balanceMicros),
			},
			402,
		);
	}
	// A search is charged on what the account it runs in keeps, not on the whole site (a query is billed that way).
	const account = namespaceAccount(call.namespace);
	let accountBytes = entry.site.storedBytes;
	if (account && call.kind === "query") {
		const held = entry.accounts.get(account);
		if (held && now - held.at < SITE_CACHE_MS * 10) accountBytes = held.bytes;
		else {
			let known = await deps.data.accountStored(entry.site.id, account).catch(() => null);
			if (!known || known.at === null || now - known.at >= STORED_MEASURE_EVERY_MS) {
				try {
					const bytes = await measureAccountStored(entry.site.id, account, at, deps.fetch ?? fetch);
					entry.site.storedBytes = await deps.data.setAccountStored(entry.site.id, account, bytes, now);
					entry.site.storedAt = now;
					known = { bytes, at: now, dirty: false };
				} catch (err) {
					console.warn(`[store-gateway] an account of site ${entry.site.id} was not measured: ${err instanceof Error ? err.message : String(err)}`);
				}
			}
			accountBytes = known?.bytes ?? 0;
			entry.accounts.set(account, { bytes: accountBytes, at: now });
		}
	}
	const body = request.method === "POST" ? await request.text() : undefined;
	const bytes = body ? new TextEncoder().encode(body).byteLength : 0;
	if (bytes > GATEWAY_MAX_BODY_BYTES) return json({ error: "That request is too large for the hosted store." }, 413);
	let res: Response;
	let text: string;
	try {
		res = await (deps.fetch ?? fetch)(`${at.base}/v2/namespaces/${namespace}${call.rest}`, {
			method: request.method,
			headers: { Authorization: `Bearer ${at.key}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
			body,
			signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
		});
		text = await res.text();
	} catch (err) {
		return json({ error: `The hosted store did not answer: ${err instanceof Error ? err.message : String(err)}` }, 502);
	}
	if (res.ok) {
		const use =
			call.kind === "write"
				? (() => {
						const w = writeCharge(bytes, entry.site.storedBytes, rates);
						return { writtenBytes: bytes, billedBytes: w.billedBytes, writes: 1, queries: 0, micros: w.micros };
					})()
				: call.kind === "query"
					? { writtenBytes: 0, billedBytes: 0, writes: 0, queries: 1, micros: queryCharge(accountBytes, entry.queries, rates) }
					: { writtenBytes: 0, billedBytes: 0, writes: 0, queries: 0, micros: 0 };
		entry.queries += use.queries;
		if (account && (call.kind === "write" || call.kind === "delete")) {
			entry.accounts.delete(account);
			await deps.data.markAccountDirty(entry.site.id, account).catch((err) => {
				console.warn(`[store-gateway] an account of site ${entry.site.id} was not marked for measuring: ${err instanceof Error ? err.message : String(err)}`);
			});
		}
		entry.site = await settleKeeping(entry.site, rates, deps, use);
	}
	return new Response(text, { status: res.status, headers: { "content-type": res.headers.get("content-type") ?? "application/json", "cache-control": "no-store" } });
}

/** The hours and searches a month's counters come to, for a screen. */
export function monthInHours(m: { billedWrittenBytes: number; queries: number; keptByteHours: number }, rates: StoreRates): { indexedHours: number; searches: number; keptHourMonths: number } {
	return {
		indexedHours: hoursIndexed(m.billedWrittenBytes, rates),
		searches: searchesOf(m.queries, rates),
		keptHourMonths: m.keptByteHours / rates.storedBytesPerHour / 730,
	};
}
