/**
 * Budget and eviction (lib/browser-ai/budget.ts).
 *
 * The two failure modes that matter: budgeting too small, so a 32 GB desktop
 * is treated like an 8 GB laptop and every model reloads; and evicting the
 * wrong thing, so the model a user is waiting on disappears to make room for
 * idle work. Each case here pins one of those down.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
	ACTIVE_HEADROOM,
	RAM_BUDGET_AT_CAP,
	RAM_BUDGET_UNKNOWN,
	deriveBudget,
	devicePolicyFor,
	idleTtlMs,
	planEviction,
	planPressureEviction,
	residentTotals,
} from "../lib/browser-ai/budget";
import { combineRamEstimate } from "../lib/browser-ai/ram-estimate";
import { GB, type LedgerEntry, MB } from "../lib/browser-ai/types";

function entry(
	partial: Partial<LedgerEntry> & { family: LedgerEntry["family"] },
): LedgerEntry {
	return {
		variant: null,
		state: "ready",
		ramBytes: 0,
		vramBytes: 0,
		measured: false,
		lastUsed: 0,
		pinned: false,
		leases: 0,
		priority: "idle",
		error: null,
		loadStartedAt: null,
		...partial,
	};
}

const appleUnified = (gb: number) =>
	deriveBudget({
		ram: combineRamEstimate({
			deviceMemoryGb: 8,
			renderer: `Apple M${gb >= 36 ? "3 Max" : "2"}`,
			heapLimitBytes: 4 * GB,
		}),
		isMobile: false,
		tier: "high",
		gpu: { class: "unified", maxBufferSize: 4 * GB, knownVramBytes: null },
	});

test("an Apple M3 Max reporting deviceMemory 8 is budgeted from the GPU table, not the cap", () => {
	const b = appleUnified(36);
	assert.ok(
		b.ramBytes > RAM_BUDGET_AT_CAP,
		`budget ${b.ramBytes / GB} GB should exceed the 8-GB-cap budget`,
	);
	assert.equal(b.sharedPool, true, "unified memory shares one pool");
	assert.equal(b.vramBytes, b.ramBytes);
	assert.equal(b.policy, "pin");
});

test("deviceMemory 8 with nothing else known gets the at-cap budget", () => {
	const b = deriveBudget({
		ram: combineRamEstimate({ deviceMemoryGb: 8 }),
		isMobile: false,
		tier: "mid",
		gpu: null,
	});
	assert.equal(b.ramBytes, RAM_BUDGET_AT_CAP);
	assert.equal(b.vramBytes, 0);
	assert.equal(b.vramSource, "none");
});

test("a discrete card with a 4 GB maxBufferSize gets a VRAM budget from its limits", () => {
	const b = deriveBudget({
		ram: combineRamEstimate({ deviceMemoryGb: 8, heapLimitBytes: 4 * GB }),
		isMobile: false,
		tier: "high",
		gpu: { class: "discrete", maxBufferSize: 4 * GB, knownVramBytes: null },
	});
	assert.equal(b.sharedPool, false);
	assert.equal(b.vramBytes, 6 * GB, "min(maxBufferSize × 2, 6 GB)");
	assert.equal(b.vramSource, "limits");
});

test("a card the table knows (RTX 4090) is budgeted from its VRAM", () => {
	const b = deriveBudget({
		ram: combineRamEstimate({
			deviceMemoryGb: 8,
			renderer: "NVIDIA GeForce RTX 4090",
		}),
		isMobile: false,
		tier: "high",
		gpu: { class: "discrete", maxBufferSize: 2 * GB, knownVramBytes: 24 * GB },
	});
	assert.equal(b.vramSource, "table");
	assert.ok(b.vramBytes >= 16 * GB);
});

test("Safari (no deviceMemory, no heap) gets the unknown budget", () => {
	const b = deriveBudget({
		ram: combineRamEstimate({}),
		isMobile: false,
		tier: "mid",
		gpu: null,
	});
	assert.equal(b.ramBytes, RAM_BUDGET_UNKNOWN);
	assert.equal(b.ramSource, "estimate");
});

test("a phone gets a 1 GB budget and the free policy whatever its tier", () => {
	const b = deriveBudget({
		ram: combineRamEstimate({ deviceMemoryGb: 8 }),
		isMobile: true,
		tier: "high",
		gpu: { class: "unified", maxBufferSize: 1 * GB, knownVramBytes: null },
	});
	assert.equal(b.ramBytes, 1 * GB);
	assert.equal(b.policy, "free");
});

test("a 4 GB laptop keeps its real figure: deviceMemory below the cap is not raised by floors", () => {
	const ram = combineRamEstimate({
		deviceMemoryGb: 4,
		heapLimitBytes: 4 * GB,
		renderer: "Apple M3 Max",
	});
	assert.equal(ram.bytes, 4 * GB);
	const b = deriveBudget({ ram, isMobile: false, tier: "mid", gpu: null });
	assert.equal(b.ramBytes, 2 * GB, "clamped to the 2 GB minimum");
});

test("overrides and learned values", () => {
	const ram = combineRamEstimate({ deviceMemoryGb: 8, heapLimitBytes: 4 * GB });
	const o = deriveBudget({
		ram,
		isMobile: false,
		tier: "high",
		gpu: null,
		ramBudgetOverride: 10 * GB,
	});
	assert.equal(o.ramBytes, 10 * GB);
	assert.equal(o.ramSource, "override");
	const l = deriveBudget({
		ram,
		isMobile: false,
		tier: "high",
		gpu: null,
		learnedRamBytes: 100 * GB,
	});
	assert.equal(l.ramSource, "learned");
	assert.ok(
		l.ramBytes <= 16 * GB * 0.45 * 1.5 + 1,
		"learned growth stays inside the band",
	);
	const p = deriveBudget({
		ram,
		isMobile: false,
		tier: "high",
		gpu: null,
		policyOverride: "free",
	});
	assert.equal(p.policy, "free");
});

test("device policy by tier and budget", () => {
	assert.equal(
		devicePolicyFor({ isMobile: false, tier: "high", ramBudgetBytes: 7 * GB }),
		"pin",
	);
	assert.equal(
		devicePolicyFor({ isMobile: false, tier: "high", ramBudgetBytes: 5 * GB }),
		"balanced",
	);
	assert.equal(
		devicePolicyFor({ isMobile: false, tier: "mid", ramBudgetBytes: 6 * GB }),
		"balanced",
	);
	assert.equal(
		devicePolicyFor({ isMobile: false, tier: "low", ramBudgetBytes: 6 * GB }),
		"free",
	);
	assert.equal(
		devicePolicyFor({ isMobile: false, tier: "mid", ramBudgetBytes: 2 * GB }),
		"free",
	);
	assert.equal(
		devicePolicyFor({ isMobile: true, tier: "high", ramBudgetBytes: 8 * GB }),
		"free",
	);
	assert.equal(
		devicePolicyFor({
			isMobile: false,
			tier: "low",
			ramBudgetBytes: 1 * GB,
			override: "pin",
		}),
		"pin",
	);
});

test("idle TTL per policy", () => {
	assert.equal(idleTtlMs("pin", 3 * GB), null);
	assert.equal(idleTtlMs("balanced", 3 * GB), 10 * 60_000);
	assert.equal(idleTtlMs("balanced", 100 * MB), null);
	assert.equal(idleTtlMs("free", 300 * MB), 2 * 60_000);
	assert.equal(idleTtlMs("free", 100 * MB), null);
});

const budget6 = {
	ramBytes: 6 * GB,
	vramBytes: 6 * GB,
	sharedPool: true,
	policy: "balanced" as const,
	ramSource: "estimate" as const,
	vramSource: "class" as const,
};

test("eviction picks idle before background before interactive, oldest first", () => {
	const entries = [
		entry({
			family: "kokoro",
			ramBytes: 400 * MB,
			priority: "interactive",
			lastUsed: 100,
		}),
		entry({
			family: "whisper",
			ramBytes: 700 * MB,
			priority: "background",
			lastUsed: 50,
		}),
		entry({
			family: "clip",
			ramBytes: 350 * MB,
			priority: "idle",
			lastUsed: 300,
		}),
		entry({
			family: "tesseract",
			ramBytes: 90 * MB,
			priority: "idle",
			lastUsed: 10,
		}),
		entry({
			family: "llm",
			variant: "qwen3.5-4b",
			ramBytes: 3 * GB,
			priority: "interactive",
			lastUsed: 200,
			leases: 1,
		}),
	];
	// Resident: 400+700+350+90 MB + 3 GB ≈ 4.5 GB. Need 2.3 GB portrait on a 6 GB
	// budget with 15% headroom (5.1 GB): short ≈ 1.7 GB.
	const plan = planEviction({
		entries,
		family: "talking-portrait",
		variant: null,
		needRamBytes: 0,
		needVramBytes: 2.3 * GB,
		priority: "interactive",
		budget: budget6,
		otherRealmsRamBytes: 0,
		otherRealmsVramBytes: 0,
		pressure: "ok",
	});
	assert.equal(plan.ok, true);
	assert.deepEqual(
		plan.evict.map((e) => e.family),
		["tesseract", "clip", "whisper", "kokoro"],
		"idle (oldest first), then background, then interactive",
	);
	assert.ok(
		!plan.evict.some((e) => e.family === "llm"),
		"a leased entry is never evicted",
	);
});

test("a leased or pinned holder blocks background work and is reported", () => {
	const entries = [
		entry({
			family: "llm",
			variant: "qwen3.5-4b",
			ramBytes: 3.5 * GB,
			priority: "interactive",
			leases: 1,
		}),
		entry({
			family: "chatterbox",
			ramBytes: 1.9 * GB,
			priority: "interactive",
			pinned: true,
		}),
	];
	const plan = planEviction({
		entries,
		family: "whisper",
		variant: "small",
		needRamBytes: 1.5 * GB,
		needVramBytes: 0,
		priority: "background",
		budget: budget6,
		otherRealmsRamBytes: 0,
		otherRealmsVramBytes: 0,
		pressure: "ok",
	});
	assert.equal(plan.ok, false, "background work waits");
	assert.deepEqual(plan.blockedBy.map((e) => e.family).sort(), [
		"chatterbox",
		"llm",
	]);
	assert.ok(plan.shortRamBytes > 0);
});

test("interactive work runs over budget when nothing can be freed, unless pressure is critical", () => {
	const entries = [
		entry({
			family: "llm",
			variant: "qwen3.5-4b",
			ramBytes: 5 * GB,
			priority: "interactive",
			leases: 1,
		}),
	];
	const base = {
		entries,
		family: "chatterbox" as const,
		variant: null,
		needRamBytes: 1.9 * GB,
		needVramBytes: 0,
		priority: "interactive" as const,
		budget: budget6,
		otherRealmsRamBytes: 0,
		otherRealmsVramBytes: 0,
	};
	const ok = planEviction({ ...base, pressure: "ok" });
	assert.equal(ok.ok, true);
	assert.equal(ok.overBudget, true);
	const critical = planEviction({ ...base, pressure: "critical" });
	assert.equal(critical.ok, false);
});

test("other realms' bytes count against the budget", () => {
	const plan = planEviction({
		entries: [],
		family: "llm",
		variant: "qwen3.5-4b",
		needRamBytes: 3 * GB,
		needVramBytes: 0,
		priority: "idle",
		budget: budget6,
		otherRealmsRamBytes: 4 * GB,
		otherRealmsVramBytes: 0,
		pressure: "ok",
	});
	assert.equal(plan.ok, false);
	assert.equal(plan.evict.length, 0, "nothing local to evict");
	assert.equal(plan.blockedBy.length, 0, "the holder is another realm");
});

test("a request that already fits evicts nothing, and idle requests get no headroom reservation", () => {
	const entries = [
		entry({
			family: "kokoro",
			ramBytes: 350 * MB,
			priority: "idle",
			lastUsed: 1,
		}),
	];
	const plan = planEviction({
		entries,
		family: "whisper",
		variant: "base",
		needRamBytes: 320 * MB,
		needVramBytes: 0,
		priority: "idle",
		budget: budget6,
		otherRealmsRamBytes: 0,
		otherRealmsVramBytes: 0,
		pressure: "ok",
	});
	assert.equal(plan.ok, true);
	assert.equal(plan.evict.length, 0);
	assert.ok(ACTIVE_HEADROOM > 0 && ACTIVE_HEADROOM < 0.5);
});

test("discrete VRAM is a separate pool: RAM-only entries do not free VRAM", () => {
	const discrete = { ...budget6, sharedPool: false, vramBytes: 4 * GB };
	const entries = [
		entry({
			family: "whisper",
			ramBytes: 700 * MB,
			priority: "idle",
			lastUsed: 1,
		}),
		entry({
			family: "vlm",
			ramBytes: 500 * MB,
			vramBytes: 1.2 * GB,
			priority: "idle",
			lastUsed: 2,
		}),
	];
	const plan = planEviction({
		entries,
		family: "talking-portrait",
		variant: null,
		needRamBytes: 600 * MB,
		needVramBytes: 3.5 * GB,
		priority: "interactive",
		budget: discrete,
		otherRealmsRamBytes: 0,
		otherRealmsVramBytes: 0,
		pressure: "ok",
	});
	assert.deepEqual(
		plan.evict.map((e) => e.family),
		["vlm"],
		"only the entry holding VRAM is useful",
	);
});

test("pressure eviction frees largest first until the target", () => {
	const entries = [
		entry({ family: "kokoro", ramBytes: 350 * MB }),
		entry({ family: "llm", variant: "qwen3.5-4b", ramBytes: 3 * GB }),
		entry({ family: "whisper", ramBytes: 700 * MB, leases: 1 }),
	];
	const victims = planPressureEviction(entries, 1 * GB);
	assert.deepEqual(
		victims.map((e) => e.family),
		["llm"],
	);
	assert.equal(residentTotals(entries).ramBytes, 350 * MB + 3 * GB + 700 * MB);
});
