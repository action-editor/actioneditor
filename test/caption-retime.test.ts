import assert from "node:assert/strict";

/**
 * Regression tests for caption text-edit → word-timing reconciliation:
 *   packages/actioneditor-editor/editor/caption-retime.ts
 *
 * Word-timed (karaoke) captions render + export from `words`, not `text`, so a
 * text edit must rebuild `words` or it never shows up in preview or the render.
 */

import { type CaptionPart, captionsAtParts, editedCaptionWords, retimeCaptionWords, splitCaptionText } from "@/packages/actioneditor-editor/editor/caption-retime";
import { type CaptionStyle, renderAnimatedCaption, type Subtitle, type SubtitleStyle } from "@actioneditor/core";
import { editorAddCaptions, wordsAsPlayed } from "@/packages/actioneditor-editor/services/mcp-editor-ops/captions";
import { defaultMcpRelayHandlers } from "@/packages/actioneditor-editor/services/mcp-relay-handlers";
import { commitPendingClipHistory, useProjectStore } from "@/packages/actioneditor-editor/stores/project-store";

const words = (pairs: Array<[string, number, number]>) =>
	pairs.map(([text, startTime, endTime]) => ({ text, startTime, endTime }));

// ── 1. Same word count → keep timings, swap text ─────────────────────────────
{
	const old = words([
		["Hello", 0, 0.5],
		["world", 0.5, 1],
	]);
	const next = retimeCaptionWords(old, "Howdy planet", 0, 1);
	assert.equal(next.length, 2);
	assert.deepEqual(next.map((w) => w.text), ["Howdy", "planet"]);
	assert.equal(next[0].startTime, 0);
	assert.equal(next[1].endTime, 1, "timings preserved on equal-length edit");
}

// ── 2. Middle rewrite → prefix/suffix timings preserved, middle re-timed ──────
{
	const old = words([
		["the", 0, 1],
		["quick", 1, 2],
		["fox", 2, 3],
	]);
	const next = retimeCaptionWords(old, "the very fast brown fox", 0, 3);
	assert.deepEqual(next.map((w) => w.text), ["the", "very", "fast", "brown", "fox"]);
	assert.equal(next[0].startTime, 0, "prefix kept");
	assert.equal(next[next.length - 1].endTime, 3, "suffix kept");
	// Middle spans the window between prefix end (1) and suffix start (2).
	assert.equal(next[1].startTime, 1);
	assert.ok(next[3].endTime <= 2 + 1e-9, "middle stays within its window");
	// Monotonic, non-overlapping.
	for (let i = 1; i < next.length; i++) {
		assert.ok(next[i].startTime >= next[i - 1].startTime - 1e-9, "monotonic starts");
	}
}

// ── 3. Full rewrite (no common words) → evenly spread across the clip ─────────
{
	const old = words([
		["Content", 3, 3.5],
		["Rewards", 3.5, 4],
		["AI", 4, 4.5],
	]);
	const next = retimeCaptionWords(old, "costs and going it alone", 3, 4.5);
	assert.deepEqual(next.map((w) => w.text), ["costs", "and", "going", "it", "alone"]);
	assert.equal(next[0].startTime, 3, "spans from old first-word start");
	assert.ok(Math.abs(next[next.length - 1].endTime - 4.5) < 1e-9, "spans to old last-word end");
}

// ── 4. Adding a trailing word keeps the leading run ──────────────────────────
{
	const old = words([
		["Join", 0, 0.4],
		["the", 0.4, 0.8],
		["beta", 0.8, 1.2],
	]);
	const next = retimeCaptionWords(old, "Join the beta today", 0, 1.2);
	assert.deepEqual(next.map((w) => w.text), ["Join", "the", "beta", "today"]);
	assert.equal(next[0].startTime, 0);
	assert.equal(next[1].startTime, 0.4, "unchanged leading words keep timing");
	assert.equal(next[2].startTime, 0.8);
	assert.ok(next[3].startTime >= 1.2 - 1e-9, "new trailing word placed after last old word");
}

// ── 5. Empty text → no words ─────────────────────────────────────────────────
{
	assert.deepEqual(retimeCaptionWords(words([["x", 0, 1]]), "   ", 0, 1), []);
	assert.deepEqual(splitCaptionText("  a  b   c "), ["a", "b", "c"]);
}

// ── 6. An edit of the caption's text or times → what becomes of its words ─────
{
	const said = words([
		["Hello", 1, 1.4],
		["from", 1.4, 1.6],
		["Acton", 1.6, 2],
	]);
	const caption = { startTime: 1, endTime: 2.2, words: said };
	const at = (next: ReturnType<typeof editedCaptionWords>) =>
		next?.map((w) => [w.text, Number(w.startTime.toFixed(3)), Number(w.endTime.toFixed(3))]);

	assert.equal(editedCaptionWords({ startTime: 1, endTime: 2 }, { text: "Hi" }), undefined, "a plain caption has no words to keep");
	assert.equal(editedCaptionWords(caption, {}), undefined, "a restyle leaves them alone");
	assert.deepEqual(at(editedCaptionWords(caption, { text: "Hello from Action" })), [["Hello", 1, 1.4], ["from", 1.4, 1.6], ["Action", 1.6, 2]]);
	assert.deepEqual(editedCaptionWords(caption, { text: "" }), [], "text taken out takes the words out");

	assert.deepEqual(
		at(editedCaptionWords(caption, { startTime: 4, endTime: 5.2 })),
		[["Hello", 4, 4.4], ["from", 4.4, 4.6], ["Acton", 4.6, 5]],
		"moved: the words go along",
	);
	assert.deepEqual(
		at(editedCaptionWords(caption, { startTime: 4, endTime: 6.4 })),
		[["Hello", 4, 4.8], ["from", 4.8, 5.2], ["Acton", 5.2, 6]],
		"moved and made twice as long: each to its place in the new span",
	);
	assert.deepEqual(
		at(editedCaptionWords(caption, { text: "Hello from Action", startTime: 4, endTime: 5.2 })),
		[["Hello", 4, 4.4], ["from", 4.4, 4.6], ["Action", 4.6, 5]],
		"moved and corrected in one edit",
	);
	assert.equal(editedCaptionWords(caption, { endTime: 3 }), undefined, "one edge trims: the words stay where they are said");
	assert.equal(editedCaptionWords(caption, { startTime: 1.01, endTime: 3 }), undefined, "also with the other edge sent back rounded");
	assert.equal(editedCaptionWords(caption, { startTime: 5, endTime: 4 }), undefined, "no span to put them in");
}

// ── 7. An AI app's edit of a karaoke caption is drawn (editor_captions_io) ────
{
	const store = () => useProjectStore.getState();
	const cue = (id: string, startTime: number, text: string[]): Subtitle =>
		({
			id,
			text: text.join(" "),
			startTime,
			endTime: startTime + text.length * 0.5,
			animationStyle: "karaoke",
			captionGroupId: "block",
			words: text.map((word, i) => ({ text: word, startTime: startTime + i * 0.5, endTime: startTime + (i + 1) * 0.5 })),
		}) as Subtitle;
	const { project } = store();
	useProjectStore.setState({
		project: {
			...project,
			timeline: { ...project.timeline, subtitles: [cue("one", 1, ["Hello", "from", "Acton", "Editor"]), cue("two", 3, ["Second", "line"])] },
		},
	});
	const call = (args: Record<string, unknown>) => defaultMcpRelayHandlers.editor_captions_io(args, () => {}) as Promise<{ applied: string[] }>;
	const found = (id: string) => store().getSubtitle(id) as Subtitle;
	/** The words on screen at a moment, and the one being said. */
	const drawn = (id: string, time: number) => {
		const { segments, visible } = renderAnimatedCaption(found(id), time);
		const said = found(id).words?.find((w) => time >= w.startTime && time < w.endTime)?.text;
		return { text: visible ? segments.map((s) => s.text.trim()).filter(Boolean).join(" ") : "", said };
	};
	assert.deepEqual(drawn("one", 2.1), { text: "Hello from Acton Editor", said: "Acton" });

	const { applied } = await call({ op: "update", subtitleId: "one", text: "Hello from Action Editor" });
	assert.deepEqual(applied, ["text"]);
	assert.deepEqual(drawn("one", 2.1), { text: "Hello from Action Editor", said: "Action" });

	await call({ op: "update", subtitleId: "two", startTime: 5, endTime: 6 });
	assert.deepEqual(drawn("two", 5.6), { text: "Second line", said: "line" });

	for (const edit of [{ text: "Same" }, { startTime: 0 }, { endTime: 9 }]) {
		await assert.rejects(call({ op: "updateGroup", subtitleId: "one", ...edit }), /Use op "update" for each cue/);
	}
	assert.deepEqual(["one", "two"].map((id) => found(id).text), ["Hello from Action Editor", "Second line"], "and nothing was changed");
	await call({ op: "updateGroup", subtitleId: "one", color: "#ffcc00" });
	assert.deepEqual(["one", "two"].map((id) => found(id).style?.color), ["#ffcc00", "#ffcc00"]);
	await assert.rejects(call({ op: "update", subtitleId: "one" }), /at least one of text, startTime, endTime, or a style property/);
	await assert.rejects(call({ op: "updateGroup", subtitleId: "one" }), /at least one style property/);
	useProjectStore.setState({ project });
}

// ── 8. A new look is one that is drawn, for all captions, in one undo step ────
{
	const store = () => useProjectStore.getState();
	const { project } = store();
	const rich: CaptionStyle = { font: { family: "Poppins", size: 40, color: "#ffffff", weight: 600 }, background: { color: "#000000", opacity: 0.5, padding: 6 }, align: { vertical: "bottom", offsetX: 0.5, offsetY: 0.9 } };
	const plain = { fontFamily: "Arial", fontSize: 24, color: "#ffffff", backgroundColor: "rgba(0, 0, 0, 0.7)", position: "bottom" } as SubtitleStyle;
	const cues = () =>
		[
			{ id: "panel-1", text: "From the panel", startTime: 0, endTime: 2, captionGroupId: "a", style: { ...plain, fontFamily: "Poppins", fontSize: 40 }, captionStyle: rich },
			{ id: "panel-2", text: "and its next line", startTime: 2, endTime: 4, captionGroupId: "a", style: { ...plain, fontFamily: "Poppins", fontSize: 40 }, captionStyle: rich },
			{ id: "typed", text: "Typed in", startTime: 5, endTime: 7, captionGroupId: "b", style: plain },
		] as Subtitle[];
	const start = () => {
		commitPendingClipHistory();
		store().actionHistory.clear();
		useProjectStore.setState({ project: { ...project, timeline: { ...project.timeline, subtitles: cues() } }, clipUndoStack: [], clipRedoStack: [] });
	};
	const call = (args: Record<string, unknown>) => defaultMcpRelayHandlers.editor_captions_io(args, () => {}) as Promise<Record<string, unknown>>;
	const looks = () => store().project.timeline.subtitles.map(({ style, captionStyle }) => ({ style, captionStyle }));
	const asWritten = looksOf(cues());
	/** What the preview and the export read (caption-draw.ts): `captionStyle` first. */
	const seen = (field: "color" | "size" | "family" | "weight") =>
		store().project.timeline.subtitles.map(({ style, captionStyle }) => captionStyle?.font?.[field] ?? { color: style?.color, size: style?.fontSize, family: style?.fontFamily, weight: undefined }[field]);
	function looksOf(subtitles: readonly Subtitle[]) {
		return subtitles.map(({ style, captionStyle }) => ({ style, captionStyle }));
	}
	const undoOnce = async (label: string) => {
		commitPendingClipHistory();
		await store().undo();
		assert.deepEqual(looks(), asWritten, `${label}: one step takes all of it back`);
	};

	start();
	assert.equal((await call({ op: "updateGroup", color: "#ffff00", scale: 1.5 })).cueCount, 3);
	assert.deepEqual(seen("color"), ["#ffff00", "#ffff00", "#ffff00"], "drawn, not only kept in `style`");
	assert.deepEqual(seen("size"), [60, 60, 36], "each from the size it has");
	assert.deepEqual(seen("family"), ["Poppins", "Poppins", "Arial"], "and the rest of the look stays its own");
	await undoOnce("colour and size");
	await store().redo();
	assert.deepEqual(seen("color"), ["#ffff00", "#ffff00", "#ffff00"]);

	start();
	await call({ op: "updateGroup", backgroundColor: null });
	assert.deepEqual(store().project.timeline.subtitles.map(({ style, captionStyle }) => [style?.backgroundColor, captionStyle?.background?.opacity]), [["rgba(0, 0, 0, 0)", 0], ["rgba(0, 0, 0, 0)", 0], ["rgba(0, 0, 0, 0)", undefined]], "no box: without a colour the default one is drawn");
	await undoOnce("the box");

	start();
	await call({ op: "updateGroup", fontWeight: "bold", outlineColor: "#ff0000" });
	assert.deepEqual(seen("weight"), [700, 700, 700], "a weight is read from `captionStyle` alone");
	for (const { captionStyle } of store().project.timeline.subtitles) assert.ok(captionStyle?.stroke?.color === "#ff0000" && Number(captionStyle.stroke.width) >= 2, "a colour alone would show no outline");
	await undoOnce("weight and outline");

	start();
	await call({ op: "updateGroup", position: "top" });
	assert.deepEqual(store().project.timeline.subtitles.map(({ style, captionStyle }) => [style?.position, captionStyle?.align?.vertical, captionStyle?.align?.offsetY]), [["top", "top", undefined], ["top", "top", undefined], ["top", undefined, undefined]], "a place it was dragged to would win over the new one");
	await undoOnce("the place");
	await call({ op: "updateGroup", y: 0.3 });
	assert.deepEqual(store().project.timeline.subtitles.map(({ captionStyle }) => captionStyle?.align?.offsetY), [0.3, 0.3, 0.3]);
	await assert.rejects(call({ op: "updateGroup", position: "left" }), /top.*center.*bottom/);

	// It looked so already: said, and no step to take back.
	start();
	assert.equal((await call({ op: "updateGroup", color: "#ffffff" })).changed, false);
	commitPendingClipHistory();
	assert.deepEqual([store().clipUndoStack.length, store().actionHistory.canUndo()], [0, false]);

	// One block of them, as a drag in the preview does it: undo gave back the one that was dragged.
	start();
	await call({ op: "updateGroup", subtitleId: "panel-1", color: "#00ff00" });
	assert.deepEqual(seen("color"), ["#00ff00", "#00ff00", "#ffffff"]);
	await undoOnce("one block");

	// A look by its name. The captions of the panel kept their own, and the answer was "ok".
	start();
	await call({ op: "stylePreset", preset: "topCenter" });
	const [first, , typed] = store().project.timeline.subtitles;
	assert.equal(first.captionStyle?.font?.family ?? first.style?.fontFamily, typed.style?.fontFamily, "all have the look of that name");
	assert.notEqual(first.captionStyle?.font?.family, "Poppins");
	await undoOnce("a named look");

	useProjectStore.setState({ project: { ...project, timeline: { ...project.timeline, subtitles: [] } } });
	await assert.rejects(call({ op: "updateGroup", color: "#ffff00" }), /no captions in this video yet/);
	useProjectStore.setState({ project });
}

// ── 9. Captions stand where their words are heard, and are one step to take back ──
{
	const said = [["cut", 1, 2], ["edge", 3.5, 4.5], ["one", 5, 6], ["two", 9, 10], ["late", 14, 15]].map(([text, start, end]) => ({ text: String(text), start: Number(start), end: Number(end) }));
	const heard = (clip: Parameters<typeof wordsAsPlayed>[0]) => wordsAsPlayed(clip, said).map(({ text, start, end }) => `${text} ${start}-${end}`).join(", ");
	// A clip of 4 to 14 of the file, seen from second 2 on. Its captions came 4 seconds late, with "cut" among them.
	assert.equal(heard({ startTime: 2, duration: 10, inPoint: 4, speed: 1 }), "edge 2-2.5, one 3-4, two 7-8");
	assert.equal(heard({ startTime: 2, duration: 5, inPoint: 4, speed: 2 }), "edge 2-2.25, one 2.5-3, two 4.5-5", "at twice its speed");
	assert.equal(heard({ startTime: 0, duration: 20, inPoint: 4, speed: 0.5 }), "edge 0-1, one 2-4, two 10-12", "at half its speed");
	assert.equal(heard({ startTime: 0, duration: 15, inPoint: 0, speed: 0 } as never), "cut 1-2, edge 3.5-4.5, one 5-6, two 9-10, late 14-15");

	const store = () => useProjectStore.getState();
	store().createNewProject("New captions", { width: 1080, height: 1920, frameRate: 30 });
	const rows = () => store().project.timeline.tracks.length;
	const was = rows();
	await editorAddCaptions({ words: said, wordsPerChunk: 2 });
	assert.ok(store().project.timeline.subtitles.length > 0);
	assert.equal(rows(), was + 1, "they get a row of their own");
	commitPendingClipHistory();
	await store().undo();
	assert.deepEqual([store().project.timeline.subtitles.length, rows()], [0, was], "one undo takes the captions and their row back");
	await store().redo();
	assert.deepEqual([store().project.timeline.subtitles.length > 0, rows()], [true, was + 1]);
}

// ── 10. Captions of an imported file name no row, and an AI app sees them all the same ──
{
	const store = () => useProjectStore.getState();
	store().createNewProject("From a file", { width: 1080, height: 1920, frameRate: 30 });
	await defaultMcpRelayHandlers.editor_captions_io({ op: "import", srt: "1\n00:00:00,000 --> 00:00:02,000\nHello\n\n2\n00:00:02,000 --> 00:00:04,000\nthere\n" }, () => {});
	const state = (await defaultMcpRelayHandlers.editor_state({}, () => {})) as { tracks: Array<{ type: string; clips: Array<{ id: string; kind: string; text?: string }> }> };
	const captions = state.tracks.filter(({ type }) => type === "captions").flatMap(({ clips }) => clips);
	assert.deepEqual(captions.map(({ kind, text }) => [kind, text]), [["caption", "Hello"], ["caption", "there"]]);
	assert.deepEqual(captions.map(({ id }) => id), store().project.timeline.subtitles.map(({ id }) => id));
}

// ── 11. Captions go along with clips that were moved, cut, copied or play at another speed ──
{
	const word = (text: string, startTime: number) => ({ text, startTime, endTime: startTime + 1 });
	const caption = (id: string, words: Array<ReturnType<typeof word>>, more = {}): Subtitle => ({ id, text: words.map(({ text }) => text).join(" "), startTime: words[0].startTime, endTime: words[words.length - 1].endTime, words, ...more });
	const SAID = [caption("one", [word("We", 0), word("bake", 2), word("bread", 4)]), caption("two", [word("every", 5), word("day", 6), word("here", 8)])];
	const n = (time: number) => Math.round(time * 100) / 100;
	const at = (parts: CaptionPart[], captions = SAID) => {
		let made = 0;
		return captionsAtParts(captions, parts, () => `new-${++made}`).map(({ id, text, startTime, endTime, words }) => `${id} ${n(startTime)}-${n(endTime)} ${words ? words.map((one) => `${one.text}@${n(one.startTime)}`).join(" ") : text}`);
	};
	// The first clip, of 6 s, twice as fast. The second stands where it did until the gap is closed, and "every day here" stays one caption.
	assert.deepEqual(at([{ from: 0, to: 6, start: 0, end: 3 }]), ["one 0-2.5 We@0 bake@1 bread@2", "two 2.5-9 every@2.5 day@6 here@8"]);
	// Half as fast: the first word starts where the clip does, and stays there.
	assert.deepEqual(at([{ from: 0, to: 6, start: 0, end: 12 }, { from: 6, to: 12, start: 12, end: 18 }]), ["one 0-10 We@0 bake@4 bread@8", "two 10-15 every@10 day@12 here@14"]);
	// The two change places: one caption that runs over both is two now, with the words of each.
	assert.deepEqual(at([{ from: 0, to: 6, start: 6, end: 12 }, { from: 6, to: 12, start: 0, end: 6 }]), ["new-1 0-3 day@0 here@2", "one 6-11 We@6 bake@8 bread@10", "two 11-12 every@11"]);
	// Another clip is put between them.
	assert.deepEqual(at([{ from: 6, to: 12, start: 12, end: 18 }, { from: 12, to: 18, start: 6, end: 12 }]), ["one 0-5 We@0 bake@2 bread@4", "two 5-6 every@5", "new-1 12-15 day@12 here@14"]);
	// A copy says it again, and what is gone takes its words along.
	assert.deepEqual(at([{ from: 0, to: 6, start: 0, end: 6 }, { from: 0, to: 6, start: 20, end: 26 }]), ["one 0-5 We@0 bake@2 bread@4", "two 5-9 every@5 day@6 here@8", "new-1 20-25 We@20 bake@22 bread@24", "new-2 25-26 every@25"]);
	assert.deepEqual(at([{ from: 0, to: 6 }]), ["two 6-9 day@6 here@8"]);
	assert.deepEqual(at([]), at([{ from: 30, to: 40, start: 0, end: 5 }]), "what is in no part stays");
	assert.deepEqual(captionsAtParts(SAID, [], () => ""), SAID);
	// Without the times of its words it is where the middle of it is, and only as long as that part lasts.
	const plain: Subtitle[] = [{ id: "srt", text: "Hello there", startTime: 4, endTime: 7 }];
	assert.deepEqual(at([{ from: 0, to: 6, start: 0, end: 3 }], plain), ["srt 2-3 Hello there"]);
	assert.deepEqual(at([{ from: 0, to: 5 }], plain), ["srt 4-7 Hello there"]);
	// Written without spaces, it is divided without any.
	const kana: Subtitle = { ...caption("ja", [word("毎日", 5), word("パンを", 6), word("焼く", 7)]), text: "毎日パンを焼く" };
	assert.deepEqual(captionsAtParts([kana], [{ from: 0, to: 6 }], () => "").map(({ text }) => text), ["パンを焼く"]);

	const call = (args: Record<string, unknown>) => defaultMcpRelayHandlers.editor_captions_io({ op: "retime", ...args }, () => {}) as Promise<Record<string, unknown>>;
	const store = () => useProjectStore.getState();
	const { project } = store();
	const style = { color: "#ffcc00" } as never;
	useProjectStore.setState({ project: { ...project, timeline: { ...project.timeline, subtitles: SAID.map((one) => ({ ...one, style, captionGroupId: "block" })) } } });
	const was = store().project.timeline.subtitles;
	assert.deepEqual(await call({ parts: [{ from: 0, to: 6, start: 6, end: 12 }, { from: 6, to: 12, start: 0, end: 6 }] }), { ok: true, op: "retime", cueCount: 3, changed: true });
	const now = store().project.timeline.subtitles;
	assert.deepEqual(now.map(({ text }) => text), ["day here", "We bake bread", "every"]);
	assert.ok(now.every((one) => one.style === style && one.captionGroupId === "block"), "a part of one looks like the whole");
	assert.equal(new Set(now.map(({ id }) => id)).size, 3);
	commitPendingClipHistory();
	await store().undo();
	assert.deepEqual(store().project.timeline.subtitles, was, "one step to take back");
	await store().redo();
	assert.deepEqual(store().project.timeline.subtitles, now);
	assert.deepEqual(await call({ parts: [{ from: 0, to: 6, start: 0, end: 6 }] }), { ok: true, op: "retime", cueCount: 3, changed: false });
	for (const parts of [undefined, [], [{ from: 3, to: 1 }], [{ from: 0, to: 3, start: 2 }], [{ from: 0, to: 3, start: 2, end: 2 }]]) await assert.rejects(call({ parts }), /retime needs parts/);
	useProjectStore.setState({ project });
}

console.log("caption-retime.test.ts: all assertions passed");
