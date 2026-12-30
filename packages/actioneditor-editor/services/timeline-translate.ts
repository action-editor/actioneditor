/**
 * Words that are on the timeline, put into another language where they are. A
 * text keeps its look, place and time; captions are translated a sentence at a
 * time and keep theirs (caption-translate.ts). However many change, one undo
 * takes it back.
 *
 * The clips come by id or by name (title, text, captions, everything), because
 * a small model names the title rather than copy its id.
 */

import type { Subtitle, TextClip } from "@actioneditor/core";
import { isTranslateLang, TRANSLATE_LANGS } from "@/lib/browser-ai/translate-models";
import { browserAiText, pageLanguageName, pageLocale } from "@/lib/i18n/page-text";
import { claudePlan } from "@/lib/llm/backends/claude-plan-backend";
import { detectScriptLang } from "@/lib/speech/script-lang";
import { translateText } from "@/lib/translate/text";
import { commitPendingClipHistory, pushTimelineListEntry, useProjectStore } from "../stores/project-store";
import { translateSubtitles } from "./caption-translate";

export interface TranslatedWords {
	clipId: string;
	kind: "text" | "caption";
	start: number;
	duration: number;
	from: string;
	text: string;
}

export interface TimelineTranslation {
	target: string;
	/** What changed. Empty when the words were in that language already. */
	translated: TranslatedWords[];
}

const TITLE = /^(the )?(main )?(title|heading|headline)$/i;
const TEXTS = /^(the )?(all )?(texts?|titles|headings|words)$/i;
const CAPTIONS = /^(the )?(all )?(captions?|subtitles?)$/i;
const EVERYTHING = /^(everything|all)$/i;
/** A merge field's token: it is filled in later, and is no word of any language. */
const FIELD = /(\{\{[^}]*\}\})/;

/** The one a person calls the title: named so, else the largest of the texts that come first. */
function titleOf(texts: readonly TextClip[]): TextClip | undefined {
	const named = texts.find((t) => /title|headline|heading/i.test(t.mergeKey ?? "") && !/sub_?title/i.test(t.mergeKey ?? ""));
	const first = Math.min(...texts.map((t) => t.startTime));
	const size = (t: TextClip) => (t.style.fontSize || 0) * (t.transform?.scale?.y ?? 1);
	return named ?? texts.filter((t) => t.startTime - first < 0.1).sort((a, b) => size(b) - size(a))[0];
}

/** The texts and captions a list of ids and names stands for. Throws, with what there is, when one of them holds no words. */
function wordsFor(names: readonly string[]): { texts: TextClip[]; cues: Subtitle[] } {
	const s = useProjectStore.getState();
	const { tracks, subtitles } = s.project.timeline;
	const hidden = new Set(tracks.filter((t) => t.hidden).map((t) => t.id));
	const all = s.getAllTextClips().filter((t) => t.text.trim());
	const shown = all.filter((t) => !hidden.has(t.trackId));
	const seen = shown.length ? shown : all;
	const texts = new Set<TextClip>();
	const cues = new Set<Subtitle>();
	for (const raw of names) {
		const name = raw.trim();
		const text = all.find((t) => t.id === name);
		const cue = subtitles.find((c) => c.id === name);
		const track = tracks.find((t) => t.id === name);
		if (text) texts.add(text);
		else if (cue) cues.add(cue);
		else if (track?.type === "captions" || CAPTIONS.test(name)) for (const c of subtitles) cues.add(c);
		else if (track) for (const t of all.filter((c) => c.trackId === track.id)) texts.add(t);
		else if (TITLE.test(name)) {
			const title = titleOf(seen);
			if (title) texts.add(title);
		} else if (TEXTS.test(name)) for (const t of seen) texts.add(t);
		else if (EVERYTHING.test(name)) {
			for (const t of seen) texts.add(t);
			for (const c of subtitles) cues.add(c);
		} else {
			const there = [...seen.slice(0, 12).map((t) => `${t.id} ("${t.text.slice(0, 30)}")`), ...(subtitles.length ? [`captions (${subtitles.length})`] : [])];
			throw new Error(`"${name}" is no text or caption on the timeline.${there.length ? ` There are: ${there.join(", ")}.` : " It has no text and no captions."}`);
		}
	}
	if (!texts.size && !cues.size) throw new Error(`There ${names.some((n) => CAPTIONS.test(n.trim())) ? "are no captions" : "is no text"} on the timeline to translate.`);
	return { texts: [...texts], cues: [...cues].sort((a, b) => a.startTime - b.startTime) };
}

/** What changed, in a sentence for the person who asked, in the page's language. */
export function timelineTranslationNote({ target, translated }: TimelineTranslation): string {
	const language = pageLanguageName(target);
	if (!translated.length) return browserAiText("translate.timelineSame", { language });
	const texts = translated.filter((w) => w.kind === "text");
	const captions = translated.length - texts.length;
	return [
		texts.length === 1 ? browserAiText("translate.timelineOne", { language, text: texts[0].text.replace(/\s+/g, " ") }) : "",
		texts.length > 1 ? browserAiText("translate.timelineTexts", { language, count: texts.length }) : "",
		captions ? browserAiText("translate.timelineCaptions", { language, count: captions }) : "",
	]
		.filter(Boolean)
		.join(" ");
}

export async function translateOnTimeline(opts: {
	clips: readonly string[];
	target: string;
	source?: string;
	signal?: AbortSignal;
	onStatus?: (text: string) => void;
}): Promise<TimelineTranslation> {
	const target = opts.target.split("-")[0].toLowerCase();
	// Claude translates into any language; the models of a browser know these.
	const unknown = [target, opts.source].find((lang) => lang && !isTranslateLang(lang));
	if (unknown && !claudePlan()) {
		throw new Error(browserAiText("translate.unknownLanguage", { language: pageLanguageName(unknown), languages: TRANSLATE_LANGS.map(pageLanguageName).join(", ") }));
	}
	const { texts, cues } = wordsFor(opts.clips);
	const sourceOf = (text: string): string => {
		if (opts.source) return opts.source;
		const own = detectScriptLang(text) || "en";
		if (own !== target) return own;
		// A title is too short to tell its language by, and an unclear one counts as English. Asked for in
		// English all the same, it is in the language of the project's other words, or else of the page.
		const s = useProjectStore.getState();
		const written = [...s.getAllTextClips(), ...s.project.timeline.subtitles].map((t) => t.text).join(" ");
		return [detectScriptLang(written), pageLocale()].find((lang) => lang && lang !== target) ?? own;
	};
	const say = async (text: string): Promise<string> => {
		const source = sourceOf(text);
		let out = "";
		for (const part of text.split(FIELD)) {
			if (FIELD.test(part) || !/\p{L}/u.test(part)) {
				out += part;
				continue;
			}
			const [, before, words, after] = /^(\s*)([\s\S]*?)(\s*)$/.exec(part) ?? ["", "", part, ""];
			out += `${before}${(await translateText({ text: words, source, target, signal: opts.signal, onStatus: opts.onStatus })).text}${after}`;
		}
		return out;
	};

	// Everything is translated before the first word changes: a model that fails leaves the timeline as it was.
	const newTexts: Array<{ clip: TextClip; text: string }> = [];
	for (const clip of texts) {
		const text = (await say(clip.text)).trim();
		if (text && text !== clip.text) newTexts.push({ clip, text });
	}
	const newCues = cues.length ? await translateSubtitles(cues, target, { signal: opts.signal, onStatus: opts.onStatus }) : [];
	opts.signal?.throwIfAborted();

	const s = () => useProjectStore.getState();
	const before = s().project.timeline.subtitles;
	if (!cues.every((c) => before.includes(c))) throw new Error("The captions changed while they were being translated. Ask for it again.");
	const translated: TranslatedWords[] = [];
	// What changed before is a step of its own.
	commitPendingClipHistory();
	s().actionHistory.beginGroup("Translate");
	try {
		for (const { clip, text } of newTexts) {
			// Written over or deleted while the translation ran: the person's own change stays.
			if (s().getTextClip(clip.id)?.text !== clip.text) continue;
			s().updateTextContent(clip.id, text);
			translated.push({ clipId: clip.id, kind: "text", start: clip.startTime, duration: clip.duration, from: clip.text, text });
		}
		const was = new Map(cues.map((c) => [c.id, c]));
		const now = new Map(newCues.map((c) => [c.id, c]));
		if (newCues.some((c) => c !== was.get(c.id))) {
			// A cue whose words went into its neighbours is gone (caption-translate.ts).
			const subtitles = before.flatMap((c) => (was.has(c.id) ? (now.get(c.id) ?? []) : c));
			useProjectStore.setState((state) => ({ project: { ...state.project, timeline: { ...state.project.timeline, subtitles }, modifiedAt: Date.now() } }));
			pushTimelineListEntry("subtitles", before);
			for (const c of newCues) {
				translated.push({ clipId: c.id, kind: "caption", start: c.startTime, duration: c.endTime - c.startTime, from: was.get(c.id)?.text ?? "", text: c.text });
			}
		}
		commitPendingClipHistory();
	} finally {
		s().actionHistory.endGroup();
	}
	return { target, translated };
}
