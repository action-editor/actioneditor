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


// Clip groups name their video and moment: the next run is told which moments are taken.
{
	const { ideaTemplateGroupId } = await import("../lib/bulk-generate/idea-template-groups");
	const prefixFor = (fileId: string) => ideaTemplateGroupId(fileId, 0, 0).slice(0, -4);
	const a = ideaTemplateGroupId("vidA", 10, 40);
	const b = ideaTemplateGroupId("vidB", 5.5, 20);
	const joined = `${ideaTemplateGroupId("vidA", 100, 130)}_jabc`;
	const used = m.clipRangesFromGroupIds([a, b, joined, "group_1", "slice_x"], ["vidA", "vidB"], prefixFor);
	assert.deepEqual(used, {
		vidA: [
			{ start_sec: 10, end_sec: 40 },
			{ start_sec: 100, end_sec: 130 },
		],
		vidB: [{ start_sec: 5.5, end_sec: 20 }],
	});
	// The same moment a little shifted is not new; a different one, or one on another video, is.
	const shifted = ideaTemplateGroupId("vidA", 12, 41);
	const other = ideaTemplateGroupId("vidA", 50, 80);
	const elsewhere = ideaTemplateGroupId("vidB", 30, 60);
	const brushing = ideaTemplateGroupId("vidA", 35, 70);
	assert.deepEqual(
		m.newClipGroupIds([shifted, other, elsewhere, brushing, "group_2"], used, ["vidA", "vidB"], prefixFor),
		[other, elsewhere, brushing],
	);
}

// A clip group's template binds CLIP_SRC at the size it is for.
{
	const edit = m.clipWrapEdit("9:16") as { timeline: { tracks: Array<{ clips: Array<{ asset: { src: string } }> }> }; output: { size: { width: number; height: number } } };
	assert.equal(edit.timeline.tracks[0].clips[0].asset.src, "{{ CLIP_SRC }}");
	assert.deepEqual(edit.output.size, { width: 1080, height: 1920 });
	const { readClipTiming } = await import("../lib/clip/timing");
	assert.equal(readClipTiming(edit.timeline.tracks[0].clips[0] as never)?.length, "source", "the clip is as long as its moment");
}

console.log("artifact-auto-schedule ok");
