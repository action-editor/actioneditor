/** Apify as its tests need it: it starts a run, says how far one is when it is asked, and gives what it read. */
import assert from "node:assert/strict";

export type RunInput = { directUrls?: string[]; resultsLimit?: number; maxResults?: number; maxResultsShorts?: number } & Record<string, unknown>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
/** The last moment of the month its credit is for. */
export const MONTH_ENDS = "2027-01-24T23:59:59.999Z";

/**
 * `read`: what a run finds, or the refusal to start it. `says`: its answers to how far it is, one after
 * another. `files`: what it kept beside its items, by their address. `used`: how much of a month's $5 is
 * gone; without it, it does not say.
 */
export function apify(read: (input: RunInput, url: string, key: string) => unknown[] | Response, says: Array<string | number> = ["SUCCEEDED"], files: Record<string, string> = {}, used: number | null = null): typeof fetch {
	const sets: unknown[][] = [];
	const answers = [...says];
	return (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = String(input);
		assert.ok(url.startsWith("https://api.apify.com/v2/") && !url.includes("apify_api_"), url);
		const key = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
		assert.match(key, /^apify_api_/);
		const run = (n: string, status: string) => json({ data: { id: `run-${n}`, status, defaultDatasetId: `set-${n}` } });
		if (init?.method === "POST") {
			const items = read(JSON.parse(String(init.body)), url, key);
			return items instanceof Response ? items : run(String(sets.push(items) - 1), "READY");
		}
		if (url.endsWith("/users/me/limits")) return used === null ? json({}, 404) : json({ data: { monthlyUsageCycle: { endAt: MONTH_ENDS }, limits: { maxMonthlyUsageUsd: 5 }, current: { monthlyUsageUsd: used } } });
		if (url.includes("/key-value-stores/")) return new Response(files[url] ?? "", { status: url in files ? 200 : 404 });
		const n = url.match(/(?:run|set)-(\d+)/)?.[1] ?? "";
		if (!url.includes("/actor-runs/")) return json(sets[Number(n)]);
		const said = answers.length > 1 ? answers.shift() : answers[0];
		return typeof said === "number" ? json({}, said) : run(n, String(said));
	}) as typeof fetch;
}
