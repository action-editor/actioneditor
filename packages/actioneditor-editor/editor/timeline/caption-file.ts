/**
 * A caption file (.srt or .vtt) dropped on the timeline or picked from the
 * captions track's + menu: its cues, moved later by the drop time (so a file
 * made for a video lines up with that video placed there), written as SRT for
 * the store's import (`importSRT`), which adds them to the captions already
 * there. Pure, so it is tested without a page.
 */

const CAPTION_FILE = /\.(srt|vtt)$/i;

/** What the file picker offers and the drop accepts. */
export const CAPTION_FILE_ACCEPT = ".srt,.vtt,text/vtt,application/x-subrip";

export function isCaptionFileName(name: string): boolean {
	return CAPTION_FILE.test(name);
}

/** `HH:MM:SS,mmm`, `MM:SS.mmm` (VTT may leave out the hours), or null. */
function seconds(stamp: string): number | null {
	const m = /^(?:(\d+):)?(\d{1,2}):(\d{2})[.,](\d{1,3})$/.exec(stamp.trim());
	if (!m) return null;
	const [h, min, s, ms] = [m[1] ? Number(m[1]) : 0, Number(m[2]), Number(m[3]), Number(m[4].padEnd(3, "0"))];
	if (min >= 60 || s >= 60) return null;
	return h * 3600 + min * 60 + s + ms / 1000;
}

function srtStamp(t: number): string {
	const ms = Math.max(0, Math.round(t * 1000));
	const pad = (n: number, w = 2) => String(n).padStart(w, "0");
	return `${pad(Math.floor(ms / 3600000))}:${pad(Math.floor(ms / 60000) % 60)}:${pad(Math.floor(ms / 1000) % 60)},${pad(ms % 1000, 3)}`;
}

const CUE_TIMES = /^\s*(\S+)\s*-->\s*(\S+)/;

export interface CaptionCue {
	start: number;
	end: number;
	text: string;
}

/**
 * The cues of an SRT or WebVTT file. Blocks with no time line (the WEBVTT
 * header, NOTE, STYLE, REGION) are skipped, cue numbers and ids are dropped,
 * and VTT's inline tags (`<v Name>`, `<i>`, timestamps) are taken out.
 */
export function parseCaptionFile(content: string): CaptionCue[] {
	const cues: CaptionCue[] = [];
	const blocks = content.replace(/^﻿/, "").replace(/\r\n?/g, "\n").split(/\n{2,}/);
	for (const block of blocks) {
		const lines = block.split("\n");
		const at = lines.findIndex((line) => CUE_TIMES.test(line));
		if (at < 0) continue;
		const m = CUE_TIMES.exec(lines[at]);
		const start = m ? seconds(m[1]) : null;
		const end = m ? seconds(m[2]) : null;
		if (start === null || end === null || end <= start) continue;
		const text = lines
			.slice(at + 1)
			.map((line) => line.replace(/<[^>]*>/g, "").trim())
			.filter(Boolean)
			.join("\n");
		if (text) cues.push({ start, end, text });
	}
	return cues;
}

/** The cues as SRT, each moved later by `offset` seconds. */
export function cuesToSrt(cues: readonly CaptionCue[], offset = 0): string {
	return cues
		.map((cue, i) => `${i + 1}\n${srtStamp(cue.start + offset)} --> ${srtStamp(cue.end + offset)}\n${cue.text}`)
		.join("\n\n");
}
