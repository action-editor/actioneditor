import assert from "node:assert/strict";

// localStorage and window events, as the browser has them.
const store = new Map<string, string>();
const target = new EventTarget();
Object.assign(globalThis, {
	localStorage: {
		getItem: (k: string) => store.get(k) ?? null,
		setItem: (k: string, v: string) => void store.set(k, v),
		removeItem: (k: string) => void store.delete(k),
	},
	window: Object.assign(target, { setTimeout, clearTimeout, setInterval, clearInterval }),
	CustomEvent: class extends Event {},
});

const m = await import("../packages/actioneditor-editor/services/artifact-auto-schedule");

// Off until switched on; a stray interval falls back to the default.
assert.equal(m.loadAutoSchedule("p1").enabled, false);
assert.equal(m.nextAutoRunAt(m.loadAutoSchedule("p1")), null);
assert.equal(m.normalizeEveryHours(5), m.DEFAULT_AUTO_EVERY_HOURS);
assert.equal(m.normalizeEveryHours("12"), 12);

// Switching on stamps the time; the first run is one interval later.
let changes = 0;
const off = m.subscribeAutoSchedule(() => changes++);
const before = Date.now();
const on = m.saveAutoSchedule("p1", { enabled: true, everyHours: 2 });
assert.ok(on.enabledAt && on.enabledAt >= before);
assert.equal(m.nextAutoRunAt(on), (on.enabledAt ?? 0) + 2 * 3_600_000);
assert.equal(changes, 1);

// A run counts from when it started, success or not.
const startedAt = (on.enabledAt ?? 0) + 60_000;
const ran = m.saveAutoSchedule("p1", { lastRunAt: startedAt, lastResult: { kind: "failed", error: "x" } });
assert.equal(m.nextAutoRunAt(ran), startedAt + 2 * 3_600_000);
assert.equal(ran.enabledAt, on.enabledAt, "a later save keeps the switch-on time");

// Switching off and on again starts a fresh interval.
m.saveAutoSchedule("p1", { enabled: false });
assert.equal(m.nextAutoRunAt(m.loadAutoSchedule("p1")), null);
// An old last run does not make it due at once.
store.set("ae_artifact_auto_schedule", JSON.stringify({ p1: { ...m.loadAutoSchedule("p1"), lastRunAt: 1_000 } }));
const again = m.saveAutoSchedule("p1", { enabled: true });
assert.ok((m.nextAutoRunAt(again) ?? 0) > Date.now() + 3_600_000);

// Each pipeline has its own schedule.
assert.equal(m.loadAutoSchedule("p2").enabled, false);
off();

// The ideas runner registers per pipeline and leaves cleanly.
const unreg = m.registerAutoIdeasRunner("p1", async () => ({ groupIds: [], ideas: 0 }));
unreg();

console.log("artifact-auto-schedule ok");
