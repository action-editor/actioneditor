/**
 * Live proof for bge-small meaning vectors. It starts jobs as the given user and stores nothing:
 *
 *   1. two searches' words through a box's /control/embed-query (lib/text-embed/query.ts);
 *   2. a source_embed_cards job on a box that reports text_embed (or the one named);
 *   3. with --tab, the same job in that user's open editor tab, compared with the box's.
 *
 *   pnpm exec tsx scripts/text-embed-live-proof.ts <userId> [--instance <id>] [--tab] [--minutes <n>]
 *
 * The job is internal (not in tools/list), so scripts/mcptool.mjs cannot start
 * it; `node scripts/mcptool.mjs mcp_job_status '{"jobId":"…"}'` shows a job this
 * prints when the user is support@. Exits 1 when a check fails.
 */

import { config } from "dotenv";

config({ path: ".env.local" });

type Row = Record<string, unknown>;

const SAME = "There are two kinds of people in this world, and you only need to win over one of them.";
const CARDS = [
	{ id: "proof:two-kinds", text: SAME },
	{ id: "proof:two-kinds:again", text: SAME },
	{ id: "proof:first-orders", text: "Shopify gave us the first thousand orders before we spent a dollar on ads." },
	{ id: "proof:battery", text: "The battery lasts all day and charges back to full in twenty minutes." },
];
const SEARCHES = [
	{ query: "two kinds of people", expect: "proof:two-kinds" },
	{ query: "how long does the battery last", expect: "proof:battery" },
];

function flag(name: string): string | null {
	const at = process.argv.indexOf(name);
	return at > 0 ? (process.argv[at + 1] ?? null) : null;
}

function dot(a: ArrayLike<number>, b: ArrayLike<number>): number {
	let sum = 0;
	for (let i = 0; i < a.length; i++) sum += a[i] * b[i];
	return sum;
}

async function main() {
	const userId = process.argv[2];
	if (!userId || userId.startsWith("--")) {
		throw new Error("usage: text-embed-live-proof.ts <userId> [--instance <id>] [--tab] [--minutes <n>]");
	}
	const instance = flag("--instance");
	const minutes = Number(flag("--minutes") ?? 15);
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const { dispatchBrowserJob } = await import("../lib/mcp/relay");
	const { readJobResult } = await import("../lib/mcp/job-results");
	const cards = await import("../lib/text-embed/cards-job");
	const { embedMeaningQuery } = await import("../lib/text-embed/query");
	const { TEXT_EMBED_DIM } = await import("../lib/text-embed/shared/recipe");

	const supabase = getServiceSupabase();
	const started = Date.now();
	const log = (text: string) => console.log(`[${((Date.now() - started) / 1000).toFixed(0)}s] ${text}`);
	let failed = false;
	const check = (ok: boolean, text: string) => {
		log(`${ok ? "ok  " : "FAIL"} ${text}`);
		if (!ok) failed = true;
	};

	// 1. The search half: a box's control route, behind the cache and breaker.
	const queries = new Map<string, number[]>();
	for (const { query } of SEARCHES) {
		const out = await embedMeaningQuery(supabase, query);
		if (out.ok) queries.set(query, out.vector);
		check(out.ok && out.vector.length === TEXT_EMBED_DIM, `query "${query}": ${out.ok ? `${out.vector.length} numbers` : `${out.message} (${out.reason})`}`);
	}

	const waitFor = async (jobId: string, label: string): Promise<unknown> => {
		const deadline = Date.now() + minutes * 60_000;
		let last = "";
		while (Date.now() < deadline) {
			const { data } = await supabase.from("mcp_jobs").select("status, result, error, claimed_by").eq("id", jobId).single();
			const state = `${data?.status}${data?.claimed_by ? ` on ${data.claimed_by}` : ""}`;
			if (state !== last) log(`${label} ${jobId}: ${state}`);
			last = state;
			if (data?.status === "done") return readJobResult(supabase, jobId, data.result);
			if (data?.status === "error") throw new Error(`${label} failed: ${data.error}`);
			await new Promise((r) => setTimeout(r, 3000));
		}
		throw new Error(`${label} still ${last} after ${minutes} minutes (job ${jobId})`);
	};

	const run = async (label: string, extra: Row) => {
		const [args] = cards.embedCardsJobArgs(CARDS).jobs;
		let enqueued: string | null = null;
		const out = (await dispatchBrowserJob({
			userId,
			tool: cards.EMBED_CARDS_TOOL,
			args: { ...args, ...extra },
			handoff: true,
			// The box path returns a handle at once; the tab path names the job here.
			claimTimeoutMs: label === "box" ? 1 : undefined,
			onEnqueued: (id) => {
				enqueued = id;
			},
		})) as Row | null;
		const jobId = typeof out?.jobId === "string" ? out.jobId : enqueued;
		if (!jobId) throw new Error(`${label}: no job id in ${JSON.stringify(out).slice(0, 300)}`);
		const back = cards.readEmbedCardsResult(await waitFor(jobId, label));
		check(back !== null && back.vectors.size === CARDS.length, `${label}: ${back?.vectors.size ?? 0} of ${CARDS.length} vectors, ${back?.model ?? "no model"}`);
		if (!back) return null;
		const norms = [...back.vectors.values()].map((v) => Math.sqrt(dot(v, v)));
		check(norms.every((n) => Math.abs(n - 1) < 1e-3), `${label}: unit length (${norms.map((n) => n.toFixed(4)).join(", ")})`);
		const same = dot(back.vectors.get("proof:two-kinds") ?? [], back.vectors.get("proof:two-kinds:again") ?? []);
		check(same > 0.9999, `${label}: the same text twice gives cosine ${same.toFixed(6)}`);
		for (const { query, expect } of SEARCHES) {
			const q = queries.get(query);
			if (!q) continue;
			const ranked = [...back.vectors.entries()].map(([id, v]) => ({ id, score: dot(q, v) })).sort((a, b) => b.score - a.score);
			check(ranked[0].id.startsWith(expect), `${label}: "${query}" finds ${ranked[0].id} first (${ranked[0].score.toFixed(3)})`);
		}
		return back.vectors;
	};

	// 2. A box with the files (or the one named), never the tab.
	const box = await run("box", { __workerOnly: true, ...(instance ? { __instanceId: instance } : {}) }).catch((e) => {
		check(false, `box: ${e instanceof Error ? e.message : String(e)}`);
		return null;
	});

	// 3. The same cards in the user's tab, number for number against the box.
	if (process.argv.includes("--tab")) {
		const tab = await run("tab", { __tabOnly: true }).catch((e) => {
			check(false, `tab: ${e instanceof Error ? e.message : String(e)}`);
			return null;
		});
		if (box && tab) {
			let lowest = 1;
			let widest = 0;
			for (const [id, v] of box) {
				const w = tab.get(id);
				if (!w) continue;
				lowest = Math.min(lowest, dot(v, w));
				for (let i = 0; i < v.length; i++) widest = Math.max(widest, Math.abs(v[i] - w[i]));
			}
			check(lowest > 0.9999, `tab vs box: lowest cosine ${lowest.toFixed(6)}, largest difference ${widest.toExponential(1)}`);
		}
	}
	process.exit(failed ? 1 : 0);
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
