/**
 * Checking and tidying an edit that came from a template source before it
 * becomes someone's template (lib/template/sources/instantiate.ts) or is taken
 * into a pack (lib/template/packs.ts).
 *
 * An edit from a source is data someone else wrote. It is given back as a deep
 * copy holding only what a template is made of (`timeline`, `output`,
 * `merge`), with:
 *  - text backgrounds in the template format's shape (lib/template/normalize.ts);
 *  - no saved undo history (another person's steps are not the new owner's);
 *  - no `callback` or `disk`: a template from a source may not name an
 *    address ShotStack would call when it renders;
 *  - in strict mode (packs): every address https and on a public host, no
 *    scripts, frames or event handlers in markup. The site's own rows are
 *    only refused a `javascript:` or `file:` address.
 *
 * Pure and browser-safe. Tested in test/template-packs.test.ts and
 * test/template-sources.test.ts.
 */

import { EXT_HARD_LIMIT_BYTES, OPENREEL_EXT_MERGE_KEY, TEMPLATE_BODY_LIMIT_BYTES } from "../../editor/extensions";
import { toTextBackground } from "../normalize";

export interface NormalizeEditOptions {
	/**
	 * Packs: every address must be `https://` and unknown top-level fields are
	 * refused. Without it (the site's own built-in rows) site-relative paths
	 * are let through and unknown top-level fields are dropped.
	 */
	strict?: boolean;
	/** Largest serialised edit. Defaults to the template save limit. */
	maxBytes?: number;
}

export type NormalizeEditResult = { ok: true; edit: Record<string, unknown> } | { ok: false; errors: string[] };

const EDIT_HISTORY_KEY = "EDIT_HISTORY";
const EDIT_KEYS = new Set(["timeline", "output", "merge"]);
/** Dropped without a word in either mode: they never belong to a template from a source. */
const EDIT_KEYS_DROPPED = new Set(["callback", "disk"]);
const TEXT_BG_TYPES = new Set(["text", "rich-text", "caption", "rich-caption"]);
const MAX_ERRORS = 20;
const MAX_DEPTH = 64;
const MAX_TRACKS = 200;
const MAX_CLIPS = 5_000;

/** What a person reads, never fetched: not checked as an address. */
const TEXT_KEYS = new Set(["text", "name", "title", "label", "description", "alt", "find", "content", "caption", "words", "word"]);
/** Markup: every address inside it is checked. */
const MARKUP_KEYS = new Set(["html", "css", "svg", "markup"]);
/** Always an address (or markup, for an SVG asset's `src`). */
const URL_KEYS = new Set(["src", "url", "href", "poster", "thumbnail", "thumbnailUrl", "modelSrc", "audioUrl", "videoUrl", "imageUrl", "fontUrl"]);

const PLACEHOLDER = /^\{\{\s*[^{}]+\s*\}\}$/;
const SCHEME = /^([a-z][a-z0-9+.-]*):/i;
/** Schemes that are an address with or without `//` after them. */
const NON_FETCH_SCHEMES = /^(?:data|blob|javascript|vbscript|file|filesystem|about|https?|ftp|wss?):/i;
const MARKUP_REF = /(?:\b(?:src|href|xlink:href|poster|srcset|action|formaction)\s*=\s*["']?\s*|url\(\s*["']?\s*|@import\s+["']\s*)([^"'\s)>]+)/gi;
const MARKUP_ACTIVE = /<\s*(?:script|iframe|object|embed|foreignObject)\b|\bon[a-z]+\s*=|javascript:/i;

function isObj(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

/** Loopback, link-local and private-network hosts: never an address in a template from a source. */
function isPrivateHost(hostname: string): boolean {
	const h = hostname.toLowerCase().replace(/^\[|\]$/g, "");
	if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".local") || h.endsWith(".internal")) return true;
	if (h === "::1" || h === "::" || /^f[cd][0-9a-f]{2}:/.test(h) || /^fe80:/.test(h) || h.startsWith("::ffff:")) return true;
	if (/^(?:0|10|127)\./.test(h) || /^169\.254\./.test(h) || /^192\.168\./.test(h) || /^172\.(?:1[6-9]|2\d|3[01])\./.test(h)) return true;
	// A bare number or a hex / octal form is an IPv4 address written another way.
	if (/^(?:0x[0-9a-f]+|\d+)$/i.test(h)) return true;
	return false;
}

/** Why an `https://` address is refused, or null. */
export function httpsUrlRefusal(value: string): string | null {
	let url: URL;
	try {
		url = new URL(value);
	} catch {
		return "is not an address";
	}
	if (url.protocol !== "https:") return "must be an https:// address";
	if (url.username || url.password) return "must not carry a user name or password";
	if (!url.hostname || isPrivateHost(url.hostname)) return "must not be on a private host";
	return null;
}

class Checker {
	readonly errors: string[] = [];
	constructor(readonly strict: boolean) {}

	fail(path: string, why: string): void {
		if (this.errors.length < MAX_ERRORS) this.errors.push(`${path}: ${why}`);
	}

	/** One address: a whole value, or one found inside markup. */
	address(path: string, raw: string, mustBeAddress: boolean): void {
		if (PLACEHOLDER.test(raw.trim())) return;
		// A browser drops tabs, line breaks and leading spaces from an address before reading its scheme.
		// biome-ignore lint/suspicious/noControlCharactersInRegex: they are what is being dropped
		const value = raw.replace(/[\u0000-\u0020]+/g, "");
		if (!value) return;
		// A fragment or an in-document reference names nothing outside.
		if (value.startsWith("#")) return;
		if (value.startsWith("//")) {
			if (this.strict) this.fail(path, "must be an https:// address");
			return;
		}
		const scheme = SCHEME.exec(value)?.[1]?.toLowerCase();
		const absolute = !!scheme && (value.slice(scheme.length + 1).startsWith("//") || NON_FETCH_SCHEMES.test(value));
		if (absolute) {
			// The site's own rows are the site's to write: only what no template may hold is refused there.
			if (!this.strict) {
				if (/^(?:javascript|vbscript|file|filesystem)$/.test(scheme ?? "")) this.fail(path, `must not be a ${scheme}: address`);
				return;
			}
			if (scheme !== "https") {
				this.fail(path, `must be an https:// address (found ${scheme}:)`);
				return;
			}
			const refusal = value.toLowerCase().startsWith("https://") ? httpsUrlRefusal(value) : "must be an https:// address";
			if (refusal) this.fail(path, refusal);
			return;
		}
		// Not absolute: a site-relative path. A pack is not the site's, so it has none.
		if (mustBeAddress && this.strict) this.fail(path, "must be an https:// address");
	}

	markup(path: string, value: string): void {
		if (this.strict && MARKUP_ACTIVE.test(value)) this.fail(path, "must not hold scripts, frames or event handlers");
		for (const match of value.matchAll(MARKUP_REF)) this.address(path, match[1], true);
	}

	string(path: string, key: string, value: string): void {
		if (TEXT_KEYS.has(key)) return;
		const trimmed = value.trimStart();
		if (MARKUP_KEYS.has(key) || trimmed.startsWith("<")) {
			this.markup(path, value);
			return;
		}
		this.address(path, value, URL_KEYS.has(key));
	}

	walk(path: string, key: string, value: unknown, depth: number): void {
		if (this.errors.length >= MAX_ERRORS) return;
		if (depth > MAX_DEPTH) {
			this.fail(path, "is nested too deeply");
			return;
		}
		if (typeof value === "string") {
			this.string(path, key, value);
			return;
		}
		if (Array.isArray(value)) {
			// The items of a list are what its key says they are.
			for (let i = 0; i < value.length; i++) this.walk(`${path}.${i}`, key, value[i], depth + 1);
			return;
		}
		if (isObj(value)) {
			for (const [k, v] of Object.entries(value)) {
				if (k === "__proto__" || k === "constructor" || k === "prototype") {
					this.fail(`${path}.${k}`, "is not a field a template may have");
					continue;
				}
				this.walk(`${path}.${k}`, k, v, depth + 1);
			}
		}
	}
}

function byteLength(text: string): number {
	return new TextEncoder().encode(text).length;
}

/**
 * A deep copy of `input` as a template's edit, or why it is not one. The
 * input is never changed.
 */
export function normalizeSourceEdit(input: unknown, opts: NormalizeEditOptions = {}): NormalizeEditResult {
	const strict = opts.strict === true;
	const maxBytes = opts.maxBytes ?? TEMPLATE_BODY_LIMIT_BYTES;
	if (!isObj(input)) return { ok: false, errors: ["edit: must be an object"] };

	let json: string;
	try {
		json = JSON.stringify(input);
	} catch {
		return { ok: false, errors: ["edit: must be plain JSON"] };
	}
	if (byteLength(json) > maxBytes) return { ok: false, errors: [`edit: is larger than ${Math.floor(maxBytes / 1000)} KB`] };
	// The copy is plain JSON: no getters, no shared references, no prototypes.
	const source = JSON.parse(json) as Record<string, unknown>;

	const check = new Checker(strict);
	const edit: Record<string, unknown> = {};
	for (const key of Object.keys(source)) {
		if (EDIT_KEYS.has(key)) edit[key] = source[key];
		else if (EDIT_KEYS_DROPPED.has(key)) {
			if (strict) check.fail(`edit.${key}`, "is not allowed in a template from a source");
		} else if (strict) check.fail(`edit.${key}`, "is not a field of a template");
	}

	// ── timeline ──
	const timeline = edit.timeline;
	if (!isObj(timeline)) {
		check.fail("edit.timeline", "is required");
	} else {
		const tracks = timeline.tracks;
		if (!Array.isArray(tracks)) check.fail("edit.timeline.tracks", "must be a list");
		else {
			if (tracks.length > MAX_TRACKS) check.fail("edit.timeline.tracks", `has more than ${MAX_TRACKS} rows`);
			let clipCount = 0;
			tracks.forEach((track, t) => {
				if (!isObj(track) || !Array.isArray(track.clips)) return check.fail(`edit.timeline.tracks.${t}.clips`, "must be a list");
				track.clips.forEach((clip, c) => {
					clipCount++;
					const at = `edit.timeline.tracks.${t}.clips.${c}`;
					if (!isObj(clip)) return check.fail(at, "must be an object");
					if (!isObj(clip.asset)) return check.fail(`${at}.asset`, "is required");
					const asset = clip.asset;
					if (typeof asset.type !== "string" || !asset.type) check.fail(`${at}.asset.type`, "is required");
					else if (TEXT_BG_TYPES.has(asset.type.toLowerCase()) && typeof asset.background === "string") {
						const background = toTextBackground(asset.background);
						if (background) asset.background = background;
						else delete asset.background;
					}
				});
			});
			if (clipCount > MAX_CLIPS) check.fail("edit.timeline.tracks", `has more than ${MAX_CLIPS} clips`);
		}
		check.walk("edit.timeline", "timeline", timeline, 0);
	}

	// ── output ──
	if (edit.output !== undefined) {
		if (!isObj(edit.output)) check.fail("edit.output", "must be an object");
		else {
			// Where a render is sent is the renderer's choice, never the template's.
			delete edit.output.destinations;
			check.walk("edit.output", "output", edit.output, 0);
		}
	}

	// ── merge ──
	if (edit.merge !== undefined) {
		if (!Array.isArray(edit.merge)) check.fail("edit.merge", "must be a list");
		else {
			const merge: Record<string, unknown>[] = [];
			const seen = new Set<string>();
			edit.merge.forEach((entry, i) => {
				const at = `edit.merge.${i}`;
				if (!isObj(entry) || typeof entry.find !== "string" || !entry.find) return check.fail(`${at}.find`, "is required");
				const find = entry.find;
				if (find.trim().toUpperCase() === EDIT_HISTORY_KEY) return;
				if (seen.has(find)) return check.fail(`${at}.find`, `${find} is given twice`);
				seen.add(find);
				const raw = entry.replace;
				const replace = typeof raw === "string" ? raw : typeof raw === "number" || typeof raw === "boolean" ? String(raw) : null;
				if (replace === null) return check.fail(`${at}.replace`, "must be text");
				if (find.includes(OPENREEL_EXT_MERGE_KEY)) {
					if (byteLength(replace) > EXT_HARD_LIMIT_BYTES) return check.fail(`${at}.replace`, "the editor's own data is too large");
					let ext: unknown;
					try {
						ext = JSON.parse(replace || "{}");
					} catch {
						return check.fail(`${at}.replace`, "the editor's own data is not JSON");
					}
					if (!isObj(ext)) return check.fail(`${at}.replace`, "the editor's own data must be an object");
					check.walk(`${at}.replace`, "ext", ext, 0);
				} else {
					// A value may be put into any field, an address among them.
					const trimmed = replace.trimStart();
					if (trimmed.startsWith("<")) check.markup(`${at}.replace`, replace);
					else if (!(trimmed.startsWith("[") || trimmed.startsWith("{"))) check.address(`${at}.replace`, replace, false);
					else {
						try {
							check.walk(`${at}.replace`, "merge", JSON.parse(replace), 0);
						} catch {
							/* text that only looks like JSON */
						}
					}
				}
				merge.push({ ...entry, find, replace });
			});
			edit.merge = merge;
		}
	}

	if (check.errors.length) return { ok: false, errors: check.errors };
	return { ok: true, edit };
}
