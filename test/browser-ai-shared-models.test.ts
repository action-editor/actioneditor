/**
 * One copy of each model per browser (lib/browser-ai/shared-models/): lock
 * names, the holder's fair queue, the RPC between realms (progress, chunks,
 * cancel, timeouts, a holder that closes or goes silent, one retry), the
 * manager's routing (a second tab attaches instead of loading), the shared
 * budget across tabs, and the fallbacks where the browser lacks Web Locks or
 * BroadcastChannel.
 *
 * Several realms run in one process: a fake lock manager stands in for the
 * browser's (one per browser, a clientId per realm, a realm's locks freed
 * when it is killed) and a fake bus for BroadcastChannel (copies, async,
 * nothing to or from a dead realm, nothing to a frozen one).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { isEvictable } from "../lib/browser-ai/budget";
import {
	_resetManagerForTests,
	_setSharedHostForTests,
	acquire,
	getEntry,
	getSnapshot,
	holdSharedClaim,
	noteUnloaded,
	registerFamily,
	sharedKeyFor,
	startBrowserAiManager,
	unloadIfIdle,
} from "../lib/browser-ai/model-manager";
import {
	_receiveReportForTests,
	_resetRealmSyncForTests,
	otherRealms,
	type RealmReport,
	reportCounts,
	setLiveRealms,
	sumOthers,
} from "../lib/browser-ai/realm-sync";
import { FairQueue, QueueCancelledError } from "../lib/browser-ai/shared-models/fair-queue";
import {
	browserChannels,
	type ChannelFactory,
	type ChannelLike,
	registerSharedTask,
	SharedModelsHost,
} from "../lib/browser-ai/shared-models/host";
import { browserLocks, type LockInfoLike, type LockManagerLike } from "../lib/browser-ai/shared-models/locks";
import {
	inboxChannelName,
	isRetryableSharedError,
	keyFromModelLockName,
	modelKey,
	modelLockName,
	parseModelKey,
	SharedModelError,
	tabIdFromLockName,
	tabLockName,
} from "../lib/browser-ai/shared-models/protocol";
import { ignoreHolder, isIgnoredHolder, setSharedWorkerRoute, sharedWorkerRoute } from "../lib/browser-ai/shared-models/bridge";
import { heldElsewhere, runShared } from "../lib/browser-ai/shared-models/run";
import { GB } from "../lib/browser-ai/types";
import {
	acquireBrowserAi,
	beginGpuJob,
	endGpuJob,
	getBrowserAiOwner,
	noteBrowserAiGone,
	registerBrowserAiUnloader,
	releaseBrowserAi,
	runOnGpuTrack,
	serveOtherTab,
} from "../packages/actioneditor-editor/services/browser-ai/gpu-arbitration";

// ─── Fakes ───────────────────────────────────────────────────────────────────

function abortError(): Error {
	const e = new Error("The request was aborted.");
	e.name = "AbortError";
	return e;
}

/** The browser's lock manager: exclusive locks, FIFO waiters, `ifAvailable`, abort, query with clientIds. */
class FakeLocks {
	private readonly held = new Map<string, { clientId: string }>();
	private readonly waiters = new Map<string, Array<{ clientId: string; grant: () => void; drop: () => void }>>();
	private readonly dead = new Set<string>();

	forClient(clientId: string): LockManagerLike {
		return {
			request: (name, options, cb) => this.request(clientId, name, options, cb),
			query: async () => this.query(),
		};
	}

	/** The realm closed, crashed or was discarded: its locks are freed and its waits dropped. */
	kill(clientId: string): void {
		this.dead.add(clientId);
		for (const [name, q] of this.waiters) {
			this.waiters.set(
				name,
				q.filter((w) => w.clientId !== clientId),
			);
		}
		for (const [name, h] of [...this.held]) {
			if (h.clientId !== clientId) continue;
			this.held.delete(name);
			this.next(name);
		}
	}

	query(): { held: LockInfoLike[]; pending: LockInfoLike[] } {
		return {
			held: [...this.held].map(([name, h]) => ({ name, mode: "exclusive", clientId: h.clientId })),
			pending: [...this.waiters].flatMap(([name, q]) => q.map((w) => ({ name, mode: "exclusive", clientId: w.clientId }))),
		};
	}

	private request(
		clientId: string,
		name: string,
		options: { ifAvailable?: boolean; signal?: AbortSignal },
		cb: (lock: { name: string } | null) => unknown,
	): Promise<unknown> {
		if (this.dead.has(clientId)) return Promise.reject(new Error("dead realm"));
		return new Promise((resolve, reject) => {
			const run = () => {
				const entry = { clientId };
				this.held.set(name, entry);
				const release = () => {
					if (this.held.get(name) !== entry) return;
					this.held.delete(name);
					this.next(name);
				};
				let out: unknown;
				try {
					out = cb({ name });
				} catch (err) {
					release();
					reject(err);
					return;
				}
				Promise.resolve(out).then(
					(v) => {
						release();
						resolve(v);
					},
					(err) => {
						release();
						reject(err);
					},
				);
			};
			if (!this.held.has(name) && !(this.waiters.get(name)?.length ?? 0)) {
				run();
				return;
			}
			if (options.ifAvailable) {
				Promise.resolve()
					.then(() => cb(null))
					.then(resolve, reject);
				return;
			}
			const w = { clientId, grant: run, drop: () => reject(abortError()) };
			const q = this.waiters.get(name) ?? [];
			q.push(w);
			this.waiters.set(name, q);
			options.signal?.addEventListener(
				"abort",
				() => {
					const list = this.waiters.get(name) ?? [];
					const i = list.indexOf(w);
					if (i === -1) return;
					list.splice(i, 1);
					w.drop();
				},
				{ once: true },
			);
		});
	}

	private next(name: string): void {
		const q = this.waiters.get(name);
		const w = q?.shift();
		if (w) w.grant();
	}
}

/** BroadcastChannel across fake realms: async copies, not to the sender. */
class FakeBus {
	private readonly chans = new Map<string, Set<FakeChannel>>();
	readonly dead = new Set<string>();
	/** Realms that receive nothing (a frozen tab: its task queues are suspended). */
	readonly frozen = new Set<string>();
	posted = 0;

	factory(realm: string): ChannelFactory {
		return (name) => {
			const ch = new FakeChannel(this, name, realm);
			const set = this.chans.get(name) ?? new Set();
			set.add(ch);
			this.chans.set(name, set);
			return ch;
		};
	}

	post(from: FakeChannel, msg: unknown): void {
		if (this.dead.has(from.realm) || this.frozen.has(from.realm)) return;
		this.posted++;
		const data = structuredClone(msg);
		for (const ch of this.chans.get(from.name) ?? []) {
			if (ch === from || ch.closed) continue;
			setTimeout(() => {
				if (ch.closed || this.dead.has(ch.realm) || this.frozen.has(ch.realm)) return;
				ch.onmessage?.({ data });
			}, 0);
		}
	}

	remove(ch: FakeChannel): void {
		this.chans.get(ch.name)?.delete(ch);
	}
}

class FakeChannel implements ChannelLike {
	onmessage: ((ev: { data: unknown }) => void) | null = null;
	closed = false;
	constructor(
		private readonly bus: FakeBus,
		readonly name: string,
		readonly realm: string,
	) {}
	postMessage(message: unknown): void {
		if (this.closed) throw new Error("closed");
		this.bus.post(this, message);
	}
	close(): void {
		this.closed = true;
		this.bus.remove(this);
	}
}

const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

async function until(fn: () => boolean, ms = 2_000): Promise<void> {
	const end = Date.now() + ms;
	while (!fn()) {
		if (Date.now() > end) throw new Error("timed out waiting");
		await tick(5);
	}
}

function deferred<T = void>() {
	let resolve!: (v: T) => void;
	const promise = new Promise<T>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

interface World {
	locks: FakeLocks;
	bus: FakeBus;
	realm(id: string, deadlines?: { ackMs?: number; pingMs?: number; silenceMs?: number }): Promise<SharedModelsHost>;
	kill(id: string): void;
}

function world(): World {
	const locks = new FakeLocks();
	const bus = new FakeBus();
	const hosts: SharedModelsHost[] = [];
	return {
		locks,
		bus,
		async realm(id, deadlines) {
			const host = new SharedModelsHost({
				tabId: id,
				locks: locks.forClient(`${id}-client`),
				channels: bus.factory(id),
				deadlines,
			});
			assert.equal(await host.start(), true);
			hosts.push(host);
			return host;
		},
		kill(id) {
			bus.dead.add(id);
			locks.kill(`${id}-client`);
		},
	};
}

// Tasks are registered once per JS realm; one process here stands in for every tab.
const ran: Array<{ task: string; from: string; payload: unknown }> = [];
registerSharedTask("translate", "t-echo", async (payload, ctx) => {
	ran.push({ task: "t-echo", from: ctx.from, payload });
	ctx.progress({ pct: 0.5, message: "half" });
	ctx.chunk("a");
	ctx.chunk("b");
	return { echoed: payload };
});
const hang = { started: 0, aborted: 0 };
registerSharedTask("translate", "t-hang", (_payload, ctx) => {
	hang.started++;
	return new Promise((_resolve, reject) => {
		ctx.signal.addEventListener("abort", () => {
			hang.aborted++;
			reject(new Error("Stopped"));
		});
	});
});
const slowOrder: string[] = [];
registerSharedTask("translate", "t-slow", async (payload) => {
	slowOrder.push(String((payload as { tag: string }).tag));
	await tick(15);
	return null;
});

const KEY = modelKey({ family: "translate", variant: "opus-mt-en-de" });

function req(task: string, payload: unknown = null) {
	return { key: KEY, family: "translate" as const, variant: "opus-mt-en-de", task, payload, priority: "interactive" as const };
}

// ─── Lock names ──────────────────────────────────────────────────────────────

test("a model's lock is named for its build: family, variant, backend and dtype", () => {
	const a = modelKey({ family: "llm", variant: "wllama:qwen3.5-4b" });
	const b = modelKey({ family: "llm", variant: "wllama:qwen3.5-4b", backend: "webgpu" });
	const c = modelKey({ family: "llm", variant: "wllama:qwen3.5-4b", backend: "webgpu", dtype: "q4f16" });
	assert.notEqual(a, b, "another backend is another model");
	assert.notEqual(b, c, "another quantisation is another model");
	assert.deepEqual(parseModelKey(c), { family: "llm", variant: "wllama:qwen3.5-4b", backend: "webgpu", dtype: "q4f16" });
	assert.deepEqual(parseModelKey(a), { family: "llm", variant: "wllama:qwen3.5-4b", backend: null, dtype: null });
	// A variant with the separator in it (a pasted GGUF URL) survives the round trip.
	const url = modelKey({ family: "llm", variant: "wllama:x@https://h/a|b.gguf" });
	assert.equal(parseModelKey(url)?.variant, "wllama:x@https://h/a|b.gguf");
	assert.equal(keyFromModelLockName(modelLockName(c)), c);
	assert.equal(keyFromModelLockName(tabLockName("r1")), null);
	assert.equal(tabIdFromLockName(tabLockName("r_abc")), "r_abc");
	assert.equal(tabIdFromLockName(modelLockName(a)), null);
	assert.match(modelLockName(a), /^ec-ai:v1:model:/);
	assert.match(inboxChannelName("r1"), /^ec-ai:v1:inbox:r1$/);
});

// ─── Fair queue ──────────────────────────────────────────────────────────────

test("the holder's queue is round robin across tabs, one job at a time", async () => {
	const q = new FairQueue();
	const order: string[] = [];
	const gate = deferred();
	const jobs = [
		q.run({ id: "a1", lane: "A" }, async () => {
			order.push("a1");
			await gate.promise;
		}),
		q.run({ id: "a2", lane: "A" }, async () => void order.push("a2")),
		q.run({ id: "a3", lane: "A" }, async () => void order.push("a3")),
		q.run({ id: "b1", lane: "B" }, async () => void order.push("b1")),
	];
	await tick();
	assert.deepEqual(order, ["a1"]);
	// B's one job goes before A's second and third.
	assert.deepEqual(q.info("b1"), { ahead: 1, aheadTabs: 1, running: false });
	assert.deepEqual(q.info("a2"), { ahead: 2, aheadTabs: 1, running: false });
	assert.equal(q.stats().queued, 3);
	gate.resolve();
	await Promise.all(jobs);
	assert.deepEqual(order, ["a1", "b1", "a2", "a3"]);
	assert.equal(q.idle, true);
});

test("the holder's own calls start at once until another tab waits, then take turns", async () => {
	const q = new FairQueue();
	const gate = deferred();
	const order: string[] = [];
	const own1 = q.run({ id: "s1", lane: "self", bypass: true }, async () => {
		order.push("s1");
		await gate.promise;
	});
	const own2 = q.run({ id: "s2", lane: "self", bypass: true }, async () => void order.push("s2"));
	await tick();
	assert.deepEqual(order, ["s1", "s2"], "a single tab is as before: nothing waits");
	const other = q.run({ id: "o1", lane: "other" }, async () => void order.push("o1"));
	const own3 = q.run({ id: "s3", lane: "self", bypass: true }, async () => void order.push("s3"));
	await tick();
	assert.equal(q.state("o1"), "queued");
	assert.equal(q.state("s3"), "queued", "another tab is waiting, so the holder's call queues too");
	gate.resolve();
	await Promise.all([own1, own2, other, own3]);
	assert.deepEqual(order, ["s1", "s2", "o1", "s3"]);
});

test("a queued job can be cancelled, alone or with everything its tab asked for", async () => {
	const q = new FairQueue();
	const gate = deferred();
	const first = q.run({ id: "x", lane: "A" }, () => gate.promise);
	const ctl = new AbortController();
	const second = q.run({ id: "y", lane: "B", signal: ctl.signal }, async () => "ran");
	const third = q.run({ id: "z", lane: "C" }, async () => "ran");
	const fourth = q.run({ id: "w", lane: "C" }, async () => "ran");
	ctl.abort();
	await assert.rejects(second, (e: unknown) => e instanceof QueueCancelledError && e.message === "Stopped");
	assert.equal(q.cancelLane("C", "The asking tab closed."), 2);
	await assert.rejects(third, QueueCancelledError);
	await assert.rejects(fourth, QueueCancelledError);
	gate.resolve();
	await first;
	assert.equal(q.idle, true);
});

test("a client that can run several jobs at once gets them, still in turn", async () => {
	const q = new FairQueue({ concurrency: 2 });
	let running = 0;
	let peak = 0;
	const job = (id: string, lane: string) =>
		q.run({ id, lane }, async () => {
			running++;
			peak = Math.max(peak, running);
			await tick(5);
			running--;
		});
	await Promise.all([job("a1", "A"), job("a2", "A"), job("b1", "B"), job("b2", "B")]);
	assert.equal(peak, 2);
});

// ─── RPC between realms ──────────────────────────────────────────────────────

test("progress, streamed chunks and the result reach the asking tab", async () => {
	const w = world();
	const a = await w.realm("A");
	const b = await w.realm("B");
	assert.ok(await a.claim(KEY, "translate", "opus-mt-en-de"));
	assert.equal(await b.locate(KEY), "A", "the holder is found through the lock's clientId");
	const progress: unknown[] = [];
	const chunks: unknown[] = [];
	const queue: unknown[] = [];
	const out = await b.call("A", req("t-echo", { text: "hallo" }), {
		onProgress: (p) => progress.push(p),
		onChunk: (c) => chunks.push(c),
		onQueue: (q) => queue.push(q),
	});
	assert.deepEqual(out, { echoed: { text: "hallo" } });
	assert.deepEqual(progress, [{ pct: 0.5, message: "half" }]);
	assert.deepEqual(chunks, ["a", "b"]);
	assert.ok(queue.length >= 1, "the ack or the start said where the job stood");
	assert.equal(ran.at(-1)?.from, "B");
	a.stop();
	b.stop();
});

test("a cancel from the asking tab stops the work in the holder", async () => {
	const w = world();
	const a = await w.realm("A");
	const b = await w.realm("B");
	await a.claim(KEY, "translate", "opus-mt-en-de");
	const ctl = new AbortController();
	const before = { ...hang };
	const call = b.call("A", req("t-hang"), { signal: ctl.signal });
	await until(() => hang.started > before.started);
	ctl.abort();
	await assert.rejects(call, /Stopped/);
	await until(() => hang.aborted > before.aborted);
	a.stop();
	b.stop();
});

test("a call with a time limit fails with a timeout and is cancelled in the holder", async () => {
	const w = world();
	const a = await w.realm("A");
	const b = await w.realm("B");
	await a.claim(KEY, "translate", "opus-mt-en-de");
	const before = { ...hang };
	await assert.rejects(b.call("A", req("t-hang"), { timeoutMs: 60 }), (e: unknown) => {
		return e instanceof SharedModelError && e.code === "timeout" && !e.retryable;
	});
	await until(() => hang.aborted > before.aborted);
	a.stop();
	b.stop();
});

test("the holder closing mid-request is a retryable error, and the lock is free for the retry", async () => {
	const w = world();
	const a = await w.realm("A");
	const b = await w.realm("B");
	await a.claim(KEY, "translate", "opus-mt-en-de");
	const before = { ...hang };
	const call = b.call("A", req("t-hang"));
	await until(() => hang.started > before.started);
	w.kill("A");
	await assert.rejects(call, (e: unknown) => {
		assert.ok(e instanceof SharedModelError);
		assert.equal(e.code, "holder-gone");
		assert.equal(isRetryableSharedError(e), true);
		return true;
	});
	// Whichever tab wins the lock loads; here B does.
	assert.ok(await b.claim(KEY, "translate", "opus-mt-en-de"));
	assert.equal(b.holds(KEY), true);
	b.stop();
});

test("a holder that stops answering (frozen) fails the call by the deadline, saying so", async () => {
	const w = world();
	const a = await w.realm("A");
	const b = await w.realm("B", { ackMs: 80, pingMs: 40, silenceMs: 120 });
	await a.claim(KEY, "translate", "opus-mt-en-de");
	w.bus.frozen.add("A");
	const started = Date.now();
	await assert.rejects(b.call("A", req("t-echo", 1)), (e: unknown) => {
		assert.ok(e instanceof SharedModelError);
		assert.equal(e.code, "holder-silent");
		assert.equal(e.retryable, false, "the tab is alive: loading a second copy is not the answer");
		assert.match(e.message, /another tab of this browser, which stopped answering/);
		return true;
	});
	assert.ok(Date.now() - started < 2_000, "failed by the deadline, not hung");
	w.bus.frozen.delete("A");
	a.stop();
	b.stop();
});

test("a holder Chrome froze, which still gets messages, turns work away at once and says which tab to wake", async () => {
	// Chrome 149 hands a frozen page BroadcastChannel messages while its workers
	// stand still: it acked, started and answered pings for a job that never ran.
	const w = world();
	const a = await w.realm("A");
	const b = await w.realm("B");
	await a.claim(KEY, "translate", "opus-mt-en-de");
	const before = { ...hang };
	const running = b.call("A", req("t-hang"));
	await until(() => hang.started > before.started);
	a.setFrozen(true);
	const frozenError = (e: unknown) => {
		assert.ok(e instanceof SharedModelError);
		assert.equal(e.code, "holder-silent");
		assert.equal(e.retryable, false, "the tab is alive and still holds the model");
		assert.match(e.message, /translate is loaded in another tab of this browser, which Chrome froze in the background/);
		return true;
	};
	await assert.rejects(running, frozenError, "the job it could not finish failed at once");
	assert.equal(hang.aborted, before.aborted + 1, "and was stopped in the holder");
	const started = Date.now();
	await assert.rejects(b.call("A", req("t-echo", 1)), frozenError, "a new request is turned away");
	assert.ok(Date.now() - started < 500, "at once, not by a deadline");
	a.setFrozen(false);
	assert.deepEqual(await b.call("A", req("t-echo", 2)), { echoed: 2 }, "awake, it serves again");
	a.stop();
	b.stop();
});

test("a holder that went silent mid-job is checked: alive means silent, gone means retry", async () => {
	const w = world();
	const a = await w.realm("A");
	const b = await w.realm("B", { ackMs: 80, pingMs: 30, silenceMs: 100 });
	await a.claim(KEY, "translate", "opus-mt-en-de");
	const before = { ...hang };
	const call = b.call("A", req("t-hang"));
	await until(() => hang.started > before.started);
	// Frozen after it acked: pings go unanswered.
	w.bus.frozen.add("A");
	await assert.rejects(call, (e: unknown) => e instanceof SharedModelError && e.code === "holder-silent");
	w.bus.frozen.delete("A");
	a.stop();
	b.stop();
});

test("a request to a tab that does not hold the model, or for a task it lacks, is refused", async () => {
	const w = world();
	const a = await w.realm("A");
	const b = await w.realm("B");
	await assert.rejects(b.call("A", req("t-echo")), (e: unknown) => {
		return e instanceof SharedModelError && e.code === "not-holder" && e.retryable;
	});
	await a.claim(KEY, "translate", "opus-mt-en-de");
	await assert.rejects(b.call("A", req("no-such-task")), (e: unknown) => {
		return e instanceof SharedModelError && e.code === "unknown-task" && /Reload that tab/.test(e.message);
	});
	a.stop();
	b.stop();
});

test("a payload that cannot be cloned fails the call at once", async () => {
	const w = world();
	const a = await w.realm("A");
	const b = await w.realm("B");
	await a.claim(KEY, "translate", "opus-mt-en-de");
	await assert.rejects(b.call("A", req("t-echo", { fn: () => 1 })), /could not be cloned|DataCloneError|function/i);
	assert.equal(b.client.pendingCount(), 0);
	a.stop();
	b.stop();
});

test("the holder serves tabs in turn: one tab's three jobs do not hold up another's one", async () => {
	const w = world();
	const a = await w.realm("A");
	const b = await w.realm("B");
	const c = await w.realm("C");
	await a.claim(KEY, "translate", "opus-mt-en-de");
	slowOrder.length = 0;
	const waits: unknown[] = [];
	const calls = [
		b.call("A", req("t-slow", { tag: "b1" })),
		b.call("A", req("t-slow", { tag: "b2" })),
		b.call("A", req("t-slow", { tag: "b3" })),
	];
	await tick(1);
	calls.push(c.call("A", req("t-slow", { tag: "c1" }), { onQueue: (q) => waits.push(q) }));
	await Promise.all(calls);
	assert.deepEqual(slowOrder, ["b1", "c1", "b2", "b3"]);
	assert.ok(
		waits.some((q) => (q as { ahead: number; running: boolean }).ahead > 0 && !(q as { running: boolean }).running),
		"the second tab heard it was waiting behind another tab's job",
	);
	a.stop();
	b.stop();
	c.stop();
});

test("a lease another tab opens is held in the holder until it is closed, or that tab closes", async () => {
	const w = world();
	const a = await w.realm("A");
	const b = await w.realm("B");
	const leases = { open: 0, released: 0 };
	a.setHooks({
		leaseForRemote: async () => {
			leases.open++;
			return { release: () => void leases.released++ };
		},
	});
	await a.claim(KEY, "translate", "opus-mt-en-de");
	const first = (await b.call("A", {
		...req("@lease.open", { key: KEY, family: "translate", variant: "opus-mt-en-de", priority: "background" }),
	})) as { leaseId: string };
	assert.ok(first.leaseId);
	assert.equal(a.busyForOthers(KEY), true, "an open lease keeps the copy for that tab");
	await b.call("A", req("@lease.close", { leaseId: first.leaseId }));
	assert.equal(leases.released, 1);
	// A second lease, and then the asking tab closes without closing it.
	await b.call("A", req("@lease.open", { key: KEY, family: "translate", variant: "opus-mt-en-de", priority: "background" }));
	w.kill("B");
	await until(() => leases.released === 2);
	assert.equal(a.heldModels()[0]?.proxyLeases, 0);
	a.stop();
});

test("other tabs' recent use keeps the copy for a minute after their last job", async () => {
	const w = world();
	const a = await w.realm("A");
	const b = await w.realm("B");
	await a.claim(KEY, "translate", "opus-mt-en-de");
	assert.equal(a.busyForOthers(KEY), false);
	await b.call("A", req("t-echo", 2));
	assert.equal(a.busyForOthers(KEY), true);
	const until = a.keptForOthersUntil(KEY);
	assert.ok(until > Date.now() + 50_000 && until <= Date.now() + 60_000);
	assert.equal(a.busyForOthers(KEY, Date.now() + 61_000), false);
	a.stop();
	b.stop();
});

// ─── The manager: a second tab attaches instead of loading ───────────────────

function shareableTranslate(loads: { n: number; unloads: number }) {
	registerFamily({
		family: "translate",
		singleVariant: true,
		load: async () => {
			loads.n++;
		},
		unload: async () => {
			loads.unloads++;
		},
		share: {},
	});
}

test("a tab asking for a model another tab holds loads nothing and leases that copy", async () => {
	_resetManagerForTests();
	const w = world();
	const a = await w.realm("A");
	const b = await w.realm("B");
	const leases = { open: 0, released: 0 };
	a.setHooks({
		leaseForRemote: async () => {
			leases.open++;
			return { release: () => void leases.released++ };
		},
	});
	const loads = { n: 0, unloads: 0 };
	shareableTranslate(loads);
	_setSharedHostForTests(b);
	const key = sharedKeyFor("translate", "opus-mt-en-de") as string;
	assert.equal(key, KEY);
	await a.claim(key, "translate", "opus-mt-en-de");
	const lease = await acquire("translate", { variant: "opus-mt-en-de", reason: "test" });
	assert.equal(loads.n, 0, "no second copy");
	const e = getEntry("translate");
	assert.equal(e?.state, "ready");
	assert.deepEqual(e?.remote, { holder: "A", where: "tab" });
	assert.equal(e ? e.ramBytes + e.vramBytes : -1, 0, "its bytes are counted in the holder's tab");
	assert.equal(leases.open, 1, "the holder keeps a lease for this tab");
	lease.release();
	await until(() => leases.released === 1);
	a.stop();
	b.stop();
	_resetManagerForTests();
});

test("when the holder closes, the entry lets go and the next acquire loads here, once", async () => {
	_resetManagerForTests();
	const w = world();
	const a = await w.realm("A");
	const b = await w.realm("B");
	a.setHooks({ leaseForRemote: async () => ({ release: () => {} }) });
	const loads = { n: 0, unloads: 0 };
	shareableTranslate(loads);
	_setSharedHostForTests(b);
	await a.claim(KEY, "translate", "opus-mt-en-de");
	const held = await acquire("translate", { variant: "opus-mt-en-de", reason: "a job" });
	w.kill("A");
	await until(() => getEntry("translate")?.remote == null);
	assert.equal(getEntry("translate")?.state, "unloaded");
	assert.equal(getEntry("translate")?.leases, 1, "the job's lease is kept across the hand-over");
	const again = await acquire("translate", { variant: "opus-mt-en-de", reason: "retry" });
	assert.equal(loads.n, 1, "loaded here, once");
	assert.equal(b.holds(KEY), true, "and this tab now holds the lock");
	again.release();
	held.release();
	b.stop();
	_resetManagerForTests();
});

test("a proxy's re-route after the holder closed loads the same model here, not a model with no id", async () => {
	_resetManagerForTests();
	const w = world();
	const a = await w.realm("A");
	const b = await w.realm("B");
	a.setHooks({ leaseForRemote: async () => ({ release: () => {} }) });
	const loaded: (string | null)[] = [];
	let remote: { reroute(): Promise<void> } | null = null;
	registerFamily({
		family: "translate",
		singleVariant: true,
		load: async (variant) => {
			if (!variant) throw new Error("needs a model id");
			loaded.push(variant);
		},
		unload: async () => {},
		share: {
			attachRemote: (_variant, r) => {
				remote = r;
			},
		},
	});
	_setSharedHostForTests(b);
	await a.claim(KEY, "translate", "opus-mt-en-de");
	const held = await acquire("translate", { variant: "opus-mt-en-de", reason: "a job" });
	w.kill("A");
	// The lock going free detaches the entry first, as it did live with Qwen 4B in two tabs.
	await until(() => getEntry("translate")?.remote == null);
	assert.equal(getEntry("translate")?.variant, null);
	await (remote as unknown as { reroute(): Promise<void> }).reroute();
	assert.deepEqual(loaded, ["opus-mt-en-de"]);
	assert.equal(getEntry("translate")?.state, "ready");
	held.release();
	b.stop();
	_resetManagerForTests();
});

test("the local half of runShared refuses to load a model another tab holds", async () => {
	_resetManagerForTests();
	const w = world();
	const a = await w.realm("A");
	const b = await w.realm("B");
	const loads = { n: 0, unloads: 0 };
	shareableTranslate(loads);
	_setSharedHostForTests(b);
	await a.claim(KEY, "translate", "opus-mt-en-de");
	await assert.rejects(
		acquire("translate", { variant: "opus-mt-en-de", reason: "local", sharedLocalOnly: true }),
		(e: unknown) => e instanceof SharedModelError && e.code === "not-holder" && e.retryable,
	);
	assert.equal(loads.n, 0);
	a.stop();
	b.stop();
	_resetManagerForTests();
});

test("runShared sends the work to the tab holding the model, and retries once where the lock went", async () => {
	_resetManagerForTests();
	const w = world();
	const a = await w.realm("A");
	const b = await w.realm("B");
	const loads = { n: 0, unloads: 0 };
	shareableTranslate(loads);
	_setSharedHostForTests(b);
	await a.claim(KEY, "translate", "opus-mt-en-de");
	let localRuns = 0;
	const local = async () => {
		const lease = await acquire("translate", { variant: "opus-mt-en-de", reason: "local", sharedLocalOnly: true });
		localRuns++;
		lease.release();
		return { echoed: "local" };
	};
	const progress: unknown[] = [];
	const out = await runShared({
		family: "translate",
		variant: "opus-mt-en-de",
		task: "t-echo",
		payload: "remote please",
		local,
		onProgress: (p) => progress.push(p),
	});
	assert.deepEqual(out, { echoed: "remote please" });
	assert.equal(localRuns, 0);
	assert.equal(progress.length, 1);
	// The holder closes mid-request: the asking tab wins the lock, loads, and answers itself.
	const before = { ...hang };
	const pending = runShared({ family: "translate", variant: "opus-mt-en-de", task: "t-hang", payload: null, local });
	await until(() => hang.started > before.started);
	w.kill("A");
	assert.deepEqual(await pending, { echoed: "local" });
	assert.equal(localRuns, 1);
	assert.equal(loads.n, 1);
	b.stop();
	_resetManagerForTests();
});

test("a model other tabs are using is kept: not evictable while they work or for a minute after", async () => {
	_resetManagerForTests();
	const w = world();
	const b = await w.realm("B");
	const c = await w.realm("C");
	const loads = { n: 0, unloads: 0 };
	shareableTranslate(loads);
	_setSharedHostForTests(b);
	const lease = await acquire("translate", { variant: "opus-mt-en-de", reason: "own" });
	lease.release();
	assert.equal(loads.n, 1);
	assert.equal(b.holds(KEY), true, "the first tab to load claims the lock");
	const own = getEntry("translate");
	assert.ok(own && isEvictable(own), "idle and unshared: evictable as before");
	await c.call("B", req("t-echo", 3));
	const shared = getEntry("translate");
	assert.equal(shared?.sharing?.keptForOthers, true);
	assert.ok(shared && !isEvictable(shared), "another tab used it within the minute");
	const snap = getSnapshot();
	assert.equal(snap.sharing?.held[0]?.key, KEY);
	b.stop();
	c.stop();
	_resetManagerForTests();
});

test("without a shared-models host (no Web Locks) a family loads in every tab as before", async () => {
	_resetManagerForTests();
	const loads = { n: 0, unloads: 0 };
	shareableTranslate(loads);
	_setSharedHostForTests(null);
	const lease = await acquire("translate", { variant: "opus-mt-en-de", reason: "plain" });
	assert.equal(loads.n, 1);
	assert.equal(getEntry("translate")?.remote ?? null, null);
	lease.release();
	let ranLocal = 0;
	const out = await runShared({
		family: "translate",
		variant: "opus-mt-en-de",
		task: "t-echo",
		payload: null,
		local: async () => ++ranLocal,
	});
	assert.equal(out, 1);
	_resetManagerForTests();
});

test("browserLocks and browserChannels report a browser without the pieces", () => {
	const g = globalThis as unknown as { navigator?: unknown; BroadcastChannel?: unknown };
	const nav = Object.getOwnPropertyDescriptor(globalThis, "navigator");
	const bc = g.BroadcastChannel;
	try {
		Object.defineProperty(globalThis, "navigator", { value: { userAgent: "x" }, configurable: true });
		assert.equal(browserLocks(), null, "no navigator.locks: sharing stays off");
		Object.defineProperty(globalThis, "navigator", {
			value: { locks: { request: () => Promise.resolve(), query: () => Promise.resolve({}) } },
			configurable: true,
		});
		assert.ok(browserLocks());
		g.BroadcastChannel = undefined;
		assert.equal(browserChannels(), null, "no BroadcastChannel: sharing stays off");
	} finally {
		if (nav) Object.defineProperty(globalThis, "navigator", nav);
		else Reflect.deleteProperty(globalThis, "navigator");
		g.BroadcastChannel = bc;
	}
});

// ─── The shared budget ───────────────────────────────────────────────────────

function report(id: string, gb: number, at: number, locks = true): RealmReport {
	return { realmId: id, ramBytes: gb * GB, vramBytes: 0, pressure: "ok", ready: [], at, locks };
}

test("the shared budget counts a hidden or frozen tab by its lock, however old its report", () => {
	const now = 1_000_000;
	const old = report("hidden", 3, now - 10 * 60_000);
	assert.equal(reportCounts(old, now, null), false, "by age alone a ten-minute-old report fell out of the budget");
	assert.equal(reportCounts(old, now, { tabs: new Set(["hidden"]), at: now }), true, "its lock says it is alive");
	assert.equal(reportCounts(old, now, { tabs: new Set(), at: now }), false, "its lock is gone: it closed");
	const fresh = report("new", 1, now);
	assert.equal(reportCounts(fresh, now, { tabs: new Set(), at: now - 1 }), true, "a report newer than the lock query waits for the next one");
	const noLocks = report("old-build", 1, now - 1_000, false);
	assert.equal(reportCounts(noLocks, now, { tabs: new Set(), at: now }), true, "a realm without locks is judged by age, as before");
	const sum = sumOthers([old, report("b", 2, now)], now, { tabs: new Set(["hidden", "b"]), at: now });
	assert.equal(sum.ramBytes, 5 * GB);
	assert.equal(sum.count, 2);
});

test("this tab's budget subtracts every other tab's models, and forgets a tab whose lock went", () => {
	_resetRealmSyncForTests();
	const now = Date.now();
	_receiveReportForTests(report("t1", 3, now - 5 * 60_000));
	_receiveReportForTests(report("t2", 1.5, now));
	// Before the first lock query, the stale-looking report is kept, not counted.
	assert.equal(otherRealms(now).ramBytes, 1.5 * GB);
	setLiveRealms(new Set(["t1", "t2"]), now);
	assert.equal(otherRealms(now).ramBytes, 4.5 * GB, "both tabs' models count");
	setLiveRealms(new Set(["t2"]), now + 1);
	assert.equal(otherRealms(now + 1).ramBytes, 1.5 * GB, "t1 closed");
	assert.equal(otherRealms(now + 1).count, 1);
	_resetRealmSyncForTests();
});

test("another tab's report is taken in without an answer: no loop between tabs", async () => {
	// It was answered with this tab's own report, which the other tab answered
	// in turn: an endless loop with two tabs and a storm that froze three.
	_resetManagerForTests();
	_resetRealmSyncForTests();
	const g = globalThis as { window?: unknown; document?: unknown };
	const had = { window: g.window, document: g.document };
	g.window = { addEventListener() {}, removeEventListener() {} };
	g.document = { addEventListener() {}, removeEventListener() {}, visibilityState: "visible", hidden: false };
	const stop = startBrowserAiManager();
	const peer = new BroadcastChannel("ec-browser-ai");
	let answers = 0;
	peer.onmessage = (ev: MessageEvent) => {
		const d = ev.data as Partial<RealmReport> | null;
		if (d && typeof d.realmId === "string" && d.realmId !== "peer" && typeof d.ramBytes === "number") answers++;
	};
	try {
		// This tab's own start-up report comes first, late on a busy machine: wait for it, then for quiet.
		const deadline = Date.now() + 20_000;
		let before = -1;
		while ((answers === 0 || answers !== before) && Date.now() < deadline) {
			before = answers;
			await new Promise((r) => setTimeout(r, 500));
		}
		assert.ok(before > 0, "the start-up report was heard");
		for (let i = 0; i < 5; i++) peer.postMessage(report("peer", 1, Date.now()));
		while (!getSnapshot().others?.some((o) => o.id === "peer") && Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 50));
		}
		await new Promise((r) => setTimeout(r, 300));
		assert.equal(answers - before, 0, "five reports came in; none was answered");
		assert.ok(
			getSnapshot().others?.some((o) => o.id === "peer"),
			"the report itself was taken in",
		);
	} finally {
		peer.close();
		stop();
		g.window = had.window;
		g.document = had.document;
		_resetManagerForTests();
		_resetRealmSyncForTests();
	}
});

// ─── Stage 2: the shared AI worker as a holder ───────────────────────────────

test("runShared asks the shared AI worker to load a model nobody holds, then uses its copy", async () => {
	_resetManagerForTests();
	const w = world();
	const worker = await w.realm("W1");
	const b = await w.realm("B");
	const loads = { n: 0, unloads: 0 };
	shareableTranslate(loads);
	_setSharedHostForTests(b);
	let workerLoads = 0;
	worker.setHooks({
		leaseForRemote: async () => ({ release: () => {} }),
		control: (task) =>
			task === "@load"
				? async (payload) => {
						const p = payload as { key: string; family: string; variant: string };
						workerLoads++;
						await worker.claim(p.key, p.family, p.variant);
						return { held: true };
					}
				: null,
	});
	const failures: string[] = [];
	setSharedWorkerRoute({ id: "W1", families: new Set(["translate"]), failed: (r) => void failures.push(r) });
	let localRuns = 0;
	try {
		const out = await runShared({
			family: "translate",
			variant: "opus-mt-en-de",
			task: "t-echo",
			payload: "via the worker",
			local: async () => {
				localRuns++;
				return null;
			},
		});
		assert.deepEqual(out, { echoed: "via the worker" });
		assert.equal(workerLoads, 1, "the worker loaded it");
		assert.equal(worker.holds(KEY), true);
		assert.equal(localRuns, 0, "the tab loaded nothing");
		assert.equal(loads.n, 0);
		assert.deepEqual(failures, []);
		// A second call finds the worker by its lock: no second @load.
		await runShared({ family: "translate", variant: "opus-mt-en-de", task: "t-echo", payload: 2, local: async () => null });
		assert.equal(workerLoads, 1);
	} finally {
		setSharedWorkerRoute(null);
		worker.stop();
		b.stop();
		_resetManagerForTests();
	}
});

test("a shared AI worker that is gone sends the tab back to stage 1 at once", async () => {
	_resetManagerForTests();
	const w = world();
	const b = await w.realm("B");
	const loads = { n: 0, unloads: 0 };
	shareableTranslate(loads);
	_setSharedHostForTests(b);
	const failures: string[] = [];
	// The link still names a worker whose realm has closed (no presence lock).
	setSharedWorkerRoute({
		id: "W2",
		families: new Set(["translate"]),
		failed: (r) => {
			failures.push(r);
			setSharedWorkerRoute(null);
		},
	});
	try {
		const out = await runShared({
			family: "translate",
			variant: "opus-mt-en-de",
			task: "t-echo",
			payload: null,
			local: async () => {
				const lease = await acquire("translate", { variant: "opus-mt-en-de", reason: "local", sharedLocalOnly: true });
				lease.release();
				return "local";
			},
		});
		assert.equal(out, "local");
		assert.equal(failures.length, 1);
		assert.match(failures[0] ?? "", /could not load translate/);
		assert.equal(loads.n, 1, "loaded in the tab, as in stage 1");
		assert.equal(b.holds(KEY), true);
	} finally {
		setSharedWorkerRoute(null);
		b.stop();
		_resetManagerForTests();
	}
});

test("a shared AI worker that stops answering is dropped: the call runs in the tab, which ignores the worker's lock", async () => {
	_resetManagerForTests();
	const w = world();
	const worker = await w.realm("W3");
	const b = await w.realm("B", { ackMs: 60, pingMs: 30, silenceMs: 100 });
	worker.setHooks({ leaseForRemote: async () => ({ release: () => {} }) });
	await worker.claim(KEY, "translate", "opus-mt-en-de");
	const loads = { n: 0, unloads: 0 };
	shareableTranslate(loads);
	_setSharedHostForTests(b);
	const failures: string[] = [];
	setSharedWorkerRoute({
		id: "W3",
		families: new Set(["translate"]),
		failed: (r) => {
			failures.push(r);
			ignoreHolder("W3");
			setSharedWorkerRoute(null);
		},
	});
	w.bus.frozen.add("W3");
	try {
		const out = await runShared({
			family: "translate",
			variant: "opus-mt-en-de",
			task: "t-echo",
			payload: null,
			local: async () => {
				const lease = await acquire("translate", { variant: "opus-mt-en-de", reason: "local", sharedLocalOnly: true });
				lease.release();
				return "local";
			},
		});
		assert.equal(out, "local");
		assert.deepEqual(failures, ["it stopped answering"]);
		assert.equal(loads.n, 1, "loaded here although the silent worker still holds the lock");
		assert.equal(b.holds(KEY), false, "without taking the lock the worker holds");
		assert.equal(isIgnoredHolder("W3"), true);
	} finally {
		w.bus.frozen.delete("W3");
		setSharedWorkerRoute(null);
		worker.stop();
		b.stop();
		_resetManagerForTests();
	}
});

test("without SharedWorker (or outside a page) the link does nothing and stage 1 carries on", async () => {
	const { linkSharedAiWorker, sharedWorkerLinkState, sharedWorkerWanted } = await import(
		"../packages/actioneditor-editor/services/browser-ai/shared-ai-link"
	);
	const stop = linkSharedAiWorker();
	stop();
	assert.equal(sharedWorkerLinkState().state, "off");
	assert.equal(sharedWorkerWanted(), process.env.PUBLIC_BROWSER_AI_SHARED_WORKER === "on", "off by default");
	assert.equal(sharedWorkerRoute(), null);
});

// ─── Kokoro and Whisper: the speech globals are wrapped once the bridge defines them ──

test("the speech globals answer with the shared wrappers only once the bridge has defined them", async () => {
	const g = globalThis as unknown as { window?: Record<string, unknown> };
	const hadWindow = "window" in g;
	const prev = g.window;
	const fakeWindow: Record<string, unknown> = {};
	g.window = fakeWindow;
	try {
		_resetManagerForTests();
		const calls: string[] = [];
		registerFamily({ family: "kokoro", singleVariant: true, load: async () => void calls.push("load"), unload: async () => {}, share: {} });
		await import("../lib/browser-ai/families/speech");
		assert.equal(fakeWindow.__CFS_ttsGenerate, undefined, "no bridge yet: callers still load the script first");
		const original = async (text: string, opts?: { voice?: string }) => {
			calls.push(`tts:${text}:${opts?.voice ?? ""}`);
			return new Blob(["wav"]);
		};
		fakeWindow.__CFS_ttsGenerate = original;
		const wrapped = fakeWindow.__CFS_ttsGenerate as typeof original;
		assert.notEqual(wrapped, original, "the global is the shared wrapper");
		_setSharedHostForTests(null);
		const out = await wrapped("hello", { voice: "af_heart" });
		assert.ok(out instanceof Blob);
		assert.deepEqual(calls, ["load", "tts:hello:af_heart"], "with no other tab, it loads here under a lease and runs the bridge's own function");
		assert.equal(getEntry("kokoro")?.state, "ready", "the ledger counts it now");

		// Whisper is told the language: without it, it names one for every minute by itself (an English speech came back in Welsh).
		registerFamily({ family: "whisper", singleVariant: true, load: async () => {}, unload: async () => {}, share: {} });
		const heardIn: unknown[] = [];
		fakeWindow.__CFS_sttGenerate = async (_: Blob, opts?: { language?: string | null }) => {
			heardIn.push(opts?.language ?? null);
			return { text: "", words: [] };
		};
		const hear = fakeWindow.__CFS_sttGenerate as (audio: Blob, opts?: { language?: string | null }) => Promise<unknown>;
		await hear(new Blob(["wav"]), { language: "en" });
		await hear(new Blob(["wav"]));
		assert.deepEqual(heardIn, ["en", null]);
		// The tab that holds the model is told too.
		const { readFileSync } = await import("node:fs");
		const src = readFileSync(new URL("../lib/browser-ai/families/speech.ts", import.meta.url), "utf8");
		assert.match(src, /payload: \{ audio, language, variant \}/);
		assert.match(src, /return localStt\(audio, language \?\? null, variant\);/);
	} finally {
		if (hadWindow) g.window = prev;
		else Reflect.deleteProperty(g, "window");
		_resetManagerForTests();
	}
});

// ─── The families shared since: speech builds, teardown, the GPU tracks ─────

test("Whisper's and Kokoro's model locks name the build: repository, backend and dtype", async () => {
	const { KOKORO_VARIANT, WHISPER_WASM_VARIANT, WHISPER_WEBGPU_VARIANT, speechBuild, whisperFamily, kokoroFamily } = await import(
		"../lib/browser-ai/families/speech"
	);
	const webgpu = modelKey(speechBuild("whisper", WHISPER_WEBGPU_VARIANT));
	const wasm = modelKey(speechBuild("whisper", WHISPER_WASM_VARIANT));
	assert.notEqual(webgpu, wasm, "Whisper on WebGPU (fp32 encoder, q4 decoder) is another model than Whisper on wasm (q8)");
	assert.deepEqual(parseModelKey(webgpu), {
		family: "whisper",
		variant: "onnx-community/whisper-small_timestamped",
		backend: "webgpu",
		dtype: "encoder_model=fp32,decoder_model_merged=q4",
	});
	assert.deepEqual(parseModelKey(modelKey(speechBuild("kokoro", KOKORO_VARIANT))), {
		family: "kokoro",
		variant: "onnx-community/Kokoro-82M-v1.0-ONNX",
		backend: "wasm",
		dtype: "q8",
	});
	assert.deepEqual(speechBuild("kokoro", null), { family: "kokoro", variant: null });
	_resetManagerForTests();
	registerFamily(whisperFamily);
	registerFamily(kokoroFamily);
	assert.equal(sharedKeyFor("whisper", WHISPER_WEBGPU_VARIANT), webgpu, "the manager locks the same build");
	assert.equal(sharedKeyFor("whisper", WHISPER_WASM_VARIANT), wasm);
	_resetManagerForTests();
});

function shareableSpeakers(calls: { loads: number; unloads: number }, gate?: Promise<void>) {
	registerFamily({
		family: "speakers",
		singleVariant: true,
		load: async () => {
			calls.loads++;
			await gate;
		},
		unload: async () => {
			calls.unloads++;
		},
		share: {},
	});
}

test("a client's word that its model died frees the ledger and the lock, but not mid-load or for another tab's copy", async () => {
	_resetManagerForTests();
	const w = world();
	const b = await w.realm("B");
	const calls = { loads: 0, unloads: 0 };
	shareableSpeakers(calls);
	_setSharedHostForTests(b);
	const key = sharedKeyFor("speakers", null) as string;
	(await acquire("speakers", { reason: "a job", sharedLocalOnly: true })).release();
	assert.equal(b.holds(key), true);
	// The worker crashed (or the client unloaded it itself): the next tab to ask loads it.
	noteUnloaded("speakers");
	assert.equal(getEntry("speakers")?.state, "unloaded");
	assert.equal(getEntry("speakers") ? (getEntry("speakers")?.ramBytes ?? 0) + (getEntry("speakers")?.vramBytes ?? 0) : -1, 0);
	await until(() => !b.holds(key));
	// Mid-load the load's own outcome decides: a report from the client changes nothing.
	_resetManagerForTests();
	const gate = deferred();
	shareableSpeakers(calls, gate.promise);
	_setSharedHostForTests(b);
	const loading = acquire("speakers", { reason: "a job", sharedLocalOnly: true });
	await until(() => getEntry("speakers")?.state === "loading");
	noteUnloaded("speakers");
	assert.equal(getEntry("speakers")?.state, "loading");
	gate.resolve();
	(await loading).release();
	assert.equal(getEntry("speakers")?.state, "ready");
	assert.equal(b.holds(key), true);
	b.stop();
	// A copy in another tab: this tab's report is not about it.
	_resetManagerForTests();
	const w2 = world();
	const a2 = await w2.realm("A");
	const b2 = await w2.realm("B");
	a2.setHooks({ leaseForRemote: async () => ({ release: () => {} }) });
	shareableSpeakers(calls);
	_setSharedHostForTests(b2);
	await a2.claim(key, "speakers", null);
	const attached = await acquire("speakers", { reason: "attach" });
	assert.deepEqual(getEntry("speakers")?.remote, { holder: "A", where: "tab" });
	noteUnloaded("speakers");
	assert.equal(getEntry("speakers")?.state, "ready");
	assert.deepEqual(getEntry("speakers")?.remote, { holder: "A", where: "tab" });
	attached.release();
	a2.stop();
	b2.stop();
	_resetManagerForTests();
});

test("a job's model is let go when the job ends, unless a lease or another tab still uses it", async () => {
	_resetManagerForTests();
	const w = world();
	const b = await w.realm("B");
	const c = await w.realm("C");
	const calls = { loads: 0, unloads: 0 };
	shareableSpeakers(calls);
	_setSharedHostForTests(b);
	const key = sharedKeyFor("speakers", null) as string;
	const lease = await acquire("speakers", { reason: "a job", sharedLocalOnly: true });
	assert.equal(await unloadIfIdle("speakers"), false, "a lease is open");
	lease.release();
	assert.equal(await unloadIfIdle("speakers"), true);
	assert.equal(calls.unloads, 1);
	await until(() => !b.holds(key));
	// Another tab ran a job on this copy a moment ago: it stays for them.
	(await acquire("speakers", { reason: "a job", sharedLocalOnly: true })).release();
	await c.call("B", { key, family: "speakers", variant: null, task: "s-noop", payload: null, priority: "interactive" });
	assert.equal(await unloadIfIdle("speakers"), false);
	assert.equal(calls.unloads, 1);
	b.stop();
	c.stop();
	_resetManagerForTests();
});
registerSharedTask("speakers", "s-noop", async () => null);

const gpuCalls: string[] = [];
registerSharedTask("talking-portrait", "g-echo", async (payload) => {
	gpuCalls.push("holder");
	return { from: "holder", payload };
});
registerSharedTask("talking-portrait", "g-hang", (_payload, ctx) => {
	gpuCalls.push("holder-hang");
	return new Promise((_resolve, reject) => ctx.signal.addEventListener("abort", () => reject(new Error("Stopped"))));
});

test("a GPU track another tab holds is not claimed here: nothing is handed over and the job goes there", async () => {
	_resetManagerForTests();
	const w = world();
	const a = await w.realm("A");
	const b = await w.realm("B");
	a.setHooks({ leaseForRemote: async () => ({ release: () => {} }) });
	_setSharedHostForTests(b);
	const unloads: string[] = [];
	registerBrowserAiUnloader("chatterbox", () => void unloads.push("chatterbox"));
	registerBrowserAiUnloader("talking-portrait", () => void unloads.push("talking-portrait"));
	// The cloned voice is this tab's GPU track, loaded and idle (its claim spans its load).
	await acquireBrowserAi("chatterbox");
	endGpuJob("chatterbox");
	assert.equal(getEntry("chatterbox")?.state, "ready");
	assert.ok((getEntry("chatterbox")?.ramBytes ?? 0) + (getEntry("chatterbox")?.vramBytes ?? 0) > 0, "its first claim is counted");
	const portraitKey = sharedKeyFor("talking-portrait", null) as string;
	await a.claim(portraitKey, "talking-portrait", null);
	assert.equal(await heldElsewhere("talking-portrait", null), true);
	await assert.rejects(acquireBrowserAi("talking-portrait"), (e: unknown) => isRetryableSharedError(e) && (e as SharedModelError).code === "not-holder");
	assert.deepEqual(unloads, [], "The voice model was not torn down for a job that runs elsewhere");
	assert.equal(getBrowserAiOwner(), "chatterbox");
	let local = 0;
	const out = await runOnGpuTrack({
		owner: "talking-portrait",
		task: "g-echo",
		payload: { still: "x" },
		local: async () => {
			local++;
			return { from: "here", payload: null };
		},
		reason: "test",
	});
	assert.deepEqual(out, { from: "holder", payload: { still: "x" } });
	assert.equal(local, 0);
	await releaseBrowserAi("chatterbox");
	a.stop();
	b.stop();
	_resetManagerForTests();
});

test("a GPU track's holder closing mid-job: the job runs again here, which now loads and holds the model", async () => {
	_resetManagerForTests();
	const w = world();
	const a = await w.realm("A");
	const b = await w.realm("B");
	_setSharedHostForTests(b);
	registerBrowserAiUnloader("talking-portrait", () => {});
	const key = sharedKeyFor("talking-portrait", null) as string;
	await a.claim(key, "talking-portrait", null);
	gpuCalls.length = 0;
	const job = runOnGpuTrack({
		owner: "talking-portrait",
		task: "g-hang",
		payload: null,
		local: async () => {
			await acquireBrowserAi("talking-portrait");
			try {
				return { from: "here" };
			} finally {
				await releaseBrowserAi("talking-portrait");
			}
		},
		reason: "test",
	});
	await until(() => gpuCalls.includes("holder-hang"));
	w.kill("A");
	assert.deepEqual(await job, { from: "here" });
	assert.equal(b.holds(key), true, "this tab claimed the model's lock for its load");
	// Its worker then crashes: the ledger and the lock let go, so the next tab loads it.
	noteBrowserAiGone("talking-portrait");
	assert.equal(getEntry("talking-portrait")?.state, "unloaded");
	await until(() => !b.holds(key));
	b.stop();
	_resetManagerForTests();
});

test("another tab's GPU claim waits for the job running here; this tab's own claim replaces it at once", async () => {
	_resetManagerForTests();
	_setSharedHostForTests(null);
	const unloads: string[] = [];
	registerBrowserAiUnloader("chatterbox", () => void unloads.push("chatterbox"));
	registerBrowserAiUnloader("talking-portrait", () => void unloads.push("talking-portrait"));
	await acquireBrowserAi("chatterbox");
	endGpuJob("chatterbox");
	// This tab's voice job is running when another tab's portrait arrives.
	beginGpuJob("chatterbox");
	let claimed = false;
	const claim = serveOtherTab("talking-portrait", () => acquireBrowserAi("talking-portrait")).then(() => {
		claimed = true;
	});
	await tick(40);
	assert.equal(claimed, false);
	assert.deepEqual(unloads, [], "the voice model is not torn down under a running job");
	assert.equal(getBrowserAiOwner(), "chatterbox");
	endGpuJob("chatterbox");
	await claim;
	assert.deepEqual(unloads, ["chatterbox"]);
	assert.equal(getBrowserAiOwner(), "talking-portrait");
	await releaseBrowserAi("talking-portrait");

	// A wait that runs out frees the queue: the next claim is not held behind it.
	await acquireBrowserAi("chatterbox");
	await assert.rejects(
		() => acquireBrowserAi("talking-portrait", { forOtherTab: true, timeoutMs: 30 }),
		(e: unknown) => e instanceof Error && e.name === "GpuBusyError",
	);
	assert.equal(getBrowserAiOwner(), "chatterbox");
	// This tab's own claim replaces the owner at once, as it always has.
	await acquireBrowserAi("talking-portrait", { timeoutMs: 1_000 });
	assert.equal(getBrowserAiOwner(), "talking-portrait");
	// The portrait's models, released and idle, are a different build: claiming the voice does not unload them (the budget does that).
	assert.deepEqual(unloads, ["chatterbox", "chatterbox"]);
	await releaseBrowserAi("talking-portrait");
	await releaseBrowserAi("chatterbox");
	_resetManagerForTests();
});

test("a build's lock goes with the last family here on it: an unload, a crash, a failed load, a handover that loaded nothing", async () => {
	_resetManagerForTests();
	const w = world();
	const b = await w.realm("B");
	_setSharedHostForTests(b);
	const build = { family: "translate" as const, variant: "one-build" };
	let failNext = false;
	for (const family of ["translate", "speakers"] as const) {
		registerFamily({
			family,
			singleVariant: true,
			load: async () => {
				if (!failNext) return;
				failNext = false;
				throw new Error("load failed");
			},
			unload: async () => {},
			share: { build: () => build },
		});
	}
	const key = modelKey(build);
	assert.equal(sharedKeyFor("speakers", null), key);
	const take = async (family: "translate" | "speakers") => (await acquire(family, { reason: "a job", sharedLocalOnly: true })).release();
	// Both resident: one going (its client's word, or a crash) leaves the lock with the other.
	await take("translate");
	await take("speakers");
	noteUnloaded("translate");
	assert.equal(b.holds(key), true, "speakers still uses the build");
	assert.equal(await unloadIfIdle("speakers"), true);
	await until(() => !b.holds(key));
	// A failed load beside a resident one keeps the lock; with none resident it goes.
	await take("translate");
	failNext = true;
	await assert.rejects(take("speakers"), /load failed/);
	assert.equal(b.holds(key), true, "translate still uses it");
	assert.equal(await unloadIfIdle("translate"), true);
	await until(() => !b.holds(key));
	failNext = true;
	await assert.rejects(take("speakers"), /load failed/);
	assert.equal(b.holds(key), false, "a failed first load lets it go");
	// A handover held open keeps it past the outgoing family; ending it with nothing in lets it go.
	await take("translate");
	const end = holdSharedClaim("speakers");
	noteUnloaded("translate");
	assert.equal(b.holds(key), true, "held through the handover");
	end();
	await until(() => !b.holds(key));
	// Where this tab holds nothing, a hold claims nothing.
	holdSharedClaim("speakers")();
	assert.equal(b.holds(key), false);
	b.stop();
	_resetManagerForTests();
});


test("a local speech preload loads the model through the bridge, not only reads what is in memory", async () => {
	const { readFileSync } = await import("node:fs");
	const src = readFileSync(new URL("../lib/browser-ai/families/speech.ts", import.meta.url), "utf8");
	const body = /function localPreload[\s\S]*?\n}\n/.exec(src)?.[0] ?? "";
	assert.match(body, /originals\.preload\s*\?\s*await originals\.preload\(kind\)/, "calls the bridge's own preload");
});
