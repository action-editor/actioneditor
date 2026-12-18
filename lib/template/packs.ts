/**
 * PLUGGABLE SEAM: template packs (index: docs/PLUGGABLE-SEAMS.md)
 *
 * Template packs: a set of templates as one JSON file, data only
 * (no code, no files beside it).
 *
 * What plugs in: a pack, sent to a site as data. Who may send one is the
 * site's `pluginSubmissions` setting (lib/site/settings.ts), always with an
 * account; the site's owner always may, and approves or rejects what others
 * send (./sources/pack-store.ts, /api/site/template-packs). No code change.
 *
 * To add one: POST the file to /api/site/template-packs. Its id is
 * `owner.name` (`isTemplatePackId`), its version `1.2.3`, and it must pass
 * `parseTemplatePack` below. Approved packs are offered by the `pack`
 * template source (./sources/pack.ts).
 *
 * Keep in step, when the format changes: TEMPLATE_PACK_VERSION and the field
 * lists in `parseTemplatePack`, the checks in
 * supabase/schema.sql (id, version, 5 MB),
 * `TemplateVariable` and the type lists in ./sources/types.ts, and
 * test/template-packs.test.ts.
 *
 * Do not: read a pack's JSON anywhere but through `parseTemplatePack`, or
 * let a field through that it does not check.
 *
 * Not pluggable yet: a pack holds templates only (no fonts, files or code).
 * A template in it with a plugin's clip kind is accepted and marked
 * (`requires`), and renders only where that plugin runs. No MCP tool sends
 * or reviews a pack. The `template_packs` migration is in the repository but
 * is not applied to a database until the owner says so; until then a site
 * offers no packs, without an error (`offeredTemplatePacks`).
 *
 * Who reads the approved packs: the `pack` template source, and through it
 * everything that reads the sources (./sources/index.ts lists them): the
 * /api/template-sources routes, the MCP tools `template_sources_list` and
 * `template_from_source`, and "From template packs" in the editor's template
 * menu.
 *
 * Tests: test/template-packs.test.ts, test/template-sources.test.ts,
 * test/template-source-catalog.test.ts.
 *
 *   {
 *     "packVersion": 1,
 *     "id": "owner.name",
 *     "name": "…", "author": "…", "version": "1.0.0",
 *     "templates": [
 *       { "id": "…", "name": "…", "thumbnail": "https://… or data:image/…",
 *         "ratios": ["9:16"], "outputType": "video",
 *         "variables": [{ "id", "label", "type", "mergeField", "default"? }],
 *         "edit": { …ShotStack-format edit… } }
 *     ]
 *   }
 *
 * {@link parseTemplatePack} is the only way in. It is strict: a field it does
 * not know is refused, every edit goes through the source-edit check
 * (./sources/edit.ts: https addresses only, no callbacks, no scripts in
 * markup), and the sizes are capped. What it returns is a fresh copy holding
 * only what was checked.
 *
 * Installed packs are rows of `template_packs`, reviewed by the site's owner
 * before anyone is offered them (./sources/pack-store.ts).
 *
 * Pure and browser-safe. Tested in test/template-packs.test.ts.
 */

import { type TemplateRequirements, templateRequirements } from "./requires";
import { RATIO } from "./sources/describe";
import { httpsUrlRefusal, normalizeSourceEdit } from "./sources/edit";
import {
	TEMPLATE_OUTPUT_TYPES,
	TEMPLATE_VARIABLE_TYPES,
	type TemplateOutputType,
	type TemplateVariable,
	type TemplateVariableType,
} from "./sources/types";

export const TEMPLATE_PACK_VERSION = 1;
export const TEMPLATE_PACK_LIMITS = {
	/** The whole file. */
	maxBytes: 5 * 1024 * 1024,
	maxTemplates: 100,
	/** A `data:` thumbnail, as written in the file. */
	maxThumbnailDataBytes: 200 * 1024,
	maxThumbnailUrlLength: 2048,
	maxNameLength: 80,
	maxRatios: 8,
	maxVariables: 50,
	maxVariableDefaultLength: 2000,
	maxErrors: 25,
} as const;

export interface TemplatePackTemplate {
	id: string;
	name: string;
	thumbnail: string | null;
	ratios: string[];
	outputType: TemplateOutputType;
	variables: TemplateVariable[];
	edit: Record<string, unknown>;
	/** Worked out here from the edit, never read from the file. */
	requires: TemplateRequirements;
}

export interface TemplatePack {
	packVersion: 1;
	id: string;
	name: string;
	author: string;
	version: string;
	templates: TemplatePackTemplate[];
}

export type ParseTemplatePackResult = { ok: true; pack: TemplatePack; bytes: number } | { ok: false; errors: string[] };

const PACK_ID_PART = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const TEMPLATE_ID = /^[a-z0-9](?:[a-z0-9_-]{0,62}[a-z0-9])?$/;
const VARIABLE_ID = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const MERGE_FIELD = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const SEMVER = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})$/;
const HEX_COLOR = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;
/** Raster pictures only: an SVG can carry script and outside references. */
const THUMBNAIL_DATA = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/]+={0,2}$/;
// Control characters and the marks that reorder text: none belongs in a name.
// biome-ignore lint/suspicious/noControlCharactersInRegex: they are what is being refused
const UNPRINTABLE = /[\u0000-\u001f\u007f‪-‮⁦-⁩]/;

const PACK_KEYS = ["packVersion", "id", "name", "author", "version", "templates"];
const TEMPLATE_KEYS = ["id", "name", "thumbnail", "ratios", "outputType", "variables", "edit"];
const VARIABLE_KEYS = ["id", "label", "type", "mergeField", "default"];

/** Whether a pack id is well formed: `owner.name`, lower case. */
export function isTemplatePackId(value: unknown): value is string {
	if (typeof value !== "string" || value.length > 64) return false;
	const parts = value.split(".");
	return parts.length === 2 && parts.every((part) => PACK_ID_PART.test(part));
}

export function isTemplatePackVersion(value: unknown): value is string {
	return typeof value === "string" && SEMVER.test(value);
}

/** -1, 0 or 1: which of two pack versions is the newer. */
export function compareTemplatePackVersions(a: string, b: string): number {
	const pa = a.split(".").map(Number);
	const pb = b.split(".").map(Number);
	for (let i = 0; i < 3; i++) {
		const d = (pa[i] || 0) - (pb[i] || 0);
		if (d !== 0) return d < 0 ? -1 : 1;
	}
	return 0;
}

function isObj(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function byteLength(text: string): number {
	return new TextEncoder().encode(text).length;
}

class Errors {
	readonly list: string[] = [];
	add(path: string, why: string): void {
		if (this.list.length < TEMPLATE_PACK_LIMITS.maxErrors) this.list.push(`${path}: ${why}`);
	}
	unknownKeys(path: string, value: Record<string, unknown>, known: readonly string[]): void {
		for (const key of Object.keys(value)) {
			if (!known.includes(key)) this.add(`${path}.${key}`, "is not a field of a template pack");
		}
	}
	/** A short line of text a person reads. */
	text(path: string, value: unknown, max: number = TEMPLATE_PACK_LIMITS.maxNameLength): string {
		if (typeof value !== "string" || !value.trim()) {
			this.add(path, "is required");
			return "";
		}
		const text = value.trim();
		if (text.length > max) this.add(path, `is longer than ${max} characters`);
		else if (UNPRINTABLE.test(text)) this.add(path, "must be plain text on one line");
		return text;
	}
}

function parseThumbnail(errors: Errors, path: string, value: unknown): string | null {
	if (value === undefined || value === null) return null;
	if (typeof value !== "string" || !value) {
		errors.add(path, "must be an https:// address or a data: picture");
		return null;
	}
	if (value.startsWith("data:")) {
		if (byteLength(value) > TEMPLATE_PACK_LIMITS.maxThumbnailDataBytes) errors.add(path, `a data: picture may be ${TEMPLATE_PACK_LIMITS.maxThumbnailDataBytes / 1024} KB at most`);
		else if (!THUMBNAIL_DATA.test(value)) errors.add(path, "a data: picture must be a base64 PNG, JPEG, WebP or GIF");
		return value;
	}
	if (value.length > TEMPLATE_PACK_LIMITS.maxThumbnailUrlLength) {
		errors.add(path, "the address is too long");
		return null;
	}
	const refusal = httpsUrlRefusal(value);
	if (refusal) errors.add(path, refusal);
	return value;
}

function parseRatios(errors: Errors, path: string, value: unknown): string[] {
	if (!Array.isArray(value) || value.length === 0) {
		errors.add(path, 'must list at least one shape, such as "9:16"');
		return [];
	}
	if (value.length > TEMPLATE_PACK_LIMITS.maxRatios) errors.add(path, `lists more than ${TEMPLATE_PACK_LIMITS.maxRatios} shapes`);
	const out: string[] = [];
	value.slice(0, TEMPLATE_PACK_LIMITS.maxRatios).forEach((ratio, i) => {
		if (typeof ratio !== "string" || !RATIO.test(ratio)) return errors.add(`${path}.${i}`, 'must be a shape such as "9:16"');
		if (out.includes(ratio)) return errors.add(`${path}.${i}`, `${ratio} is given twice`);
		out.push(ratio);
	});
	return out;
}

/** Why a value does not suit a variable of this type, or null. Also used when a person fills one in. */
export function variableValueRefusal(type: TemplateVariableType, value: string): string | null {
	if (value.length > TEMPLATE_PACK_LIMITS.maxVariableDefaultLength) return `is longer than ${TEMPLATE_PACK_LIMITS.maxVariableDefaultLength} characters`;
	if (value === "") return null;
	switch (type) {
		case "color":
			return HEX_COLOR.test(value) ? null : "must be a colour such as #1a2b3c";
		case "number":
			return value.trim() !== "" && Number.isFinite(Number(value)) ? null : "must be a number";
		case "image":
		case "video":
		case "audio":
		case "url":
			return httpsUrlRefusal(value);
		default:
			return null;
	}
}

/** A merge field the app keeps for itself: never a variable's. */
export function isReservedMergeField(field: string): boolean {
	const upper = field.toUpperCase();
	return upper.startsWith("__") || upper === "EDIT_HISTORY" || upper.startsWith("CAPTION_SRT_");
}

function parseVariables(errors: Errors, path: string, value: unknown): TemplateVariable[] {
	if (!Array.isArray(value)) {
		errors.add(path, "must be a list (it may be empty)");
		return [];
	}
	if (value.length > TEMPLATE_PACK_LIMITS.maxVariables) errors.add(path, `lists more than ${TEMPLATE_PACK_LIMITS.maxVariables} values`);
	const out: TemplateVariable[] = [];
	const ids = new Set<string>();
	const fields = new Set<string>();
	value.slice(0, TEMPLATE_PACK_LIMITS.maxVariables).forEach((raw, i) => {
		const at = `${path}.${i}`;
		if (!isObj(raw)) return errors.add(at, "must be an object");
		errors.unknownKeys(at, raw, VARIABLE_KEYS);
		const id = typeof raw.id === "string" && VARIABLE_ID.test(raw.id) ? raw.id : "";
		if (!id) errors.add(`${at}.id`, "must start with a letter and use letters, digits and _ only");
		else if (ids.has(id)) errors.add(`${at}.id`, `${id} is given twice`);
		ids.add(id);
		const mergeField = typeof raw.mergeField === "string" && MERGE_FIELD.test(raw.mergeField) ? raw.mergeField : "";
		if (!mergeField) errors.add(`${at}.mergeField`, "must start with a letter and use letters, digits and _ only");
		else if (isReservedMergeField(mergeField)) errors.add(`${at}.mergeField`, `${mergeField} is kept for the app`);
		else if (fields.has(mergeField)) errors.add(`${at}.mergeField`, `${mergeField} is given twice`);
		fields.add(mergeField);
		const type = (TEMPLATE_VARIABLE_TYPES as readonly unknown[]).includes(raw.type) ? (raw.type as TemplateVariableType) : null;
		if (!type) errors.add(`${at}.type`, `must be one of ${TEMPLATE_VARIABLE_TYPES.join(", ")}`);
		const label = errors.text(`${at}.label`, raw.label);
		const variable: TemplateVariable = { id, label, type: type ?? "text", mergeField };
		if (raw.default !== undefined) {
			if (typeof raw.default !== "string") errors.add(`${at}.default`, "must be text");
			else {
				const refusal = type ? variableValueRefusal(type, raw.default) : null;
				if (refusal) errors.add(`${at}.default`, refusal);
				variable.default = raw.default;
			}
		}
		out.push(variable);
	});
	return out;
}

function parseTemplate(errors: Errors, path: string, raw: unknown, perEditBytes: number): TemplatePackTemplate | null {
	if (!isObj(raw)) {
		errors.add(path, "must be an object");
		return null;
	}
	errors.unknownKeys(path, raw, TEMPLATE_KEYS);
	const id = typeof raw.id === "string" && TEMPLATE_ID.test(raw.id) ? raw.id : "";
	if (!id) errors.add(`${path}.id`, "must be lower-case letters, digits, - and _ (64 at most)");
	const name = errors.text(`${path}.name`, raw.name);
	const thumbnail = parseThumbnail(errors, `${path}.thumbnail`, raw.thumbnail);
	const ratios = parseRatios(errors, `${path}.ratios`, raw.ratios);
	const outputType = (TEMPLATE_OUTPUT_TYPES as readonly unknown[]).includes(raw.outputType) ? (raw.outputType as TemplateOutputType) : null;
	if (!outputType) errors.add(`${path}.outputType`, `must be one of ${TEMPLATE_OUTPUT_TYPES.join(", ")}`);
	const variables = parseVariables(errors, `${path}.variables`, raw.variables);
	const normalized = normalizeSourceEdit(raw.edit, { strict: true, maxBytes: perEditBytes });
	if (!normalized.ok) {
		for (const error of normalized.errors) errors.add(path, error);
		return null;
	}
	return { id, name, thumbnail, ratios, outputType: outputType ?? "video", variables, edit: normalized.edit, requires: templateRequirements(normalized.edit) };
}

/**
 * Read a template pack from its file's text (or from JSON already parsed).
 * Every problem found is listed, up to a limit, each with where it is.
 */
export function parseTemplatePack(json: unknown): ParseTemplatePackResult {
	let raw: unknown = json;
	let bytes: number;
	if (typeof json === "string") {
		bytes = byteLength(json);
		if (bytes > TEMPLATE_PACK_LIMITS.maxBytes) return { ok: false, errors: [`pack: is larger than ${TEMPLATE_PACK_LIMITS.maxBytes / 1024 / 1024} MB`] };
		try {
			raw = JSON.parse(json);
		} catch {
			return { ok: false, errors: ["pack: is not JSON"] };
		}
	} else {
		let text: string | undefined;
		try {
			text = JSON.stringify(json);
		} catch {
			/* not plain JSON */
		}
		if (typeof text !== "string") return { ok: false, errors: ["pack: must be a JSON object"] };
		bytes = byteLength(text);
		if (bytes > TEMPLATE_PACK_LIMITS.maxBytes) return { ok: false, errors: [`pack: is larger than ${TEMPLATE_PACK_LIMITS.maxBytes / 1024 / 1024} MB`] };
	}
	if (!isObj(raw)) return { ok: false, errors: ["pack: must be a JSON object"] };

	const errors = new Errors();
	errors.unknownKeys("pack", raw, PACK_KEYS);
	if (raw.packVersion !== TEMPLATE_PACK_VERSION) errors.add("pack.packVersion", `must be ${TEMPLATE_PACK_VERSION}`);
	if (!isTemplatePackId(raw.id)) errors.add("pack.id", 'must be "owner.name" in lower-case letters, digits and -');
	const name = errors.text("pack.name", raw.name);
	const author = errors.text("pack.author", raw.author);
	if (!isTemplatePackVersion(raw.version)) errors.add("pack.version", 'must be a version such as "1.0.0"');

	const templates: TemplatePackTemplate[] = [];
	if (!Array.isArray(raw.templates) || raw.templates.length === 0) {
		errors.add("pack.templates", "must list at least one template");
	} else if (raw.templates.length > TEMPLATE_PACK_LIMITS.maxTemplates) {
		errors.add("pack.templates", `lists more than ${TEMPLATE_PACK_LIMITS.maxTemplates} templates`);
	} else {
		const ids = new Set<string>();
		raw.templates.forEach((item, i) => {
			if (errors.list.length >= TEMPLATE_PACK_LIMITS.maxErrors) return;
			const at = `pack.templates.${i}`;
			const template = parseTemplate(errors, at, item, TEMPLATE_PACK_LIMITS.maxBytes);
			if (!template) return;
			if (template.id && ids.has(template.id)) errors.add(`${at}.id`, `${template.id} is given twice`);
			ids.add(template.id);
			templates.push(template);
		});
	}

	if (errors.list.length) return { ok: false, errors: errors.list };
	return {
		ok: true,
		bytes,
		pack: { packVersion: TEMPLATE_PACK_VERSION, id: raw.id as string, name, author, version: raw.version as string, templates },
	};
}

/** A pack as its file would hold it again: the checked fields, without what was worked out. */
export function serializeTemplatePack(pack: TemplatePack): string {
	return JSON.stringify({
		packVersion: pack.packVersion,
		id: pack.id,
		name: pack.name,
		author: pack.author,
		version: pack.version,
		templates: pack.templates.map(({ requires: _requires, thumbnail, ...rest }) => ({ ...rest, ...(thumbnail ? { thumbnail } : {}) })),
	});
}
