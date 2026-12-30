/**
 * Runs of Apify's scrapers (https://docs.apify.com/api/v2) with a person's key: started, waited for and
 * read. What a run reads is charged to that key, so its input is the limit on what it costs, and
 * `maxTotalChargeUsd` where the price is not one for each post.
 */
import type { FetchLike } from "@/lib/generators/types";

const API = "https://api.apify.com/v2";
/** The longest a run may take that someone waits for: two, one after the other, fit in a request to our server. */
const RUN_SECONDS = 140;
/** Apify answers a question about a run once it is over, or after this many seconds: the most it takes. */
const WAIT_SECONDS = 60;
const ASK_MS = 20_000;
const PAUSE_MS = 1000;
export const DONE = "SUCCEEDED";
export const OVER = [DONE, "FAILED", "ABORTED", "TIMED-OUT"];

export type Item = Record<string, unknown>;
const itemsIn = (body: unknown): Item[] => (Array.isArray(body) ? body : []).filter((item): item is Item => typeof item === "object" && item !== null);

interface Run {
	id: string;
	status: string;
	/** Its dataset: what it has read so far. */
	set: string;
}
function runIn(body: unknown): Run | null {
	const run = (body as { data?: { id?: unknown; status?: unknown; defaultDatasetId?: unknown } } | null)?.data;
	return typeof run?.id === "string" && run.id ? { id: run.id, status: String(run.status), set: String(run.defaultDatasetId) } : null;
}

/** `within`: its limits, as the address has them. */
export async function startRun(key: string, actor: string, input: unknown, within: Record<string, string>, fetchImpl: FetchLike): Promise<Run> {
	const res = await fetchImpl(`${API}/acts/${actor}/runs?${new URLSearchParams(within)}`, {
		method: "POST",
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
		body: JSON.stringify(input),
		signal: AbortSignal.timeout(ASK_MS),
	});
	const run = res.ok ? runIn(await res.json().catch(() => null)) : null;
	if (!run) throw new Error(`Apify answered ${res.status} for ${actor}`);
	return run;
}

/** What Apify has at a path; null when it let go of it, or it is of a key that was replaced since. A failure is asked about once more: what a run read is paid for. */
async function get(key: string, path: string, fetchImpl: FetchLike, wait = 0): Promise<Response | null> {
	const ask = () => fetchImpl(`${API}${path}`, { headers: { Authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(ASK_MS + wait * 1000) });
	let res = await ask().catch(() => null);
	if (!res || res.status === 429 || res.status >= 500) {
		await new Promise((done) => setTimeout(done, PAUSE_MS));
		res = await ask();
	}
	if ([401, 403, 404].includes(res.status)) return null;
	if (!res.ok) throw new Error(`Apify answered ${res.status} for a run`);
	return res;
}
/** `wait`: seconds to give it to be over. */
export const lookAt = async (key: string, runId: string, fetchImpl: FetchLike, wait = 0): Promise<Run | null> => runIn(await (await get(key, `/actor-runs/${encodeURIComponent(runId)}${wait ? `?waitForFinish=${wait}` : ""}`, fetchImpl, wait))?.json());
export async function itemsOf(key: string, run: Run, fetchImpl: FetchLike): Promise<Item[] | null> {
	const got = await get(key, `/datasets/${encodeURIComponent(run.set)}/items?clean=true&format=json&limit=1000`, fetchImpl);
	return got && itemsIn(await got.json());
}
/** The text of a file a run kept beside its items, by the address an item gives. Only one at Apify is asked for: the key goes with the question. */
export async function fileOf(key: string, address: unknown, fetchImpl: FetchLike): Promise<string> {
	const files = `${API}/key-value-stores/`;
	if (typeof address !== "string" || !address.startsWith(files)) return "";
	return (await (await get(key, address.slice(API.length), fetchImpl))?.text()) ?? "";
}

/** The most US dollars a run may cost, as Apify keeps to it: a little over, so the last post does not end it. `least`: the scraper refuses a run capped under this. */
export const capped = (usd: number, least = 0): { maxTotalChargeUsd: string } => ({ maxTotalChargeUsd: Math.max(least, usd * 1.1).toFixed(3) });

/** A run that someone waits for. `whole`: false for one that was stopped before it had it all, at the end of its time or of the person's Apify credit. Throws when it read nothing it could finish. */
export async function runActor(key: string, actor: string, input: unknown, within: Record<string, string>, fetchImpl: FetchLike): Promise<{ items: Item[]; whole: boolean }> {
	let run = await startRun(key, actor, input, { timeout: String(RUN_SECONDS), ...within }, fetchImpl);
	const until = Date.now() + RUN_SECONDS * 1000 + ASK_MS;
	while (!OVER.includes(run.status) && Date.now() < until) {
		// A question nobody answers does not end the run.
		const now = await lookAt(key, run.id, fetchImpl, WAIT_SECONDS).catch(() => run);
		if (!now) break;
		run = now;
	}
	const items = await itemsOf(key, run, fetchImpl);
	const whole = run.status === DONE;
	if (!items || (!whole && items.length === 0)) throw new Error(`Apify read nothing with ${actor} (${run.status})`);
	return { items, whole };
}

/** Runs for each of these, two at a time: a free Apify plan has memory for no more. */
export async function twoAtATime<T>(all: readonly T[], work: (one: T) => Promise<void>): Promise<void> {
	const left = [...all];
	const lane = async () => {
		for (let next = left.shift(); next !== undefined; next = left.shift()) await work(next);
	};
	await Promise.all([lane(), lane()]);
}
