/**
 * The sweep of jobs held for a person's own machine, against a stand-in
 * database: when a job is given back, when it is kept, and that a job claimed
 * between the read and the write is neither rewritten nor counted.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { sweepOwnCloudHolds } from "../lib/fleet/own-cloud";

type Row = Record<string, any>;
const NOW = Date.parse("2026-12-23T12:00:00Z");
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const get = (row: Row, col: string) => (col.startsWith("args->>") ? (row.args?.[col.slice(7)] ?? null) : row[col]);

function fakeDb(tables: Record<string, Row[]>, opts: { failActivity?: boolean; beforeWrite?: () => void } = {}) {
	return {
		tables,
		from(name: string) {
			const filters: ((r: Row) => boolean)[] = [];
			let patch: Row | null = null;
			let cols = "";
			let max = Infinity;
			let order: [string, boolean] | null = null;
			const run = () => {
				if (patch) opts.beforeWrite?.();
				let rows = (tables[name] ?? []).filter((r) => filters.every((f) => f(r)));
				if (patch) {
					for (const r of rows) Object.assign(r, patch);
					return { data: rows.map((r) => ({ id: r.id })), error: null };
				}
				if (opts.failActivity && cols === "updated_at") return { data: null, error: { message: "boom" } };
				if (order) {
					const [col, ascending] = order;
					rows = [...rows].sort((a, b) => (String(a[col]) < String(b[col]) ? -1 : 1) * (ascending ? 1 : -1));
				}
				return { data: rows.slice(0, max), error: null };
			};
			const q: any = {
				select(c: string) {
					if (!patch) cols = c;
					return q;
				},
				update(p: Row) {
					patch = p;
					return q;
				},
				eq(c: string, v: unknown) {
					filters.push((r) => get(r, c) === v);
					return q;
				},
				in(c: string, v: unknown[]) {
					filters.push((r) => v.includes(get(r, c)));
					return q;
				},
				gte(c: string, v: string) {
					filters.push((r) => String(get(r, c)) >= v);
					return q;
				},
				not(c: string) {
					filters.push((r) => get(r, c) != null);
					return q;
				},
				order(c: string, o: { ascending: boolean }) {
					order = [c, o.ascending];
					return q;
				},
				limit(n: number) {
					max = n;
					return q;
				},
				maybeSingle() {
					const r = run();
					return Promise.resolve({ data: (r.data as Row[] | null)?.[0] ?? null, error: r.error });
				},
				// biome-ignore lint/suspicious/noThenProperty: a query builder is awaited, as Supabase's is
				then(res: (v: unknown) => unknown, rej: (e: unknown) => unknown) {
					return Promise.resolve(run()).then(res, rej);
				},
			};
			return q;
		},
	};
}

const USER = "u1";
const BOX = "hfspace-u1";
const machine = (seenMinAgo: number): Row => ({ instance_id: BOX, provider: "hf_space", dedicated_user_id: USER, status: "ready", enabled: true, last_seen_at: ago(seenMinAgo) });
const held = (id: string, heldMin: number, extra: Row = {}): Row => ({
	id,
	user_id: USER,
	tool: "source_transcribe",
	status: "pending",
	instance_id: null,
	created_at: ago(heldMin),
	updated_at: ago(heldMin),
	args: { __instanceId: BOX, __ownCloudSince: NOW - heldMin * 60_000, ...extra },
});
const sweep = (db: unknown) => sweepOwnCloudHolds(db as never, NOW);
const quiet = async <T>(fn: () => Promise<T>): Promise<{ value: T; warned: string[] }> => {
	const warned: string[] = [];
	const warn = console.warn;
	console.warn = (...parts: unknown[]) => void warned.push(parts.join(" "));
	try {
		return { value: await fn(), warned };
	} finally {
		console.warn = warn;
	}
};

test("up, held 11 min, the machine worked on nothing: given back", async () => {
	const db = fakeDb({ worker_instances: [machine(0)], mcp_jobs: [held("j1", 11)] });
	const { value, warned } = await quiet(() => sweep(db));
	assert.equal(value.released, 1);
	const args = db.tables.mcp_jobs[0].args;
	assert.equal(args.__instanceId, undefined);
	assert.equal(args.__ownCloudSince, undefined);
	assert.equal(args.__ownCloudReleased, true);
	assert.equal(warned.length, 1);
});

test("up, held 11 min, the machine touched another job 2 min ago: kept", async () => {
	const busy = { id: "j0", user_id: USER, tool: "source_transcribe", status: "running", instance_id: BOX, created_at: ago(30), updated_at: ago(2), args: {} };
	const db = fakeDb({ worker_instances: [machine(0)], mcp_jobs: [held("j1", 11), busy] });
	assert.equal((await sweep(db)).released, 0);
	assert.equal(db.tables.mcp_jobs[0].args.__instanceId, BOX);
});

test("up, held 6 min: kept", async () => {
	const db = fakeDb({ worker_instances: [machine(0)], mcp_jobs: [held("j1", 6)] });
	assert.equal((await sweep(db)).released, 0);
});

test("down for 20 min, held 6 min: given back", async () => {
	const db = fakeDb({ worker_instances: [machine(20)], mcp_jobs: [held("j1", 6)] });
	assert.equal((await sweep(db)).released, 1);
});

test("up, held 11 min, the read of the machine's jobs fails: kept", async () => {
	const db = fakeDb({ worker_instances: [machine(0)], mcp_jobs: [held("j1", 11)] }, { failActivity: true });
	assert.equal((await sweep(db)).released, 0);
});

test("up, held 11 min, waiting behind a live job of its owner: kept", async () => {
	const other = { id: "v1", user_id: USER, tool: "source_index_vision", status: "running", instance_id: "other-box", created_at: ago(30), updated_at: ago(1), args: {} };
	const db = fakeDb({ worker_instances: [machine(0)], mcp_jobs: [held("j1", 11, { __visionWait: "v1" }), other] });
	assert.equal((await sweep(db)).released, 0);
});

test("a job claimed between the read and the write is not rewritten, counted or logged", async () => {
	for (const seen of [0, 20]) {
		const row = held("j1", 11);
		const db = fakeDb(
			{ worker_instances: [machine(seen)], mcp_jobs: [row] },
			{
				beforeWrite: () => {
					row.status = "running";
				},
			},
		);
		const { value, warned } = await quiet(() => sweep(db));
		assert.equal(value.released, 0);
		assert.equal(row.args.__instanceId, BOX);
		assert.deepEqual(warned, []);
	}
});
