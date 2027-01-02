/**
 * How the editor's page writes to an AI that works in the same browser (page-tools.ts).
 *
 * Such an AI reads an answer through its own script tool, and that tool has limits. Claude in Chrome's, measured
 * 2026-12-31: a text is cut at 1,000 characters, a list at 100 entries and an object five levels down; a text with
 * "=" and ";" in it is withheld as cookie data, one that is nothing but 20 letters and digits or more as encoded data,
 * and a field called sessionId for its name. So everything here is short lines in short lists, with ids inside them.
 *
 * Pure: no page, no store, no request.
 */

import type { AgentTool } from "./protocol";

/** Under the 1,000 characters and the 100 entries that come through. */
export const TEXT_MAX = 900;
export const LIST_MAX = 90;

interface FieldSpec {
	type?: string | string[];
	description?: string;
	enum?: unknown[];
	anyOf?: FieldSpec[];
	items?: FieldSpec;
	properties?: Record<string, FieldSpec>;
	required?: string[];
	minimum?: number;
	maximum?: number;
}

/** One tab is one editor: the id that tells several apart is no use here, and its name is withheld. */
const LEFT_OUT: ReadonlySet<string> = new Set(["sessionId"]);

/** Words of ours with nothing in them that reads as a cookie. */
export function plain(text: string): string {
	return text.includes("=") && /[;&]/.test(text) ? text.replace(/;/g, ",").replace(/\s*&\s*/g, " and ") : text;
}

function cut(text: string, max: number): string {
	if (text.length <= max) return text;
	const room = text.slice(0, max - 1);
	return `${room.slice(0, Math.max(room.lastIndexOf(" "), max / 2)).replace(/[\s,;:.(—-]+$/, "")}…`;
}

/** Words for an AI elsewhere: a guide of the MCP server, which a page cannot reach, and the warning that the editor has to be open. */
const ELSEWHERE = /action-editor:\/\/|^DO NOT CALL unless the user already has the app open/;

/** The sentences of a description that are of use in the editor's own tab. */
function sentences(text: string): string[] {
	return text.split(/(?<=[.!?])\s+(?=["'`A-Z(])/).filter((s) => s.trim() && !ELSEWHERE.test(s));
}

/** As many whole sentences of a description as `max` characters hold. */
export function shortDescription(text: string, max: number): string {
	let out = "";
	for (const sentence of sentences(text)) {
		const longer = out ? `${out} ${sentence}` : sentence;
		if (longer.length > max) break;
		out = longer;
	}
	return out || cut(text, max);
}

/** Long words in pieces that come through whole. */
export function pieces(text: string, max = TEXT_MAX): string[] {
	const out: string[] = [];
	let rest = text;
	while (rest.length > max) {
		const room = rest.slice(0, max);
		const at = Math.max(room.lastIndexOf("\n"), room.lastIndexOf(" "));
		const end = at > max / 2 ? at : max;
		out.push(rest.slice(0, end).trimEnd());
		rest = rest.slice(end).trimStart();
	}
	if (rest) out.push(rest);
	return out;
}

/** "editor_set_text: Restyle an EXISTING text clip: change its wording and every typography property." */
export function toolLine(tool: Pick<AgentTool, "name" | "description">): string {
	return `${tool.name}: ${plain(cut(sentences(tool.description)[0] ?? "", 170))}`;
}

const wordsOf = (text: string): string[] => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((w) => w.length > 1);

/** The same word, or the beginning of one: "caption" finds "captions", "red" does not find "reduce". */
const sameWord = (looked: string, there: string): boolean => there === looked || (there.startsWith(looked) && (looked.length > 3 || there === `${looked}s`));

/** The tools whose name, description or fields have the words that were looked for, best first. All of them without any. */
export function toolsNamed<T extends Pick<AgentTool, "name" | "description"> & { inputSchema?: AgentTool["inputSchema"] }>(tools: readonly T[], search = ""): T[] {
	const looked = [...new Set(wordsOf(search))];
	if (!looked.length) return [...tools];
	const found = tools.map((tool) => {
		const places: Array<[number, string[]]> = [
			[6, wordsOf(tool.name)],
			[3, wordsOf(sentences(tool.description)[0] ?? "")],
			[2, wordsOf(tool.description)],
			[1, wordsOf(JSON.stringify(tool.inputSchema?.properties ?? {}))],
		];
		return { tool, hits: looked.map((w) => places.find(([, words]) => words.some((there) => sameWord(w, there)))?.[0] ?? 0) };
	});
	// A word that most tools have, such as "the", tells little.
	const weight = looked.map((_, i) => Math.log((1 + tools.length) / (1 + found.filter((f) => f.hits[i]).length)) + 0.01);
	return found
		.map(({ tool, hits }) => ({ tool, score: hits.reduce((sum, hit, i) => sum + hit * weight[i], 0) }))
		.filter((t) => t.score > 0)
		.sort((a, b) => b.score - a.score)
		.map((t) => t.tool);
}

/** What a field takes, in words: "text", "number 0 to 1", "left | center | right", "list of { match, color }". */
function takes(spec: FieldSpec | undefined, inside = false): string {
	if (!spec) return "any value";
	if (spec.enum?.length) return `${spec.enum.slice(0, 40).join(" | ")}${spec.enum.length > 40 ? " | …" : ""}`;
	if (spec.anyOf?.length) return [...new Set(spec.anyOf.map((one) => takes(one, inside)))].join(" or ");
	const kinds = Array.isArray(spec.type) ? spec.type : [spec.type ?? (spec.properties ? "object" : "any value")];
	return kinds
		.map((kind) => {
			if (kind === "string") return "text";
			if (kind === "boolean") return "true or false";
			if (kind === "array") return `list of ${takes(spec.items, true)}`;
			if (kind === "object") return objectFields(spec, inside);
			if (kind !== "number" && kind !== "integer") return kind;
			const whole = kind === "integer" ? "whole number" : "number";
			if (spec.minimum !== undefined && spec.maximum !== undefined) return `${whole} ${spec.minimum} to ${spec.maximum}`;
			return spec.minimum !== undefined ? `${whole} from ${spec.minimum}` : spec.maximum !== undefined ? `${whole} up to ${spec.maximum}` : whole;
		})
		.join(" or ");
}

function objectFields(spec: FieldSpec, inside: boolean): string {
	const names = Object.entries(spec.properties ?? {});
	if (!names.length) return "object";
	const required = new Set(spec.required ?? []);
	return `{ ${names.map(([name, one]) => `${name}${required.has(name) ? "*" : ""}${inside || !one.properties ? "" : ` ${objectFields(one, true)}`}`).join(", ")} }`;
}

/** A tool's own words and one line for each of its fields, the ones it cannot do without first. */
export function toolFields(tool: Pick<AgentTool, "name" | "description" | "inputSchema">): { tool: string; about: string[]; fields: string[] } {
	const required = new Set(tool.inputSchema.required ?? []);
	const fields = Object.entries((tool.inputSchema.properties ?? {}) as Record<string, FieldSpec>).filter(([name]) => !LEFT_OUT.has(name));
	return {
		tool: tool.name,
		about: pieces(plain(sentences(tool.description).join(" "))),
		fields: [...fields.filter(([name]) => required.has(name)), ...fields.filter(([name]) => !required.has(name))].slice(0, LIST_MAX).map(([name, spec]) => {
			const words = spec?.description ? `: ${sentences(spec.description).join(" ")}` : "";
			return plain(cut(`${name}${required.has(name) ? " (needed)" : ""} ${takes(spec)}${words}`, TEXT_MAX));
		}),
	};
}

/** Fields the tool needs and was not given, and given ones it does not have: a tool does nothing with those and says nothing. */
export function fieldsAmiss(tool: Pick<AgentTool, "inputSchema">, args: Record<string, unknown>): { missing: string[]; unknown: string[] } {
	const known = tool.inputSchema.properties;
	return {
		missing: (tool.inputSchema.required ?? []).filter((name) => args[name] === undefined || args[name] === null || args[name] === ""),
		unknown: known && Object.keys(known).length ? Object.keys(args).filter((name) => !(name in known)) : [],
	};
}

/** A nested value in a few words: "color #ffffff, fontSize 48". */
function inWords(value: unknown, depth = 0): string {
	if (value === null || typeof value !== "object") return typeof value === "string" ? value : String(value);
	if (Array.isArray(value)) {
		if (!value.length) return "none";
		if (depth > 2) return `${value.length} of them`;
		return value.map((one) => (one !== null && typeof one === "object" ? `(${inWords(one, depth + 1)})` : inWords(one))).join(", ");
	}
	const fields = Object.entries(value).filter(([name, one]) => one !== undefined && !LEFT_OUT.has(name));
	return fields.map(([name, one]) => `${name} ${one !== null && typeof one === "object" ? `(${inWords(one, depth + 1)})` : inWords(one)}`).join(", ");
}

const PICTURE = /^data:image\//;

/**
 * A tool's result as it can be read: short texts, short lists, and `levels` of fields inside fields before the rest is
 * told in words. A picture cannot come through; the page shows the video instead (look).
 */
export function forPage(value: unknown, levels = 2): unknown {
	if (typeof value === "string") {
		if (PICTURE.test(value)) return "(a picture, which cannot be read here: use look(seconds) and a screenshot)";
		if (value.startsWith("data:") || value.startsWith("blob:")) return "(a file in this tab)";
		return value.length <= TEXT_MAX ? value : pieces(value).slice(0, LIST_MAX);
	}
	if (value === null || typeof value !== "object") return typeof value === "bigint" ? String(value) : value;
	if (levels <= 0) return cut(inWords(value), TEXT_MAX);
	if (Array.isArray(value)) {
		const shown = value.slice(0, LIST_MAX).map((one) => forPage(one, levels - 1));
		return value.length > LIST_MAX ? [...shown, `and ${value.length - LIST_MAX} more`] : shown;
	}
	return Object.fromEntries(
		Object.entries(value)
			.filter(([name, one]) => one !== undefined && !LEFT_OUT.has(name))
			.slice(0, LIST_MAX)
			.map(([name, one]) => [name, forPage(one, levels - 1)]),
	);
}

/** What editor_state answers, as far as it is told here. */
export interface StateOfVideo {
	name?: string;
	width?: number;
	height?: number;
	duration?: number;
	unsavedEdits?: boolean;
	shownRow?: { index?: number; label?: string };
	tracks?: Array<{ id: string; type: string; hidden?: boolean; clips?: Array<{ id: string; kind: string; start: number; duration: number; text?: string; mergeKey?: string | null }> }>;
}

const seconds = (n: number) => String(Math.round(n * 100) / 100);

/** More captions than this on a row are told as one line. */
const CAPTIONS_SHOWN = 6;

/** One clip, or an empty track, as it is told. */
export interface VideoLine {
	id: string;
	line: string;
	/** The same without the number of its track, which changes for every clip when a track is added in front. */
	same: string;
	track: string;
	caption: boolean;
	empty: boolean;
}

/** What the lines tell of the clips beside what `editor_state` answers, by the clip's id. */
export interface ToldOfClips {
	/** The name of its file. */
	files?: ReadonlyMap<string, string>;
	/** Its size, colour, place, volume and movements, under the names the tools take them by. */
	looks?: ReadonlyMap<string, Record<string, string | number>>;
}

/** Every clip of the open video, from the front track to the back one. */
export function everyLine(state: StateOfVideo, { files, looks }: ToldOfClips = {}): VideoLine[] {
	return (state.tracks ?? []).flatMap((track, index): VideoLine[] => {
		const kind = `(${track.type}${track.hidden ? ", hidden" : ""}) ${track.id}`;
		const line = (id: string, words: string, end: string, more: Partial<VideoLine> = {}): VideoLine => ({
			id,
			line: `${words} track ${index + 1} ${kind}${end}`,
			same: `${words} ${kind}${end}`,
			track: `track ${index + 1} ${kind}`,
			caption: false,
			empty: false,
			...more,
		});
		const own = track.clips ?? [];
		if (!own.length) return [line(track.id, "nothing on", "", { empty: true })];
		return own.map((clip) => {
			const file = files?.get(clip.id);
			const words = clip.text ? ` "${clip.text}"` : file ? ` ${file}` : "";
			const look = Object.entries(looks?.get(clip.id) ?? {}).map(([name, value]) => ` ${name} ${value},`).join("");
			return line(clip.id, `${clip.id}: ${clip.kind}${words}, ${seconds(clip.start)} to ${seconds(clip.start + clip.duration)} s,${look}`, clip.mergeKey ? `, filled by ${clip.mergeKey}` : "", { caption: clip.kind === "caption" });
		});
	});
}

/** As many lines as come through, and how many more there are. Of many captions on a track only the first two. */
export function shortLines(lines: readonly VideoLine[]): string[] {
	const captions = new Map<string, VideoLine[]>();
	for (const one of lines) if (one.caption) captions.set(one.track, [...(captions.get(one.track) ?? []), one]);
	const out = lines.flatMap((one) => {
		const beside = one.caption ? (captions.get(one.track) ?? []) : [];
		if (beside.length <= CAPTIONS_SHOWN) return [one.line];
		const at = beside.indexOf(one);
		return at < 2 ? [one.line] : at === 2 ? [`and ${beside.length - 2} more captions on ${one.track}`] : [];
	});
	return out.length > LIST_MAX ? [...out.slice(0, LIST_MAX), `and ${out.length - LIST_MAX} more`] : out;
}

/** The open video in lines: what it is, then each track from the front to the back with its clips. */
export function videoLines(state: StateOfVideo, more?: ToldOfClips): { about: string; clips: string[] } {
	const { index, label } = state.shownRow ?? {};
	const row = state.shownRow ? ` It is shown with ${index ? `row ${index}` : "a row"} of its table${label ? `, "${label}"` : ""} (editor_preview_merge_row).` : "";
	return {
		about: `${state.name || "Untitled"}, ${state.width ?? 0} x ${state.height ?? 0}, ${seconds(state.duration ?? 0)} s long${state.unsavedEdits ? ", with edits that are not saved" : ""}.${row} Track 1 is in front.`,
		clips: shortLines(everyLine(state, more)),
	};
}

/** What is different on the timeline after some steps: new or changed lines, and the ids of clips that are gone. */
export function videoChanges(before: readonly VideoLine[], after: readonly VideoLine[]): { now: string[]; gone: string[] } {
	const was = new Map(before.map((one) => [one.id, one.same]));
	const left = new Set(after.map(({ id }) => id));
	const gone = before.filter((one) => !one.empty && !left.has(one.id)).map(({ id }) => id);
	return {
		now: shortLines(after.filter((one) => was.get(one.id) !== one.same)),
		gone: gone.length > LIST_MAX ? [...gone.slice(0, LIST_MAX), `and ${gone.length - LIST_MAX} more`] : gone,
	};
}

/** All tools, by the first word of their names: in one list, more than a hundred would be cut short. */
export function toolsByArea(tools: ReadonlyArray<Pick<AgentTool, "name" | "description">>): Record<string, string[]> {
	const areas: Record<string, string[]> = {};
	for (const tool of tools) {
		const area = tool.name.split("_")[0];
		const list = areas[area] ?? [];
		areas[list.length < LIST_MAX ? area : `${area} 2`] = [...(list.length < LIST_MAX ? list : (areas[`${area} 2`] ?? [])), toolLine(tool)];
	}
	return areas;
}
