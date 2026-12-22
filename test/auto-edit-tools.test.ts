/**
 * The automatic editing passes, and the two things that were wrong with them.
 *
 * Silence cutting searched every track for the clip to split and ripple-delete, so
 * tightening a narration take could cut whichever video clip happened to span the
 * same seconds — it only looked right because most test projects have one track.
 *
 * Beat markers had fields on `Timeline` that nothing ever wrote, so an analysis
 * that takes tens of seconds was thrown away on reload and the beat ruler came back
 * empty.
 *
 * Both passes reach browser-only code (AudioContext, the project store), so these
 * are wiring assertions over the source rather than behavioural tests. What they
 * pin is the part that was wrong and would silently regress: which tracks the
 * cutter is allowed to touch, and whether markers reach the project.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { editorTools } from "../lib/mcp/tools/editor";
import { readSource } from "./helpers/read-source";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

// ── the silence cutter stays on one track ───────────────────────────────────

{
	const bridge = read("packages/actioneditor-editor/bridges/silence-cut-bridge.ts");

	// Both lookups must be given a track to search. Without the parameter they
	// iterate `project.timeline.tracks` and can return a clip on any of them.
	for (const fn of ["findClipContainingTime", "findClipInTimeRange"]) {
		const decl = new RegExp(`private ${fn}\\([^)]*trackId: string`, "s");
		assert.ok(
			decl.test(bridge),
			`${fn} must take a trackId — searching all tracks let a silence cut delete clips on other tracks`,
		);
	}

	assert.ok(
		bridge.includes("findTrackIdForClip("),
		"cutSilence must resolve the clip's own track before cutting",
	);
	// Every call site passes the track through.
	const calls = bridge.match(/this\.findClip\w+\([^)]*\)/gs) ?? [];
	assert.ok(calls.length >= 3, "expected the three lookups inside the cut loop");
	for (const call of calls) {
		assert.ok(
			call.includes("trackId"),
			`lookup is unscoped and can reach another track: ${call.replace(/\s+/g, " ")}`,
		);
	}
}

// ── beat markers reach the project ─────────────────────────────────────────

{
	const bridge = read("packages/actioneditor-editor/bridges/beat-sync-bridge.ts");
	assert.ok(
		bridge.includes("syncToProject()"),
		"markers must be written into the project, or a reload loses the analysis",
	);
	assert.ok(
		/beatMarkers: this\.state\.beatMarkers/.test(bridge),
		"the write must land on timeline.beatMarkers, the field the ruler reads",
	);
	assert.ok(
		bridge.includes("hydrateFromProject("),
		"and there must be a load side, or saved markers are never adopted",
	);
	// The guard matters: hydrating fires the same updateState the save side hooks.
	assert.ok(
		/if \(this\.hydrating\) return;/.test(bridge),
		"syncToProject must not write back what it just loaded",
	);
}

{
	const hydrate = read("packages/actioneditor-editor/stores/engine-project-state.ts");
	assert.ok(
		hydrate.includes("hydrateFromProject(project.timeline)"),
		"opening a project must adopt its markers, unconditionally — skipping the empty case leaks the previous project's beat ruler",
	);
}

// ── the tool is declared and reachable ─────────────────────────────────────

{
	const tool = editorTools.find((t) => t.name === "editor_auto_edit");
	assert.ok(tool, "editor_auto_edit must be declared");

	// Decoding audio takes long enough to trip the relay's idle watchdog.
	assert.equal(
		tool.longRunning,
		true,
		"editor_auto_edit decodes audio and must be longRunning",
	);

	const ops = (
		tool.inputSchema.properties as { op?: { enum?: string[] } }
	).op?.enum;
	assert.deepEqual(
		ops,
		["analyzeSilence", "cutSilence", "analyzeBeats", "splitOnBeats", "syncToBeats"],
		"the op list must match what the handler implements",
	);

	// The destructive ops renumber the timeline, and an agent holding clip ids from
	// an earlier editor_state will address clips that no longer exist.
	assert.ok(
		/no longer exist/.test(tool.description),
		"the description must warn that cutSilence and splitOnBeats invalidate clip ids",
	);
}

{
	const speed = editorTools.find((t) => t.name === "editor_set_speed");
	assert.ok(speed, "editor_set_speed must be declared");
	const props = speed.inputSchema.properties as Record<string, unknown>;
	for (const field of [
		"speed",
		"reversed",
		"keyframes",
		"freezeFrames",
		"pitchCorrection",
		"affectLinkedAudio",
	]) {
		assert.ok(props[field], `editor_set_speed is missing ${field}`);
	}
	// Retiming resizes the clip, which an agent laying out a timeline has to know.
	assert.ok(
		/resizes the clip/.test(speed.description),
		"the description must say that changing speed changes the clip's length",
	);
}

{
	const ops = readSource("packages/actioneditor-editor/services/mcp-editor-ops.ts");
	assert.ok(ops.includes("editorAutoEdit"), "the handler must exist");
	// Each destructive pass makes many edits; without a group, every cut is its own
	// undo step and Ctrl+Z unpicks a montage one split at a time. syncToBeats groups
	// in the handler; splitOnBeats groups inside the bridge it shares with the panel.
	assert.ok(
		ops.includes("history.beginGroup("),
		"syncToBeats must be one undo group",
	);
	assert.ok(
		ops.includes("beats.splitTrackOnBeats("),
		"splitOnBeats must go through the bridge, so the tool and the panel make the same cut",
	);
	const beatBridge = read("packages/actioneditor-editor/bridges/beat-sync-bridge.ts");
	assert.ok(
		beatBridge.includes("history.beginGroup("),
		"the shared split must be one undo group",
	);
	// splitClip takes a time on the timeline: clip/split subtracts the clip's start
	// itself and the validator refuses a time outside the clip's timeline span
	// (test/auto-edit-cuts.test.ts runs both passes against the real store on a
	// clip at 10 s). This assertion used to pin the opposite,
	// a clip-relative offset, which cut at the wrong second, or not at all, on
	// every clip that does not start at 0 s.
	assert.ok(
		/splitClip\(clip\.id, cutAt\)/.test(beatBridge),
		"the beat split passes the cut's timeline time",
	);
	const silenceBridge = read(
		"packages/actioneditor-editor/bridges/silence-cut-bridge.ts",
	);
	assert.ok(
		/splitClip\(\s*currentClip\.id,\s*absoluteEnd,?\s*\)/.test(silenceBridge) &&
			/splitClip\(\s*clipAfterFirstSplit\.id,\s*absoluteStart,?\s*\)/.test(
				silenceBridge,
			),
		"the silence cutter passes timeline times to both of its splits",
	);
	const panel = read("packages/actioneditor-editor/editor/inspector/BeatSyncSection.tsx");
	assert.ok(
		panel.includes("splitTrackOnBeats("),
		"the panel must use the shared split rather than its own loop",
	);
	assert.ok(
		ops.includes("s().setClipSpeed(clipId, {"),
		"editor_set_speed must retime through the store action, not the engine directly",
	);
}

{
	const relay = read("packages/actioneditor-editor/services/mcp-relay-handlers.ts");
	assert.ok(
		/editor_auto_edit: editorAutoEdit/.test(relay),
		"editor_auto_edit must be registered",
	);
	assert.ok(
		/editor_set_speed: editorSetSpeed/.test(relay),
		"editor_set_speed must be registered",
	);
	// Progress has to be forwarded for the long ones, or the relay's watchdog kills
	// the job mid-decode.
	assert.ok(
		/const editorAutoEdit: McpRelayHandler = async \(args, onProgress\)/.test(relay),
		"editor_auto_edit must forward onProgress",
	);
}

console.log("auto-edit-tools: ok");
