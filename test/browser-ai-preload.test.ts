/**
 * The LLM warmers (lib/browser-ai/preload.ts) load a model nobody asked for,
 * so every condition that stops them has to hold: a preload is never a
 * download, never on mobile or a weak machine, never under pressure or beside
 * running work; a re-warm only follows a clean navigation that had a model
 * resident, and never one the crash guard blocked.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
	PRELOAD_IDLE_MS,
	type PreloadContext,
	describePreloadStatus,
	getPreloadStatus,
	setPreloadStatus,
	shouldPreload,
	shouldRewarm,
	subscribePreloadStatus,
} from "../lib/browser-ai/preload";
import type { LoadCrumb } from "../lib/browser-ai/crash-guard";

const idle: PreloadContext = {
	policy: "pin",
	preloadPref: "idle",
	isMobile: false,
	visible: true,
	interacted: true,
	idleMs: PRELOAD_IDLE_MS + 1,
	pressure: "ok",
	workBusy: false,
	anyLeaseActive: false,
	llmLoaded: false,
	saveData: false,
	cached: true,
	blocked: false,
	affordable: true,
};

test("an idle, capable desktop with cached weights preloads", () => {
	assert.equal(shouldPreload(idle).ok, true);
	assert.equal(shouldPreload({ ...idle, policy: "balanced" }).ok, true);
});

test("a preload is never a download", () => {
	assert.equal(shouldPreload({ ...idle, cached: false }).reason, "not cached");
	assert.equal(shouldPreload({ ...idle, cached: null }).reason, "cache unknown");
	assert.equal(shouldPreload({ ...idle, saveData: true }).reason, "save-data");
});

test("weak machines, phones and the off switch stop it", () => {
	assert.equal(shouldPreload({ ...idle, policy: "free" }).reason, "free policy");
	assert.equal(shouldPreload({ ...idle, isMobile: true }).reason, "mobile");
	assert.equal(shouldPreload({ ...idle, preloadPref: "off" }).reason, "preload off");
	assert.equal(shouldPreload({ ...idle, blocked: true }).reason, "blocked");
});

test("it waits for a quiet, visible page the user has touched", () => {
	assert.equal(shouldPreload({ ...idle, visible: false }).reason, "hidden");
	assert.equal(shouldPreload({ ...idle, interacted: false }).reason, "no interaction yet");
	assert.equal(shouldPreload({ ...idle, idleMs: PRELOAD_IDLE_MS - 1 }).reason, "input recent");
	assert.equal(shouldPreload({ ...idle, pressure: "elevated" }).reason, "pressure elevated");
	assert.equal(shouldPreload({ ...idle, workBusy: true }).reason, "work running");
	assert.equal(shouldPreload({ ...idle, anyLeaseActive: true }).reason, "lease active");
	assert.equal(shouldPreload({ ...idle, affordable: false }).reason, "would evict");
	assert.equal(shouldPreload({ ...idle, llmLoaded: true }).reason, "already loaded");
});

const resident: LoadCrumb = {
	family: "llm",
	variant: "wllama:qwen3.5-4b",
	bytes: 3e9,
	startedAt: 1,
	phase: "ready",
};

test("a clean navigation brings the resident model back", () => {
	const r = shouldRewarm({
		crashed: false,
		crumbs: [resident],
		policy: "balanced",
		isMobile: false,
		pressure: "ok",
		blocked: () => false,
	});
	assert.equal(r?.variant, "wllama:qwen3.5-4b");
});

test("a crash, a block, a phone, a weak machine or critical pressure does not", () => {
	const base = {
		crashed: false,
		crumbs: [resident],
		policy: "balanced" as const,
		isMobile: false,
		pressure: "ok" as const,
		blocked: () => false,
	};
	assert.equal(shouldRewarm({ ...base, crashed: true }), null);
	assert.equal(shouldRewarm({ ...base, blocked: () => true }), null);
	assert.equal(shouldRewarm({ ...base, isMobile: true }), null);
	assert.equal(shouldRewarm({ ...base, policy: "free" }), null);
	assert.equal(shouldRewarm({ ...base, pressure: "critical" }), null);
	// A model still loading when the page left was never usable; a Whisper
	// crumb is not the LLM's business.
	assert.equal(shouldRewarm({ ...base, crumbs: [{ ...resident, phase: "loading" }] }), null);
	assert.equal(shouldRewarm({ ...base, crumbs: [{ ...resident, family: "whisper" }] }), null);
});

test("the status card can say why nothing is loaded", () => {
	assert.equal(describePreloadStatus(null), "Idle preload: not started");
	assert.equal(
		describePreloadStatus({ state: "waiting", reason: "input recent", at: 0 }),
		`Idle preload: waiting for ${Math.round(PRELOAD_IDLE_MS / 1000)} s without input`,
	);
	assert.match(describePreloadStatus({ state: "waiting", reason: "not cached", at: 0 }), /not downloaded yet/);
	assert.match(describePreloadStatus({ state: "waiting", reason: "pressure elevated", at: 0 }), /elevated/);
	assert.equal(describePreloadStatus({ state: "waiting", reason: "something new", at: 0 }), "Idle preload: something new");
	assert.equal(describePreloadStatus({ state: "loading", reason: "qwen3.5-4b", at: 0 }), "Loading qwen3.5-4b…");
	assert.equal(describePreloadStatus({ state: "warm", reason: "qwen3.5-4b", at: 0 }), "qwen3.5-4b is warm");
	assert.match(describePreloadStatus({ state: "failed", reason: "no room", at: 0 }), /^Preload failed: no room/);
});

test("the preload status is a tiny store the card subscribes to", () => {
	let ticks = 0;
	const stop = subscribePreloadStatus(() => {
		ticks += 1;
	});
	setPreloadStatus({ state: "waiting", reason: "hidden" });
	assert.equal(getPreloadStatus()?.reason, "hidden");
	assert.ok((getPreloadStatus()?.at ?? 0) > 0);
	assert.equal(ticks, 1);
	stop();
	setPreloadStatus(null);
	assert.equal(getPreloadStatus(), null);
	assert.equal(ticks, 1);
});

test("the scheduler reads the eviction list as a list, not a flag", () => {
	// `canAfford` returns `wouldEvict: LedgerEntry[]`; `!a.wouldEvict` was false
	// even for an empty list, so no device ever preloaded.
	const src = readFileSync(join(process.cwd(), "lib/browser-ai/preload.ts"), "utf8");
	assert.match(src, /a\.ok && a\.wouldEvict\.length === 0/);
	assert.doesNotMatch(src, /!a\.wouldEvict\b/);
});
