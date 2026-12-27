import assert from "node:assert/strict";
import test from "node:test";
import { planFootageWake } from "../lib/pipeline/agent/ideas-quota";
import { transcribePersistUpdates, transcriptPreview } from "../lib/fleet/transcribe-persist";
import {
	applyNoSpeechGuard,
	detectNoSpeech,
	isHallucinationPhrase,
	isNoSpeechTranscript,
} from "../lib/transcript/no-speech";

const w = (text: string, start: number, end: number) => ({ text, start, end });

test("a lone 'You' over a 30 s music clip is no speech", () => {
	const doc = { text: "You", words: [w("You", 0, 29.9)], duration_sec: 30 };
	assert.deepEqual(detectNoSpeech(doc), { noSpeech: true, reason: "phrase" });
	const guarded = applyNoSpeechGuard(doc);
	assert.equal(guarded.noSpeech, true);
	assert.deepEqual(guarded.words, []);
	assert.equal(guarded.text, "");
	assert.equal(isNoSpeechTranscript(guarded), true);
});

test("stock phrases and repeats match, real sentences do not", () => {
	for (const t of ["You", "Thank you.", "Thanks for watching!", "you you", "Thank you. Thank you.", "Please subscribe to my channel."]) {
		assert.equal(isHallucinationPhrase(t), true, t);
	}
	for (const t of ["Thank you, Sarah", "You win", "Welcome back", "Thanks for the pizza"]) {
		assert.equal(isHallucinationPhrase(t), false, t);
	}
});

test("what the app's Whisper writes over music is no speech, a sentence about subtitles is", () => {
	for (const t of ["字幕by索兰娅", "Subtítulos por la comunidad de Amara.org", "Legendas pela comunidade de Amara.org", "Sous-titres réalisés para la communauté d'Amara.org", "Sottotitoli e revisione a cura di QTSS.", "¡Suscríbete!", "Ainda não tem mais um vídeo para mais.", "チャンネル登録をお願いいたします!", "字幕作成しています"]) {
		assert.equal(detectNoSpeech({ text: t, duration_sec: 20 }).reason, "phrase", t);
	}
	assert.equal(detectNoSpeech({ words: ["字", "幕", "by", "索", "兰", "娅"].map((t, i) => w(t, i, i + 0.5)), duration_sec: 25 }).reason, "phrase");
	for (const t of ["字幕由AI自动生成", "字幕を自動で付けられます", "Subtítulos automáticos en un clic", "Legendas automáticas em um clique", "Sottotitoli automatici in un clic", "We translate every one of our videos with the volunteers of Amara.org"]) {
		assert.equal(detectNoSpeech({ text: t, duration_sec: 20 }).noSpeech, false, t);
	}
});

test("Japanese and Chinese stock phrases are no speech, whole or one sign to a word", () => {
	for (const t of ["ご視聴ありがとうございました。", "谢谢观看！谢谢大家", "請不吝點贊 訂閱 轉發 打賞支持明鏡與點點欄目", "字幕由 Amara.org 社区提供", "Subtitles by the Amara.org community"]) {
		assert.equal(isHallucinationPhrase(t), true, t);
	}
	for (const t of ["ご視聴ありがとうございました、次は字幕です", "谢谢你的帮助", "Your car", "動画の終わり"]) {
		assert.equal(isHallucinationPhrase(t), false, t);
	}
	const signs = [..."ご視聴ありがとうございました"].map((t, i) => w(t, i, i + 0.5));
	assert.deepEqual(detectNoSpeech({ text: "ご視聴ありがとうございました", words: signs, duration_sec: 30 }), { noSpeech: true, reason: "phrase" });
	assert.equal(detectNoSpeech({ words: signs, duration_sec: 3 }).noSpeech, false, "someone says it at the end of a short clip");
	assert.equal(detectNoSpeech({ words: [..."動画編集を紹介"].map((t, i) => w(t, i, i + 0.5)), duration_sec: 30 }).noSpeech, false);
});

test("short real speech and long transcripts are kept", () => {
	// A two-second "Thank you." clip is real speech.
	const short = { text: "Thank you.", words: [w("Thank", 0.2, 0.6), w("you.", 0.6, 1)], duration_sec: 2 };
	assert.equal(detectNoSpeech(short).noSpeech, false);
	assert.equal(applyNoSpeechGuard(short), short);
	// Not a stock phrase.
	const three = { text: "Buy it now", words: [w("Buy", 1, 2), w("it", 2, 2.5), w("now", 2.5, 3)], duration_sec: 120 };
	assert.equal(detectNoSpeech(three).noSpeech, false);
	// Stock words inside a real transcript.
	const many = "So thank you for watching this video about cooking pasta at home tonight".split(" ");
	const long = { words: many.map((t, i) => w(t, i, i + 0.5)), duration_sec: 60 };
	assert.equal(detectNoSpeech(long).noSpeech, false);
	// Empty words are not flagged (nothing to empty).
	assert.equal(detectNoSpeech({ words: [], duration_sec: 60 }).noSpeech, false);
});

test("unknown duration falls back to the last word, then counts as long", () => {
	assert.equal(detectNoSpeech({ text: "You", words: [w("You", 0, 1.2)], duration_sec: null }).noSpeech, false);
	assert.equal(detectNoSpeech({ text: "You", words: [w("You", 12, 14)], duration_sec: null }).noSpeech, true);
	assert.equal(detectNoSpeech({ text: "Thanks for watching!" }).noSpeech, true);
});

test("sound tags alone are no speech at any length", () => {
	const doc = { words: [w("[Music]", 0, 2), w("♪", 2, 3)], duration_sec: 3 };
	assert.deepEqual(detectNoSpeech(doc), { noSpeech: true, reason: "sound-tags" });
});

test("segment scores decide when a worker sends them", () => {
	const words = "We shipped the new build to every customer this morning".split(" ").map((t, i) => w(t, i, i + 0.5));
	const silent = {
		words,
		duration_sec: 60,
		segments: [
			{ no_speech_prob: 0.92, avg_logprob: -1.4, compression_ratio: 1.1 },
			{ no_speech_prob: 0.3, avg_logprob: -1.2, compression_ratio: 3.1 },
		],
	};
	assert.deepEqual(detectNoSpeech(silent), { noSpeech: true, reason: "segments" });
	const spoken = { ...silent, segments: [{ no_speech_prob: 0.05, avg_logprob: -0.2, compression_ratio: 1.4 }, ...silent.segments] };
	assert.equal(detectNoSpeech(spoken).noSpeech, false);
});

test("a finished worker save stores no speech and an empty analysis", () => {
	const updates = transcribePersistUpdates({
		tool: "source_transcribe",
		status: "done",
		result: { transcript: { model: "small.en", text: "You", words: [w("You", 0, 29)], duration_sec: 30 } },
		nowIso: "2026-11-08T00:00:00.000Z",
	});
	assert.equal(updates.transcript_status, "done");
	const json = updates.transcript_json as { words: unknown[]; noSpeech?: boolean; model?: string };
	assert.deepEqual(json.words, []);
	assert.equal(json.noSpeech, true);
	assert.equal(json.model, "small.en");
	assert.equal(updates.transcript_text, "");
	assert.equal(updates.clip_analysis_status, "done");
	assert.deepEqual(updates.clip_analysis_json, []);

	// A running partial is never judged: later chunks may hold speech.
	const running = transcribePersistUpdates({
		tool: "source_transcribe",
		status: "running",
		result: { transcript: { text: "You", words: [w("You", 0, 29)] }, chunksDone: 1, chunksTotal: 4 },
	});
	assert.equal((running.transcript_json as { noSpeech?: boolean }).noSpeech, undefined);

	// Project items are not queued for clip analysis.
	const project = transcribePersistUpdates({
		tool: "project_transcribe",
		status: "done",
		result: { transcript: { text: "Thank you.", words: [w("Thank", 3, 4), w("you.", 4, 5)], duration_sec: 40 } },
	});
	assert.equal(project.clip_analysis_status, undefined);

	// Real speech keeps its words and queues analysis as before.
	const real = transcribePersistUpdates({
		tool: "project_transcribe",
		status: "done",
		result: { transcript: { text: "Hello there friends", words: [w("Hello", 0, 1), w("there", 1, 2), w("friends", 2, 3)], duration_sec: 40 } },
	});
	assert.equal(real.clip_analysis_status, "queued");
	assert.equal((real.transcript_json as { words: unknown[] }).words.length, 3);
});

test("the source_transcribe result says no speech was found", () => {
	const preview = transcriptPreview({ text: "You", words: [w("You", 0, 29)], duration_sec: 30 });
	assert.equal(preview.wordCount, 0);
	assert.equal(preview.textPreview, "");
	assert.equal(preview.noSpeech, true);
	assert.match(String(preview.message), /No speech found/);
	const spoken = transcriptPreview({ text: "Hello there", words: [w("Hello", 0, 1), w("there", 1, 2)], duration_sec: 2 });
	assert.equal(spoken.noSpeech, undefined);
	assert.equal(spoken.wordCount, 2);
});

test("a no-speech file (analyzed, no words) is not queued for Whisper again", () => {
	const files = [
		{ fileId: "music", provider: "HighLevel", name: "music.mp4", url: "https://ex/m" },
		{ fileId: "talk", provider: "HighLevel", name: "talk.mp4", url: "https://ex/t" },
	];
	const plan = planFootageWake({ footage: files, transcribedIds: [], analyzedIds: ["music"], remainingQuota: 5, allowTranscribe: true });
	assert.deepEqual(plan.clipIdeaFiles.map((f) => f.fileId), ["talk"]);
	assert.equal(plan.transcribeFile?.fileId, "talk");
	const onlyMusic = planFootageWake({ footage: [files[0]], transcribedIds: [], analyzedIds: ["music"], remainingQuota: 5, allowTranscribe: true });
	assert.equal(onlyMusic.transcribeFile, null);
	assert.deepEqual(onlyMusic.clipIdeaFiles, []);
});
