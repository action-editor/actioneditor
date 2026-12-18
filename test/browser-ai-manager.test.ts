/**
 * The model manager (lib/browser-ai/model-manager.ts) with fake families:
 * leases keep a family resident, the budget evicts idle work for new work in
 * enforce mode, observe mode only records, a leased variant refuses to be
 * swapped by an equal-priority caller, and tracking-mode families count.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Budget } from "../lib/browser-ai/budget";
import {
	FamilyBusyError,
	_resetManagerForTests,
	_setBudgetForTests,
	acquire,
	canAfford,
	getEntry,
	getSnapshot,
	noteLoaded,
	noteUnloaded,
	registerFamily,
	setEnforceMode,
	subscribeNotices,
	unload,
} from "../lib/browser-ai/model-manager";
import {
	BudgetExceededError,
	GB,
	MB,
	type ModelFamily,
} from "../lib/browser-ai/types";

const budget: Budget = {
	ramBytes: 4 * GB,
	vramBytes: 4 * GB,
	sharedPool: true,
	policy: "balanced",
	ramSource: "estimate",
	vramSource: "class",
};

function fakeFamily(family: ModelFamily, bytes: number, log: string[]) {
	let loaded: string | null = null;
	registerFamily({
		family,
		singleVariant: true,
		estimate: () => ({ ramBytes: bytes, vramBytes: 0 }),
		load: async (variant) => {
			log.push(`load ${family} ${variant ?? ""}`.trim());
			loaded = variant ?? "default";
		},
		unload: async () => {
			log.push(`unload ${family}`);
			loaded = null;
		},
		isLoaded: () => loaded !== null,
	});
}

function fresh(mode: "observe" | "soft" | "enforce") {
	_resetManagerForTests();
	_setBudgetForTests(budget);
	setEnforceMode(mode);
	const log: string[] = [];
	return log;
}

test("acquire loads once, a second acquire for the same variant is a no-op, release keeps it resident", async () => {
	const log = fresh("enforce");
	fakeFamily("llm", 2 * GB, log);
	const a = await acquire("llm", { variant: "qwen3.5-4b", reason: "test" });
	const b = await acquire("llm", { variant: "qwen3.5-4b", reason: "test" });
	assert.deepEqual(log, ["load llm qwen3.5-4b"]);
	assert.equal(getEntry("llm")?.leases, 2);
	a.release();
	b.release();
	assert.equal(getEntry("llm")?.leases, 0);
	assert.equal(getEntry("llm")?.state, "ready", "released, still resident");
	assert.equal(a.released, true);
});

test("enforce: idle families are evicted for new work and the evictor is named", async () => {
	const log = fresh("enforce");
	fakeFamily("kokoro", 1.5 * GB, log);
	fakeFamily("whisper", 1.5 * GB, log);
	fakeFamily("llm", 2 * GB, log);
	const notices: string[] = [];
	subscribeNotices((n) =>
		notices.push(`${n.kind}:${n.family ?? ""}:${n.by?.family ?? ""}`),
	);
	(await acquire("kokoro", { reason: "tts", priority: "idle" })).release();
	(
		await acquire("whisper", { reason: "stt", priority: "background" })
	).release();
	// 3 GB resident on a 4 GB budget; the LLM needs 2 GB → both must go, idle first.
	const lease = await acquire("llm", {
		variant: "qwen3.5-4b",
		reason: "director",
	});
	assert.deepEqual(log, [
		"load kokoro",
		"load whisper",
		"unload kokoro",
		"unload whisper",
		"load llm qwen3.5-4b",
	]);
	assert.ok(notices.includes("evicted:kokoro:llm"));
	assert.equal(getSnapshot().resident.ramBytes, 2 * GB);
	lease.release();
});

test("enforce: a leased family is never evicted; background work gets BudgetExceededError naming it", async () => {
	const log = fresh("enforce");
	fakeFamily("llm", 3 * GB, log);
	fakeFamily("whisper", 1.5 * GB, log);
	const held = await acquire("llm", {
		variant: "qwen3.5-4b",
		reason: "director",
	});
	await assert.rejects(
		acquire("whisper", {
			reason: "idle transcription",
			priority: "background",
		}),
		(err: unknown) =>
			err instanceof BudgetExceededError &&
			err.blockedBy.some((b) => b.family === "llm"),
	);
	assert.equal(getEntry("llm")?.state, "ready");
	held.release();
});

test("enforce: interactive work proceeds over budget with a notice when nothing can be freed", async () => {
	const log = fresh("enforce");
	fakeFamily("llm", 3 * GB, log);
	fakeFamily("chatterbox", 1.5 * GB, log);
	const notices: string[] = [];
	subscribeNotices((n) => notices.push(n.kind));
	const held = await acquire("llm", {
		variant: "qwen3.5-4b",
		reason: "director",
	});
	const voice = await acquire("chatterbox", {
		reason: "spoken reply",
		priority: "interactive",
	});
	assert.ok(notices.includes("over-budget"));
	assert.equal(getEntry("chatterbox")?.state, "ready");
	voice.release();
	held.release();
});

test("observe: nothing is evicted and nothing is refused", async () => {
	const log = fresh("observe");
	fakeFamily("kokoro", 1.5 * GB, log);
	fakeFamily("whisper", 1.5 * GB, log);
	fakeFamily("llm", 2 * GB, log);
	(await acquire("kokoro", { reason: "tts", priority: "idle" })).release();
	(await acquire("whisper", { reason: "stt", priority: "idle" })).release();
	(
		await acquire("llm", {
			variant: "qwen3.5-4b",
			reason: "director",
			priority: "background",
		})
	).release();
	assert.ok(!log.some((l) => l.startsWith("unload")), log.join(", "));
	assert.equal(canAfford("chatterbox").ok, true);
});

test("soft: only idle-priority entries are evicted", async () => {
	const log = fresh("soft");
	fakeFamily("kokoro", 1.5 * GB, log);
	fakeFamily("whisper", 1.5 * GB, log);
	fakeFamily("llm", 2 * GB, log);
	(await acquire("kokoro", { reason: "tts", priority: "idle" })).release();
	(
		await acquire("whisper", { reason: "stt", priority: "background" })
	).release();
	(
		await acquire("llm", { variant: "qwen3.5-4b", reason: "director" })
	).release();
	assert.ok(log.includes("unload kokoro"));
	assert.ok(
		!log.includes("unload whisper"),
		"background work survives soft mode",
	);
});

test("a different variant: equal-priority holder wins with FamilyBusyError; a free entry is swapped", async () => {
	const log = fresh("enforce");
	fakeFamily("llm", 1 * GB, log);
	const held = await acquire("llm", {
		variant: "gemma3-270m-it",
		reason: "clips",
		priority: "interactive",
	});
	await assert.rejects(
		acquire("llm", {
			variant: "qwen3.5-4b",
			reason: "director",
			priority: "interactive",
		}),
		FamilyBusyError,
	);
	held.release();
	const swapped = await acquire("llm", {
		variant: "qwen3.5-4b",
		reason: "director",
	});
	assert.deepEqual(log, [
		"load llm gemma3-270m-it",
		"unload llm",
		"load llm qwen3.5-4b",
	]);
	assert.equal(getEntry("llm")?.variant, "qwen3.5-4b");
	swapped.release();
});

test("an idle holder yields to an interactive request for another variant", async () => {
	const log = fresh("enforce");
	fakeFamily("llm", 1 * GB, log);
	let idleLease: Awaited<ReturnType<typeof acquire>> | null = null;
	idleLease = await acquire("llm", {
		variant: "gemma3-270m-it",
		reason: "idle clips",
		priority: "idle",
		onYield: () => idleLease?.release(),
	});
	const director = await acquire("llm", {
		variant: "qwen3.5-4b",
		reason: "director",
		priority: "interactive",
	});
	assert.equal(getEntry("llm")?.variant, "qwen3.5-4b");
	assert.equal(idleLease.released, true);
	director.release();
});

test("tracking-mode families (no load) are counted from noteLoaded until noteUnloaded", async () => {
	fresh("enforce");
	registerFamily({ family: "talking-portrait", singleVariant: true });
	const lease = await acquire("talking-portrait", { reason: "gpu-arbitration" });
	noteLoaded("talking-portrait", null, { ramBytes: 600 * MB, vramBytes: 2.3 * GB });
	assert.equal(getSnapshot().resident.vramBytes, 2.3 * GB);
	assert.equal(getEntry("talking-portrait")?.measured, true);
	lease.release();
	noteUnloaded("talking-portrait");
	assert.equal(getEntry("talking-portrait")?.state, "unloaded");
	assert.equal(getSnapshot().resident.vramBytes, 0);
});

test("unload refuses a leased family unless forced", async () => {
	const log = fresh("enforce");
	fakeFamily("kokoro", 300 * MB, log);
	const lease = await acquire("kokoro", { reason: "tts" });
	await assert.rejects(unload("kokoro"), FamilyBusyError);
	await unload("kokoro", { force: true });
	assert.equal(getEntry("kokoro")?.state, "unloaded");
	lease.release();
});

test("a failed load leaves the entry in error with no bytes counted", async () => {
	fresh("enforce");
	registerFamily({
		family: "whisper",
		singleVariant: true,
		estimate: () => ({ ramBytes: 700 * MB, vramBytes: 0 }),
		load: async () => {
			throw new Error("Failed to fetch model");
		},
	});
	await assert.rejects(
		acquire("whisper", { reason: "stt" }),
		/Failed to fetch/,
	);
	assert.equal(getEntry("whisper")?.state, "error");
	assert.equal(getSnapshot().resident.ramBytes, 0);
});
