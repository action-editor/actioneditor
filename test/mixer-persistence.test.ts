/**
 * Track fader/pan and clip pan live on the project, so a mixer move survives a
 * reload and reaches the export.
 *
 * Before this, track volume/pan were held in AudioMixer's local React state:
 * closing the panel discarded them, and the offline export honoured only
 * mute/solo, so a mix that sounded right in preview rendered flat.
 */
import assert from "node:assert/strict";

import {
	readClipPan,
	readTrackPan,
	readTrackVolume,
} from "../packages/actioneditor-core/src/audio/clip-audio-params";
import type { Clip, Track } from "../packages/actioneditor-core/src/types/timeline";

function clip(effects: Array<{ type: string; params: Record<string, unknown> }>) {
	return { effects } as unknown as Pick<Clip, "effects">;
}

function track(fields: { volume?: number; pan?: number }) {
	return fields as Pick<Track, "volume" | "pan">;
}

// ── Clip pan reads the pan effect ────────────────────────────────────────────

assert.equal(
	readClipPan(clip([{ type: "pan", params: { value: -0.5 } }])),
	-0.5,
	"pan comes from the clip's pan effect",
);

assert.equal(readClipPan(clip([])), 0, "no pan effect means centre");

assert.equal(
	readClipPan(clip([{ type: "reverb", params: { value: 0.9 } }])),
	0,
	"an unrelated effect is not mistaken for pan",
);

assert.equal(
	readClipPan(clip([{ type: "pan", params: {} }])),
	0,
	"a pan effect with no value is centre, not NaN",
);

assert.equal(
	readClipPan(clip([{ type: "pan", params: { value: "hard left" } }])),
	0,
	"a non-numeric value is ignored rather than poisoning the panner",
);

assert.equal(
	readClipPan(clip([{ type: "pan", params: { value: -4 } }])),
	-1,
	"pan is clamped to the StereoPanner range",
);

assert.equal(
	readClipPan(clip([{ type: "pan", params: { value: 7 } }])),
	1,
	"pan is clamped at the right edge too",
);

assert.equal(
	readClipPan({ effects: undefined } as unknown as Pick<Clip, "effects">),
	0,
	"a clip with no effects array is centre",
);

// ── Track fader defaults to unity, not silence ───────────────────────────────

assert.equal(readTrackVolume(track({})), 1, "a track with no fader set is at unity");
assert.equal(readTrackVolume(track({ volume: 0 })), 0, "an explicit 0 is silence");
assert.equal(readTrackVolume(track({ volume: 2.5 })), 2.5, "boost is preserved");
assert.equal(readTrackVolume(track({ volume: 99 })), 4, "fader is capped at +12 dB");
assert.equal(readTrackVolume(track({ volume: -3 })), 0, "negative gain is clamped off");
assert.equal(
	readTrackVolume(track({ volume: Number.NaN })),
	1,
	"NaN falls back to unity instead of muting the track",
);

assert.equal(readTrackPan(track({})), 0, "a track with no pan is centred");
assert.equal(readTrackPan(track({ pan: 0.75 })), 0.75, "pan is preserved");
assert.equal(readTrackPan(track({ pan: -9 })), -1, "track pan is clamped");
assert.equal(
	readTrackPan(track({ pan: Number.POSITIVE_INFINITY })),
	0,
	"a non-finite pan is centred",
);

// ── An unset fader is indistinguishable from unity downstream ────────────────
// This is what lets the fields be optional: every project saved before they
// existed keeps mixing exactly as it did.

{
	const legacy = track({});
	const explicit = track({ volume: 1, pan: 0 });
	assert.equal(
		readTrackVolume(legacy),
		readTrackVolume(explicit),
		"a template saved before track faders existed mixes at unity",
	);
	assert.equal(
		readTrackPan(legacy),
		readTrackPan(explicit),
		"…and dead centre",
	);
}

console.log("mixer-persistence: all assertions passed");
