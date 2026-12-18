/**
 * Talking-voice resolution: explicit → avatar → newest owned clone → Heart.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	DEFAULT_TALKING_VOICE_ID,
	newestOwnedCloneVoiceId,
	pickTalkingVoice,
	resolveAvatarVoiceBinding,
	resolveTalkingVoice,
} from "../lib/avatar/voice";
import { voiceFaceWarning, voiceGenderOf } from "../lib/avatar/talking-style";
import { stampCloneAudioUrls } from "../lib/mcp/stamp-clone-audio";

const UUID = "93bde47d-5fd1-49ee-9663-0864c2e67540";
const CLONE_ID = `clone:${UUID}`;
const USER = "fae6d175-164b-41e8-9139-5ea0e3ff681f";
const REF = "https://assets.cdn.filesafe.space/example/celinda.wav";

type Row = Record<string, unknown>;

function makeBuilder(rows: Row[]) {
	let filtered = rows.slice();
	let insertPayload: Row | null = null;
	const builder: Record<string, unknown> = {};
	const ret = (): typeof builder => builder;
	builder.select = ret;
	builder.eq = (col: string, val: unknown) => {
		filtered = filtered.filter((r) => r[col] === val);
		return builder;
	};
	builder.order = (col: string, opts?: { ascending?: boolean }) => {
		filtered = filtered.slice().sort((a, b) => {
			const av = String(a[col] ?? "");
			const bv = String(b[col] ?? "");
			return opts?.ascending === false ? bv.localeCompare(av) : av.localeCompare(bv);
		});
		return builder;
	};
	builder.limit = (n: number) => {
		filtered = filtered.slice(0, n);
		return builder;
	};
	builder.insert = (row: Row) => {
		insertPayload = row;
		return builder;
	};
	builder.maybeSingle = async () => ({ data: filtered[0] ?? null, error: null });
	builder.single = async () => {
		if (insertPayload) {
			return { data: { id: "inserted-clone" }, error: null };
		}
		return { data: filtered[0] ?? null, error: filtered[0] ? null : { message: "empty" } };
	};
	return builder;
}

function makeSupabase(clones: Row[]) {
	return {
		from(table: string) {
			if (table === "tts_cloned_voices") return makeBuilder(clones);
			if (table === "cloned_voice_shares") return makeBuilder([]);
			throw new Error(`Unknown table ${table}`);
		},
	} as unknown as Parameters<typeof resolveTalkingVoice>[0];
}

const cloneRow = {
	id: UUID,
	user_id: USER,
	name: "Celinda",
	language: "en-US",
	gender: null,
	reference_audio_url: REF,
	sample_urls: [REF],
	preview_url: REF,
	exaggeration: 0.5,
	created_at: "2026-08-31T15:57:00Z",
	updated_at: "2026-08-31T15:57:00Z",
};

test("pickTalkingVoice prefers explicit, then avatar, then newest clone, then Heart", () => {
	assert.equal(
		pickTalkingVoice({
			voiceId: "am_echo",
			avatarVoiceId: CLONE_ID,
			newestCloneVoiceId: "clone:other",
		}),
		"am_echo",
	);
	assert.equal(
		pickTalkingVoice({
			voiceId: "  ",
			avatarVoiceId: CLONE_ID,
			newestCloneVoiceId: "clone:other",
		}),
		CLONE_ID,
	);
	assert.equal(
		pickTalkingVoice({ newestCloneVoiceId: CLONE_ID }),
		CLONE_ID,
	);
	assert.equal(pickTalkingVoice({}), DEFAULT_TALKING_VOICE_ID);
});

test("resolveTalkingVoice follows the same order against the account", async () => {
	const sb = makeSupabase([cloneRow]);
	assert.equal(
		await resolveTalkingVoice(sb, USER, { voiceId: "am_adam" }),
		"am_adam",
	);
	assert.equal(
		await resolveTalkingVoice(sb, USER, { avatarVoiceId: CLONE_ID }),
		CLONE_ID,
	);
	assert.equal(await resolveTalkingVoice(sb, USER, {}), CLONE_ID);
	assert.equal(
		await resolveTalkingVoice(makeSupabase([]), USER, {}),
		DEFAULT_TALKING_VOICE_ID,
	);
});

test("newest owned clone is clone:{uuid}; binding does not insert a second row", async () => {
	const sb = makeSupabase([cloneRow]);
	assert.equal(await newestOwnedCloneVoiceId(sb, USER), CLONE_ID);
	const bound = await resolveAvatarVoiceBinding(sb, USER, {
		name: "Michael Santiago",
		sampleUrls: [],
	});
	assert.equal(bound, CLONE_ID);
});

test("talking hop without voiceId stamps clone ref when the avatar has clone:…", async () => {
	const sb = makeSupabase([cloneRow]);
	const voiceId = await resolveTalkingVoice(sb, USER, {
		avatarVoiceId: CLONE_ID,
	});
	assert.equal(voiceId, CLONE_ID);
	const stamped = await stampCloneAudioUrls(sb, USER, {
		script: "Thinking about buying a home in Brooklyn this summer?",
		voiceId,
	});
	assert.equal(stamped.referenceAudioUrl, REF);
});

test("stamp attaches the public ref even when the job user is not the clone owner", async () => {
	const sb = makeSupabase([cloneRow]);
	const stamped = await stampCloneAudioUrls(sb, "365f7070-6ed0-4596-81f8-258bb056f861", {
		voiceId: CLONE_ID,
	});
	assert.equal(stamped.referenceAudioUrl, REF);
});

test("dispatchScene path and worker result carry the resolved voiceId", () => {
	const root = process.cwd();
	const run = readFileSync(join(root, "lib/ai-content/run.ts"), "utf8");
	assert.match(run, /resolveTalkingVoice/);
	assert.match(run, /withTalkingVoice/);
	const jobs = readFileSync(join(root, "workers/ai-image-video/src/comfy-jobs.mjs"), "utf8");
	assert.match(jobs, /voiceId: cast\[0\]\?\.voiceId/);
	assert.match(
		jobs,
		/cast: cast\.map\(\(c\) => \(\{ name: c\.name, voiceId: c\.voiceId \}\)\)/,
	);
	const pending = readFileSync(join(root, "app/api/worker/pending/route.ts"), "utf8");
	assert.match(pending, /stampCloneAudioUrls/);
});

test("voiceGenderOf reads Kokoro prefixes and clone gender", () => {
	assert.equal(voiceGenderOf("af_heart"), "female");
	assert.equal(voiceGenderOf("am_adam"), "male");
	assert.equal(voiceGenderOf("clone:93bde47d-5fd1-49ee-9663-0864c2e67540"), null);
	assert.equal(
		voiceGenderOf("clone:93bde47d-5fd1-49ee-9663-0864c2e67540", "female"),
		"female",
	);
	assert.match(
		voiceFaceWarning("female", "male") ?? "",
		/Voice sounds female but the on-screen face reads male/,
	);
	assert.equal(voiceFaceWarning("male", "male"), null);
});
