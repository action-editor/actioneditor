/**
 * lib/store-hosting/pricing.ts — what the hosted search store charges.
 *
 * A site that uses this site's turbopuffer through the gateway
 * (./gateway.ts) pays for three things, the three turbopuffer bills us for,
 * said in hours of media so a person can follow them:
 *
 *   - indexing: the data written, once, as hours indexed;
 *   - keeping: the data kept, by the month, as hours kept searchable;
 *   - searching: each search by how much it looks through, as searches for
 *     each hour in the library, with a floor (turbopuffer bills a query as
 *     if the library were at least 1.28 GB, about 140 hours).
 *
 * The gateway sees bytes and store requests, not hours and searches, so two
 * measured sizes turn one into the other: what an hour of fully indexed
 * video writes and what it keeps (the search plan's 30-minute fixture, plus
 * its vectors), and how many store requests one search makes. They are
 * settings beside the prices (lib/site/settings.ts storeHostingRates), so a
 * better measurement changes a number and no code.
 *
 * turbopuffer's own rates, read 2026-12-22 (turbopuffer.com/pricing.md):
 * $2 a GB written (10 KB at least a request, a batch discount up to 50%),
 * $0.33 a GB a month kept, $1 a PB queried (1.28 GB at least a query).
 *
 * Amounts are millionths of a US dollar ("micros"). Pure.
 */

export const MICROS_PER_DOLLAR = 1_000_000;
const HOURS_PER_MONTH = 730;
const MS_PER_HOUR = 3_600_000;

export interface StoreRates {
	/** Price of one hour of media indexed, once. */
	indexedHourMicros: number;
	/** Price of one hour of media kept searchable for a month. */
	keptHourMonthMicros: number;
	/** Price of 1,000 searches for each hour of media in the library. */
	searchPerThousandPerHourMicros: number;
	/** The least 1,000 searches cost, whatever the library's size. */
	searchFloorPerThousandMicros: number;
	/** Hours kept free for every site. */
	freeKeptHours: number;
	/** Searches free for every site each month. */
	freeSearchesPerMonth: number;
	/** Billed bytes an hour of fully indexed video writes. */
	writtenBytesPerHour: number;
	/** Bytes an hour of fully indexed video keeps. */
	storedBytesPerHour: number;
	/** Store requests one search makes. */
	requestsPerSearch: number;
}

/** $0.10 an hour indexed, $0.015 an hour-month kept, $0.001 per 1,000 searches per hour (at least $0.05 per 1,000); 10 hours and 100 searches free. */
export const DEFAULT_STORE_RATES: StoreRates = {
	indexedHourMicros: 100_000,
	keptHourMonthMicros: 15_000,
	searchPerThousandPerHourMicros: 1_000,
	searchFloorPerThousandMicros: 50_000,
	freeKeptHours: 10,
	freeSearchesPerMonth: 100,
	writtenBytesPerHour: 10_000_000,
	storedBytesPerHour: 9_000_000,
	requestsPerSearch: 12,
};

const positive = (n: unknown, fallback: number, max: number): number => {
	const v = Number(n);
	return Number.isFinite(v) && v > 0 && v <= max ? v : fallback;
};
const zeroUp = (n: unknown, fallback: number, max: number): number => {
	const v = Number(n);
	return Number.isFinite(v) && v >= 0 && v <= max ? v : fallback;
};

/** Rates as saved, each missing or senseless number replaced by its default. A price may be 0; a size may not. */
export function readStoreRates(raw: unknown): StoreRates {
	const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
	const d = DEFAULT_STORE_RATES;
	return {
		indexedHourMicros: zeroUp(r.indexedHourMicros, d.indexedHourMicros, 1e9),
		keptHourMonthMicros: zeroUp(r.keptHourMonthMicros, d.keptHourMonthMicros, 1e9),
		searchPerThousandPerHourMicros: zeroUp(r.searchPerThousandPerHourMicros, d.searchPerThousandPerHourMicros, 1e9),
		searchFloorPerThousandMicros: zeroUp(r.searchFloorPerThousandMicros, d.searchFloorPerThousandMicros, 1e9),
		freeKeptHours: zeroUp(r.freeKeptHours, d.freeKeptHours, 1e7),
		freeSearchesPerMonth: zeroUp(r.freeSearchesPerMonth, d.freeSearchesPerMonth, 1e9),
		writtenBytesPerHour: positive(r.writtenBytesPerHour, d.writtenBytesPerHour, 1e12),
		storedBytesPerHour: positive(r.storedBytesPerHour, d.storedBytesPerHour, 1e12),
		requestsPerSearch: positive(r.requestsPerSearch, d.requestsPerSearch, 1e4),
	};
}

/**
 * The bytes turbopuffer bills for one write request of `bytes`: 10 KB at
 * least, less its batch discount, min(0.5, max(0, 0.2 * (log10(KB) - 1))).
 */
export function billedWriteBytes(bytes: number): number {
	if (!(bytes > 0)) return 0;
	const kb = Math.max(10, bytes / 1000);
	const discount = Math.min(0.5, Math.max(0, 0.2 * (Math.log10(kb) - 1)));
	return Math.round(kb * 1000 * (1 - discount));
}

export const hoursKept = (storedBytes: number, rates: StoreRates): number => Math.max(0, storedBytes) / rates.storedBytesPerHour;
export const hoursIndexed = (billedBytes: number, rates: StoreRates): number => Math.max(0, billedBytes) / rates.writtenBytesPerHour;
export const searchesOf = (queries: number, rates: StoreRates): number => Math.max(0, queries) / rates.requestsPerSearch;

/** Whether the site keeps less than the free hours: its indexing and keeping cost nothing yet. */
export function withinFreeKeeping(storedBytes: number, rates: StoreRates): boolean {
	return hoursKept(storedBytes, rates) < rates.freeKeptHours;
}

/** One write request's price: free while the site keeps less than the free hours. */
export function writeCharge(bytes: number, storedBytes: number, rates: StoreRates): { billedBytes: number; micros: number } {
	const billedBytes = billedWriteBytes(bytes);
	const micros = withinFreeKeeping(storedBytes, rates) ? 0 : hoursIndexed(billedBytes, rates) * rates.indexedHourMicros;
	return { billedBytes, micros };
}

/**
 * One store query's price: a search's price for a library of this size,
 * shared among the requests a search makes. Free while the month's queries
 * are within the free searches.
 */
export function queryCharge(storedBytes: number, queriesThisMonth: number, rates: StoreRates): number {
	if (searchesOf(queriesThisMonth, rates) < rates.freeSearchesPerMonth) return 0;
	const perSearch = Math.max(rates.searchFloorPerThousandMicros, rates.searchPerThousandPerHourMicros * hoursKept(storedBytes, rates)) / 1000;
	return perSearch / rates.requestsPerSearch;
}

/** Keeping `storedBytes` for `elapsedMs`: the hours past the free ones, at the month's price for that share of a month. */
export function keepingCharge(storedBytes: number, elapsedMs: number, rates: StoreRates): { byteHours: number; micros: number } {
	const hours = Math.max(0, elapsedMs) / MS_PER_HOUR;
	const billable = Math.max(0, hoursKept(storedBytes, rates) - rates.freeKeptHours);
	return { byteHours: Math.max(0, storedBytes) * hours, micros: billable * rates.keptHourMonthMicros * (hours / HOURS_PER_MONTH) };
}

/** The first day (UTC) of the month a moment falls in, as the usage table keys it. */
export function usageMonth(at: number): string {
	const d = new Date(at);
	return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-01`;
}

/**
 * What a site may do at this balance. Searching and reading go on within
 * the free searches; writing goes on within the free hours. Past either,
 * the balance has to be above zero.
 */
export function storeAllowed(kind: "read" | "write", site: { balanceMicros: number; storedBytes: number; queriesThisMonth: number }, rates: StoreRates): boolean {
	if (site.balanceMicros > 0) return true;
	return kind === "write" ? withinFreeKeeping(site.storedBytes, rates) : searchesOf(site.queriesThisMonth, rates) < rates.freeSearchesPerMonth;
}
