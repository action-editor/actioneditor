/**
 * The pure half of the AI accounts panel (ProviderAccountsPanel.tsx): a model's form state from
 * its fields, the checks made before submit, the request body, the wait between status reads,
 * and the small text helpers the tiles use.
 *
 * Nothing here knows a vendor: everything is read from `ProviderModelField` and
 * `ProviderBrowseKind` as the server sends them, so a third provider needs no change.
 * No React, no fetch, no browser globals.
 */

import type { ProviderDescriptor, ProviderModel, ProviderModelField } from "@/lib/generators/types";

/** What a field holds while the form is open. Media and browse fields hold a URL or an entry id. */
export type ProviderFormValue = string | number | boolean | null;
export type ProviderFormValues = Record<string, ProviderFormValue>;

/** Field types whose value is a file chosen from the person's library, sent as its public URL. */
export const MEDIA_FIELD_TYPES = ["image", "audio", "video"] as const;
export type MediaFieldType = (typeof MEDIA_FIELD_TYPES)[number];

export function isMediaField(field: Pick<ProviderModelField, "type">): field is { type: MediaFieldType } {
	return (MEDIA_FIELD_TYPES as readonly string[]).includes(field.type);
}

function finite(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value);
}

/** One field's starting value: its default when the type takes it, else empty. */
export function initialFieldValue(field: ProviderModelField): ProviderFormValue {
	const d = field.default;
	switch (field.type) {
		case "boolean":
			return d === true || d === "true";
		case "number": {
			if (finite(d)) return d;
			const parsed = typeof d === "string" && d.trim() ? Number(d) : Number.NaN;
			return Number.isFinite(parsed) ? parsed : null;
		}
		case "select": {
			const options = field.options ?? [];
			const wanted = d === undefined ? "" : String(d);
			if (wanted && options.some((o) => o.value === wanted)) return wanted;
			// A required list with no default opens on its first entry, as a native select shows it.
			return field.required && options.length > 0 ? options[0].value : "";
		}
		case "text":
		case "textarea":
			return typeof d === "string" || typeof d === "number" ? String(d) : "";
		default:
			// image / audio / video / browse: chosen by the person, never preset.
			return typeof d === "string" && d ? d : "";
	}
}

/** The form's starting state for one model. */
export function initialFormValues(fields: readonly ProviderModelField[]): ProviderFormValues {
	const values: ProviderFormValues = {};
	for (const field of fields) values[field.key] = initialFieldValue(field);
	return values;
}

/**
 * Carry what was typed across a model change: a field with the same key and type keeps its
 * value (a prompt survives picking another model); everything else starts from its default.
 */
export function carryFormValues(
	prevFields: readonly ProviderModelField[],
	prev: ProviderFormValues,
	nextFields: readonly ProviderModelField[],
): ProviderFormValues {
	const before = new Map(prevFields.map((f) => [f.key, f]));
	const next = initialFormValues(nextFields);
	for (const field of nextFields) {
		const old = before.get(field.key);
		if (!old || old.type !== field.type || !(field.key in prev)) continue;
		if (field.type === "browse" && old.browseKind !== field.browseKind) continue;
		const value = prev[field.key];
		if (field.type === "select" && !(field.options ?? []).some((o) => o.value === value)) continue;
		if (isEmptyValue(value)) continue;
		next[field.key] = value;
	}
	return next;
}

export function isEmptyValue(value: ProviderFormValue | undefined): boolean {
	return value === null || value === undefined || (typeof value === "string" && value.trim() === "");
}

/** Why a field cannot be sent. The panel words each one; the numbers are for the message. */
export type ProviderFieldIssue =
	| { code: "required" }
	| { code: "number" }
	| { code: "min"; min: number }
	| { code: "max"; max: number }
	| { code: "option" };

/** Check one field. Null when it can be sent. */
export function fieldIssue(field: ProviderModelField, value: ProviderFormValue | undefined): ProviderFieldIssue | null {
	if (field.type === "boolean") return null;
	if (isEmptyValue(value)) return field.required ? { code: "required" } : null;
	if (field.type === "number") {
		const n = typeof value === "number" ? value : Number(value);
		if (!Number.isFinite(n)) return { code: "number" };
		if (finite(field.min) && n < field.min) return { code: "min", min: field.min };
		if (finite(field.max) && n > field.max) return { code: "max", max: field.max };
		return null;
	}
	if (field.type === "select") {
		return (field.options ?? []).some((o) => o.value === value) ? null : { code: "option" };
	}
	if (field.type === "text" || field.type === "textarea") {
		// On text, min and max are lengths.
		const length = String(value).trim().length;
		if (finite(field.min) && length < field.min) return { code: "min", min: field.min };
		if (finite(field.max) && length > field.max) return { code: "max", max: field.max };
	}
	return null;
}

/** Every field that cannot be sent, by key. Empty when the form is ready. */
export function validateForm(
	fields: readonly ProviderModelField[],
	values: ProviderFormValues,
): Record<string, ProviderFieldIssue> {
	const issues: Record<string, ProviderFieldIssue> = {};
	for (const field of fields) {
		const issue = fieldIssue(field, values[field.key]);
		if (issue) issues[field.key] = issue;
	}
	return issues;
}

/**
 * The `input` of a generate request: values by field key, text trimmed, numbers as numbers,
 * and an optional field left empty not sent at all (the vendor's own default then applies).
 * Keys the model does not list are dropped.
 */
export function formInput(fields: readonly ProviderModelField[], values: ProviderFormValues): Record<string, unknown> {
	const input: Record<string, unknown> = {};
	for (const field of fields) {
		const value = values[field.key];
		if (field.type === "boolean") {
			input[field.key] = value === true;
			continue;
		}
		if (isEmptyValue(value)) continue;
		if (field.type === "number") {
			const n = typeof value === "number" ? value : Number(value);
			if (Number.isFinite(n)) input[field.key] = n;
			continue;
		}
		input[field.key] = typeof value === "string" ? value.trim() : value;
	}
	return input;
}

// ── Status reads ─────────────────────────────────────────────────────────────

export interface PollBackoff {
	/** The first wait. */
	baseMs: number;
	/** No wait is longer than this. */
	maxMs: number;
	/** Each wait is the one before times this. */
	factor: number;
}

export const JOB_POLL_BACKOFF: PollBackoff = { baseMs: 3_000, maxMs: 20_000, factor: 1.5 };

/**
 * How long to wait before the next status read. `attempt` counts reads already made for the job
 * (0 before the first); `failures` counts reads in a row that did not answer, which push the
 * wait out twice as fast so a server that is down is not hammered.
 */
export function pollDelayMs(attempt: number, failures = 0, backoff: PollBackoff = JOB_POLL_BACKOFF): number {
	const steps = Math.max(0, Math.floor(attempt)) + 2 * Math.max(0, Math.floor(failures));
	const wait = backoff.baseMs * backoff.factor ** steps;
	return Math.round(Math.min(backoff.maxMs, Math.max(backoff.baseMs, wait)));
}

// ── Words ────────────────────────────────────────────────────────────────────

/**
 * The message key a vendor's field key or browse kind is looked up by: letters and digits only,
 * lower case, so `aspect_ratio`, `aspectRatio` and `aspect-ratio` share one translation.
 * Empty when nothing usable is left (the English label from the data is shown then).
 */
export function labelKey(raw: string): string {
	return String(raw ?? "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "");
}

/** 75 → "1:15", 3725 → "1:02:05". Empty for a length that is missing or not positive. */
export function formatDuration(seconds: number | undefined | null): string {
	if (!finite(seconds) || seconds <= 0) return "";
	const total = Math.round(seconds);
	const h = Math.floor(total / 3600);
	const m = Math.floor((total % 3600) / 60);
	const s = total % 60;
	const two = (n: number) => String(n).padStart(2, "0");
	return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}

/** The small facts shown as chips on a tile: short strings and numbers; `true` shows its name. */
export function metaChips(meta: Record<string, string | number | boolean> | undefined, limit = 4): string[] {
	if (!meta) return [];
	const chips: string[] = [];
	for (const [key, value] of Object.entries(meta)) {
		if (chips.length >= limit) break;
		if (value === false || value === "" || value === null || value === undefined) continue;
		const text = value === true ? key.replace(/[_-]+/g, " ") : String(value);
		if (!text.trim() || text.length > 28) continue;
		chips.push(text.trim());
	}
	return chips;
}

/** Whether a provider offers anything to make (the Generate tab is drawn only then). */
export function providerGenerates(descriptor: Pick<ProviderDescriptor, "capabilities">): boolean {
	return descriptor.capabilities.some((c) => c === "image.generate" || c === "video.generate");
}

/** Models in the order the form lists them: as sent, minus any with no id. */
export function listedModels(models: readonly ProviderModel[] | undefined): ProviderModel[] {
	const seen = new Set<string>();
	const out: ProviderModel[] = [];
	for (const model of models ?? []) {
		if (!model || typeof model.id !== "string" || !model.id || seen.has(model.id)) continue;
		seen.add(model.id);
		out.push({ ...model, fields: Array.isArray(model.fields) ? model.fields : [] });
	}
	return out;
}

/**
 * Whether an entry's `previewUrl` is a clip to play on hover or tap: always in a list of videos,
 * and in a list of pictures when the address or type says it is one (an avatar's preview clip).
 */
export function previewIsVideo(
	item: { previewUrl?: string; mime?: string },
	media: "image" | "video" | "audio" | "none",
): boolean {
	if (!item.previewUrl) return false;
	if (media === "video") return true;
	if (media !== "image") return false;
	return /\.(mp4|webm|mov|m4v)(?:[?#]|$)/i.test(item.previewUrl);
}
