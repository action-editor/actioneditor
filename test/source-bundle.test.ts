/**
 * The data bundle for one source file: what goes into the zip, that an import
 * reads back exactly what was exported, and which file an export belongs to.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { sampledFingerprint } from "../lib/source/bundle/fingerprint";
import {
	BUNDLE_PATHS,
	BUNDLE_STOPPED_ERROR,
	BUNDLE_VERSION,
	type BundleData,
	BundleError,
	buildBundleEntries,
	bundleDataPaths,
	bundleHasData,
	bundleZipName,
	cuesToSrt,
	cuesToVtt,
	matchBundleFile,
	readBundleEntries,
	toCsv,
	wordsToCues,
} from "../lib/source/bundle/format";

const src = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
const f32 = (values: number[]) => Array.from(new Float32Array(values));

const words = [
	{ text: "There", start: 0.2, end: 0.4 },
	{ text: "are", start: 0.4, end: 0.5 },
	{ text: "two", start: 0.5, end: 0.7 },
	{ text: "kinds.", start: 0.7, end: 1.1 },
	{ text: "Later", start: 3.0, end: 3.3 },
	{ text: "on", start: 3.3, end: 3.4 },
];

function sample(): BundleData {
	return {
		file: { name: "talk: one/two.mp4", size: 2_400_000, type: "video/mp4", lastModified: 1_700_000_000_000, fingerprint: "abc123" },
		transcript: { text: "There are two kinds. Later on", words: words.map((w) => ({ word: w.text, start: w.start, end: w.end })) },
		transcriptEdits: null,
		clipIdeas: [{ title: "Two kinds", start: 0.2, end: 1.1 }],
		cards: { stamp: "s1", speech: [], refined: false, links: [], updatedAt: 5 },
		vision: {
			status: "done",
			faceModel: "auraface_v1",
			updatedAt: 10,
			durationSec: 40,
			labels: ["person", "laptop"],
			clusterId: "local-x",
			faces: [
				{ tSec: 1, box: { x: 0.1, y: 0.2, w: 0.3, h: 0.4 }, embedding: f32([0.1, 0.2, 0.3]), frameWidth: 640, frameHeight: 360 },
				{ tSec: 2, box: { x: 0.5, y: 0.2, w: 0.3, h: 0.4 }, embedding: f32([0.4, 0.5, 0.6]), frameWidth: 640, frameHeight: 360 },
			],
			appearance: [{ tSec: 1, box: { x: 0, y: 0, w: 1, h: 1 }, embedding: f32([1, 0]) }],
			objects: [{ tSec: 1, label: 'lap"top, big', score: 0.78, box: { x: 0, y: 0, w: 0.5, h: 0.5 } }],
			text: [{ tSec: 0, tEndSec: 4, score: 0.9, box: { x: 0, y: 0, w: 0.2, h: 0.1 }, frameWidth: 640, frameHeight: 360, text: "MidasLetter" }],
			clip: { model: "clip-test", dim: 2, times: [0, 1.5], embeddings: new Float32Array([1, 0, 0, 1]) },
			moments: [{ tSec: 0, tEndSec: 4, kind: "scene", caption: "A man at a desk", stillUrl: "blob:http://localhost/x" }],
			momentsStatus: "done",
			momentsModel: "qwen",
		},
	};
}

test("an export reads back as what was exported, vectors included", () => {
	const data = sample();
	const built = buildBundleEntries(data, { now: new Date("2026-11-14T00:00:00Z") });
	const { manifest, data: back } = readBundleEntries(built.entries);

	assert.equal(manifest.version, BUNDLE_VERSION);
	assert.equal(manifest.file.name, data.file.name);
	assert.equal(manifest.file.fingerprint, "abc123");
	assert.equal(manifest.file.durationSec, 40);
	assert.deepEqual(manifest.sections, { transcript: true, vision: true, cards: true, clipIdeas: true });
	assert.equal(manifest.media, null);

	assert.deepEqual(back.transcript, data.transcript);
	assert.equal(back.transcriptEdits, null);
	assert.deepEqual(back.clipIdeas, data.clipIdeas);
	assert.deepEqual(back.cards, data.cards);

	const v = back.vision;
	assert.ok(v);
	assert.equal(v.status, "done");
	assert.deepEqual(v.faces, data.vision?.faces);
	assert.deepEqual(v.appearance, data.vision?.appearance);
	assert.deepEqual(v.objects, data.vision?.objects);
	assert.deepEqual(v.text, data.vision?.text);
	assert.deepEqual(v.labels, ["person", "laptop"]);
	assert.equal(v.momentsModel, "qwen");
	// The server keeps faces only from its own face model (lib/pipeline/bundle/file-import.ts).
	assert.equal(v.faceModel, "auraface_v1");
	assert.deepEqual(Array.from(v.clip?.embeddings ?? []), [1, 0, 0, 1]);
	assert.deepEqual(v.clip?.times, [0, 1.5]);
	assert.equal(v.clip?.model, "clip-test");
	// Grouping is worked out again among the files on the importing computer.
	assert.equal(v.clusterId, null);
	// A blob: address means nothing in another tab.
	assert.equal((v.moments?.[0] as { stillUrl: unknown }).stillUrl, null);
});

test("vectors are packed, not written as text", () => {
	const built = buildBundleEntries(sample());
	const faces = built.entries[BUNDLE_PATHS.faces];
	assert.equal(typeof faces, "string");
	assert.doesNotMatch(faces as string, /embedding/);
	assert.match(faces as string, /"vec":1/);
	assert.equal((built.entries[BUNDLE_PATHS.faceVectors] as Uint8Array).byteLength, 2 * 3 * 4);
	assert.equal((built.entries[BUNDLE_PATHS.lookVectors] as Uint8Array).byteLength, 2 * 2 * 4);
});

test("the zip holds files a person can open", () => {
	const built = buildBundleEntries(sample());
	const paths = Object.keys(built.entries);
	for (const ext of ["srt", "vtt", "txt"]) assert.ok(paths.includes(`transcript/talk- one-two.${ext}`), ext);
	for (const kind of ["scenes", "on-screen-text", "objects", "faces"]) assert.ok(paths.includes(`vision/talk- one-two.${kind}.csv`), kind);
	assert.match(built.entries["vision/talk- one-two.objects.csv"] as string, /1,"lap""top, big",0\.78,0,0,0\.5,0\.5/);
	assert.match(built.entries[BUNDLE_PATHS.readme] as string, /Import data/);
	assert.equal(bundleZipName("talk: one/two.mp4"), "talk- one-two.actioneditor.zip");
});

test("captions break at a sentence end and at a pause", () => {
	const cues = wordsToCues(words);
	assert.deepEqual(cues.map((c) => c.text), ["There are two kinds.", "Later on"]);
	assert.equal(cuesToSrt(cues).split("\n")[1], "00:00:00,200 --> 00:00:01,100");
	assert.match(cuesToVtt(cues), /^WEBVTT\n\n00:00:00\.200 --> 00:00:01\.100\nThere are two kinds\.\n/);
	const long = Array.from({ length: 20 }, (_, i) => ({ text: "word", start: i * 0.3, end: i * 0.3 + 0.25 }));
	assert.ok(wordsToCues(long).every((c) => c.text.split(" ").length <= 8));
});

test("the person's edits are what the caption files say; both copies are kept", () => {
	const data = sample();
	data.transcriptEdits = [{ text: "Edited.", start: 0.2, end: 1.1 }];
	const built = buildBundleEntries(data);
	assert.equal(built.entries["transcript/talk- one-two.txt"], "Edited.\n");
	const back = readBundleEntries(built.entries).data;
	assert.deepEqual(back.transcriptEdits, data.transcriptEdits);
	assert.deepEqual(back.transcript, data.transcript);
});

test("a pass that was running when exported is a stop the next press finishes", () => {
	const data = sample();
	if (!data.vision) throw new Error("fixture");
	data.vision.status = "running";
	data.vision.momentsStatus = "running";
	data.vision.partial = { stills: 11.5, text: 8, counts: { faces: 2, appearance: 1, objects: 1, text: 1 } };
	const v = readBundleEntries(buildBundleEntries(data).entries).data.vision;
	assert.equal(v?.status, "failed");
	assert.equal(v?.error, BUNDLE_STOPPED_ERROR);
	assert.equal(v?.momentsStatus, "failed");
	assert.deepEqual(v?.partial, data.vision.partial);
	// The same words the local index uses, so the control reads "stopped".
	assert.ok(src("packages/actioneditor-editor/services/local-vision.ts").includes(`"${BUNDLE_STOPPED_ERROR}"`));
});

test("only the sections a bundle holds come back, so an import leaves the rest alone", () => {
	const data: BundleData = { file: { name: "a.mp4", size: 5, type: "video/mp4" }, transcript: { text: "hi" } };
	const built = buildBundleEntries(data);
	assert.deepEqual(built.manifest.sections, { transcript: true, vision: false, cards: false, clipIdeas: false });
	const back = readBundleEntries(built.entries).data;
	assert.ok("transcript" in back);
	assert.equal("vision" in back, false);
	assert.equal("cards" in back, false);
	assert.equal(built.entries["transcript/a.txt"], "hi\n");
	assert.equal(bundleHasData(data), true);
	assert.equal(bundleHasData({ file: data.file }), false);
});

test("the video's place in the zip is named only when it was asked for", () => {
	assert.equal(buildBundleEntries(sample()).mediaPath, null);
	const built = buildBundleEntries(sample(), { includeMedia: true });
	assert.equal(built.mediaPath, "media/talk: one-two.mp4");
	assert.equal(built.manifest.media, built.mediaPath);
	assert.match(built.entries[BUNDLE_PATHS.readme] as string, /The video is inside/);
	assert.ok(!bundleDataPaths().some((p) => p.startsWith("media/")));
});

test("a zip that is not ours, is newer, or is damaged says so", () => {
	assert.throws(() => readBundleEntries({}), BundleError);
	assert.throws(() => readBundleEntries({ [BUNDLE_PATHS.manifest]: "{}" }), /not an Action Editor data export/);
	const built = buildBundleEntries(sample());
	const newer = { ...built.entries, [BUNDLE_PATHS.manifest]: JSON.stringify({ ...built.manifest, version: BUNDLE_VERSION + 1 }) };
	assert.throws(() => readBundleEntries(newer), /newer version/);
	const escaped = { ...built.entries, [BUNDLE_PATHS.manifest]: JSON.stringify({ ...built.manifest, media: "media/../../x" }) };
	assert.throws(() => readBundleEntries(escaped), /outside its own folder/);
	const cut = { ...built.entries, [BUNDLE_PATHS.faceVectors]: new Uint8Array(5) };
	assert.throws(() => readBundleEntries(cut), /face data is incomplete/);
	const { [BUNDLE_PATHS.lookVectors]: _gone, ...noLook } = built.entries;
	assert.throws(() => readBundleEntries(noLook), /look-alike data is incomplete/);
});

test("an export finds its file by content, whatever the file is called now", () => {
	const file = { name: "talk.mp4", size: 100, type: "video/mp4", fingerprint: "fp1" };
	assert.equal(matchBundleFile(file, [{ id: "a", name: "renamed.mp4", size: 100, fingerprint: "fp1" }]), "a");
	// Same name and size, other content: not the file.
	assert.equal(matchBundleFile(file, [{ id: "b", name: "talk.mp4", size: 100, fingerprint: "other" }]), null);
	assert.equal(matchBundleFile(file, [{ id: "c", name: "talk.mp4", size: 101, fingerprint: "fp1" }]), null);
	// Two copies: the one with the export's name.
	assert.equal(
		matchBundleFile(file, [
			{ id: "d", name: "copy.mp4", size: 100, fingerprint: "fp1" },
			{ id: "e", name: "talk.mp4", size: 100, fingerprint: "fp1" },
		]),
		"e",
	);
	// Bytes that could not be read: the one file with the same name and size.
	assert.equal(matchBundleFile(file, [{ id: "f", name: "talk.mp4", size: 100, fingerprint: null }]), "f");
	const old = { name: "talk.mp4", size: 100, type: "video/mp4" };
	assert.equal(matchBundleFile(old, [{ id: "g", name: "talk.mp4", size: 100 }]), "g");
	assert.equal(matchBundleFile(old, [{ id: "g", name: "talk.mp4", size: 100 }, { id: "h", name: "talk.mp4", size: 100 }]), null);
});

test("the fingerprint follows the content, not the name", async () => {
	const bytes = new Uint8Array(3 * 1024 * 1024 + 17).map((_, i) => (i * 31) % 251);
	const a = await sampledFingerprint(new Blob([bytes]));
	const b = await sampledFingerprint(new Blob([bytes.slice()]));
	assert.match(a ?? "", /^[0-9a-f]{32}$/);
	assert.equal(a, b);
	const changed = bytes.slice();
	changed[changed.length - 1] ^= 1;
	assert.notEqual(await sampledFingerprint(new Blob([changed])), a);
	assert.match((await sampledFingerprint(new Blob([new Uint8Array(10)]))) ?? "", /^[0-9a-f]{32}$/);
});

test("csv cells with commas and quotes are quoted", () => {
	assert.equal(toCsv(["a", "b"], [[1.23456, 'x "y", z'], [null, undefined]]), 'a,b\n1.235,"x ""y"", z"\n,\n');
});

test("the Sources tab offers the export on local rows and the import beside Add files", () => {
	const tab = src("packages/actioneditor-editor/editor/PipelineSourcesTab.tsx");
	assert.match(tab, /onExportData=\{\s*src\.provider === "Local"/);
	assert.match(tab, /\{t\("importData"\)\}/);
	assert.match(src("lib/i18n/messages/en/pipelineSources.json"), /"importData": "Import data"/);
	assert.match(tab, /importLocalSourceBundle\(zip\)/);
	const dialog = src("packages/actioneditor-editor/editor/LocalSourceExportDialog.tsx");
	assert.match(dialog, /t\("includeFile"\)/);
	assert.match(src("lib/i18n/messages/en/editorPanelsB.json"), /"includeFile": "Include the video file"/);
	assert.match(dialog, /exportLocalSourceBundle\(fileId, \{ includeFile \}\)/);
	// The zip library loads on first use, not with the editor.
	assert.doesNotMatch(src("packages/actioneditor-editor/services/local-source-bundle.ts"), /^import .*from "jszip"/m);
});

test("the cards' meaning vectors travel packed, by kind and time; vectors that do not fit their rows are left out, the cards still import", () => {
	const data = sample();
	data.cardMeaning = {
		model: "Snowflake/snowflake-arctic-embed-m-v2.0#q8-cls-r1",
		dim: 2,
		rows: [
			{ kind: "speech", t0: 0.2, t1: 1.1, textHash: "00000000000000aa", snippet: "There are two kinds." },
			{ kind: "scene", t0: 0, t1: 4, textHash: "00000000000000bb", snippet: "A man at a desk" },
		],
		vectors: new Float32Array([1, 0, 0, 1]),
	};
	const built = buildBundleEntries(data, { now: new Date("2026-12-18T00:00:00Z") });
	assert.ok(built.entries[BUNDLE_PATHS.cardMeaningVectors] instanceof Uint8Array);
	assert.equal((built.entries[BUNDLE_PATHS.cardMeaningVectors] as Uint8Array).byteLength, 16);
	assert.ok(!String(built.entries[BUNDLE_PATHS.cardMeaningIndex]).includes("vectors"), "the index names the rows, not the numbers");
	const back = readBundleEntries(built.entries).data;
	assert.deepEqual(back.cardMeaning?.rows, data.cardMeaning.rows);
	assert.deepEqual([...(back.cardMeaning?.vectors ?? [])], [1, 0, 0, 1]);
	assert.equal(back.cardMeaning?.model, data.cardMeaning.model);
	// A bundle without them reads as before.
	assert.equal(readBundleEntries(buildBundleEntries(sample()).entries).data.cardMeaning, undefined);
	// Short bytes, or a row that is not a card's: no vectors, and no refusal.
	const short = { ...built.entries, [BUNDLE_PATHS.cardMeaningVectors]: new Uint8Array(8) };
	const read = readBundleEntries(short).data;
	assert.equal(read.cardMeaning, undefined);
	assert.ok(read.cards, "the cards came back");
	const odd = { ...built.entries, [BUNDLE_PATHS.cardMeaningIndex]: JSON.stringify({ model: "m", dim: 2, rows: [{ kind: "appearance", t0: 0, t1: 1, textHash: "x" }, data.cardMeaning.rows[1]] }) };
	assert.equal(readBundleEntries(odd).data.cardMeaning, undefined);
});
