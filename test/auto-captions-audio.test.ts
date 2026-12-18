/**
 * Captions come from any audio track, and from the script when we wrote one.
 *
 * Two defects behind one question. First, the Inspector's AI Auto-Captions was
 * gated on `clipType === "video"`, which hid it from voiceovers, narration and
 * music — the clips most likely to *be* the thing you want captioned — even
 * though transcription only ever decodes an audio stream and does not care
 * which container it came out of.
 *
 * Second, speech the editor synthesized already has exact words, and asking a
 * recognizer to guess them back is how a narration saying "Kokoro Adam" reached
 * the export captioned "Cocurro Adam". `lib/caption/script-align` fixed that at
 * generation time only, and only when Captions had been ticked before pressing
 * Generate; reopen the project and you were back to Whisper's guesses.
 *
 * Fixing both surfaced a third problem: the Inspector section was a *separate*
 * captioning implementation, POSTing to a rate-limited cloud Whisper endpoint,
 * with no way to say where the words came from, while the track headers and the
 * captions lane already shared `services/caption-generation` in-browser. So the
 * section now hosts that same panel, and the script alignment lives inside the
 * shared generator where every surface gets it.
 *
 * What has to hold: the section renders for audio, all three surfaces run one
 * implementation, authored speech takes the aligned path there, a partial
 * re-caption does not, and the timeline no longer detours through the Inspector.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

const INSPECTOR = "packages/actioneditor-editor/editor/InspectorPanel.tsx";
const GENERATOR = "packages/actioneditor-editor/services/caption-generation.ts";
const AUTHORED = "packages/actioneditor-editor/services/authored-script.ts";
const SCRIPT_CAPTIONS = "packages/actioneditor-editor/services/script-captions.ts";
const VOICEOVER = "packages/actioneditor-editor/services/voiceover-jobs.ts";
const LANE = "packages/actioneditor-editor/editor/timeline/CaptionsLane.tsx";
const TRACK_BUTTON =
	"packages/actioneditor-editor/editor/timeline/TrackCaptionButton.tsx";

test("the Auto-Captions section renders for audio clips, not video alone", () => {
	const inspector = read(INSPECTOR);
	assert.match(
		inspector,
		/\{\(clipType === "video" \|\| clipType === "audio"\) && \(\s*<Section title=\{t\("sections\.autoCaptions"\)\}/,
		"audio must reach AI Auto-Captions",
	);

	// Command palette and search keep their own copy of the visibility rule, so
	// a section reachable by scrolling but not by searching is the same bug.
	const entry = read("packages/actioneditor-editor/editor/search-registry.ts")
		.split("\n")
		.find((l) => l.includes('id: "auto-captions"'));
	assert.ok(entry, "auto-captions must be registered for search");
	assert.match(
		entry,
		/visibleFor: \["video", "audio"\]/,
		"search must offer it on audio too",
	);
});

test("every captioning surface runs the one shared generator", () => {
	// The Inspector's own cloud-Whisper path is gone: it was rate limited to 10
	// requests a minute and could only ever read the selected clip.
	const inspector = read(INSPECTOR);
	assert.match(
		inspector,
		/<CaptionGeneratePanel\s+defaultSource=\{\{ kind: "clip", clipId: selectedClip\.id \}\}/,
		"the section must host the shared panel, pointed at the selected clip",
	);
	for (const dead of [
		"transcribeClip",
		"getTranscriptionService",
		"OPENREEL_TTS_URL",
	]) {
		assert.ok(
			!inspector.includes(dead),
			`${dead} must not survive in the Inspector`,
		);
	}

	// The empty captions lane used to have a button of its own that jumped to the
	// Inspector; the panel already creates the track when there isn't one.
	const lane = read(LANE);
	assert.match(lane, /<TrackCaptionButton track=\{track\} variant="lane" \/>/);
	assert.ok(
		!lane.includes("openAutoCaptions"),
		"the lane must not detour through the Inspector",
	);
	assert.match(
		read(TRACK_BUTTON),
		/track\?: Track;/,
		"the button must accept no track, meaning the whole timeline",
	);
});

test("speech we scripted is captioned from the script, not from guesses", () => {
	const generator = read(GENERATOR);
	assert.match(
		generator,
		/authoredScriptForClip\(entry\.clip\.id\)/,
		"the generator must ask whether it wrote these words",
	);
	assert.match(
		generator,
		/alignScriptToTranscript\(script, heard\)/,
		"the transcript must be used as the clock and the script as the text",
	);
	// An empty alignment must not blank out real transcript words.
	assert.match(
		generator,
		/if \(aligned\.length > 0\) heard = aligned;/,
		"a failed alignment must leave the heard words alone",
	);

	// All three kinds of authored speech, or the feature is arbitrary about
	// which of its own outputs it can caption exactly.
	const authored = read(AUTHORED);
	for (const bucket of ["voiceovers", "talkingPortraits", "aiScenes"]) {
		assert.ok(
			authored.includes(bucket),
			`${bucket} scripts must be recognized as authored`,
		);
	}
});

test("re-captioning one cue does not spread the whole script over it", () => {
	// With a `range` the decoded audio is a sub-window of the clip, so a
	// whole-clip script has nothing to align against.
	const generator = read(GENERATOR);
	assert.match(
		generator,
		/if \(!range\) \{\s*const script = authoredScriptForClip/,
		"the aligned path must be skipped for a partial re-caption",
	);
	assert.match(
		read("packages/actioneditor-editor/editor/inspector/CaptionGeneratePanel.tsx"),
		/if \(range \|\| !activeValue\.startsWith\("clip:"\)\) return false;/,
		"the panel's notice must match the condition the generator uses",
	);
});

test("the generator does not drag the editor store into the unit tests", () => {
	// test/caption-source-select.test.ts imports this module for the
	// source-picking helpers, which is why `getStore` is lazy — the recipe
	// reader has to be reached the same way.
	const generator = read(GENERATOR);
	assert.match(
		generator,
		/await import\("\.\/authored-script"\)/,
		"the recipe reader must be imported lazily",
	);
	assert.ok(
		!/^import .*authored-script/m.test(generator),
		"a static import would pull the stores in at module load",
	);
});

test("the generation-time path still degrades rather than failing", () => {
	// A freshly synthesized take whose transcript comes back empty still gets
	// evenly spaced cues: we know the words, so drifting captions beat none.
	const service = read(SCRIPT_CAPTIONS);
	assert.match(service, /if \(timed\.length === 0\) \{/);
	assert.match(service, /const each = opts\.durationSec \/ words\.length;/);
	assert.match(
		read(VOICEOVER),
		/import \{ addScriptCaptions \} from "\.\/script-captions"/,
		"the voiceover job must use the shared service, not its own copy",
	);
	assert.doesNotMatch(
		read(VOICEOVER),
		/alignScriptToTranscript/,
		"the inline copy must be gone from voiceover-jobs",
	);
});
