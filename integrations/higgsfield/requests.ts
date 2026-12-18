/**
 * Pure mapping between this app's words and Higgsfield's: a catalogue row as a form, a form's
 * values as the endpoint's JSON body (checked on the way), and Higgsfield's answers as core's.
 *
 * One function, `readInput`, both checks a request and builds its body, so what `validate`
 * accepts is exactly what `submit` sends. No network, no Node.
 */
import type { ExternalOutput, ExternalStatus, ProviderModel, ProviderModelField } from "@/lib/generators/types";
import { END_IMAGE, FRAME_FIELDS, type ModelRow, type Param, START_IMAGE } from "./catalog";
import { httpsUrl, list, num, obj, str } from "./client";

// ── A row as a form ──────────────────────────────────────────────────────────

/** The form keys of a `list` parameter: `image_1` … `image_<max>`. The form draws the first `slots`. */
function slotKeys(param: Extract<Param, { kind: "list" }>, upTo: number): string[] {
	return Array.from({ length: upTo }, (_, i) => `${param.media}_${i + 1}`);
}

function fieldsOfParam(param: Param): ProviderModelField[] {
	const base = { key: param.key, label: param.label, ...(param.help ? { help: param.help } : {}) };
	switch (param.kind) {
		case "text":
			return [
				{
					...base,
					type: param.long ? "textarea" : "text",
					...(param.required ? { required: true } : {}),
					...(param.minLen !== undefined ? { min: param.minLen } : {}),
					...(param.maxLen !== undefined ? { max: param.maxLen } : {}),
				},
			];
		case "choice":
			return [
				{
					...base,
					type: "select",
					options: param.values.map((v) => ({ value: String(v), label: String(v) })),
					...(param.default !== undefined ? { default: String(param.default) } : {}),
				},
			];
		case "number":
			return [
				{
					...base,
					type: "number",
					min: param.min,
					max: param.max,
					...(param.required ? { required: true } : {}),
					...(param.default !== undefined ? { default: param.default } : {}),
				},
			];
		case "flag":
			return [{ ...base, type: "boolean", ...(param.default !== undefined ? { default: param.default } : {}) }];
		case "media":
			return [{ ...base, type: param.media, ...(param.required ? { required: true } : {}) }];
		case "list":
			return slotKeys(param, param.slots).map((key, i) => ({
				key,
				label: param.slots > 1 ? `${param.label} ${i + 1}` : param.label,
				type: param.media,
				...(i < param.min ? { required: true } : {}),
				...(param.help && i === 0 ? { help: param.help } : {}),
			}));
		case "pick":
			return [{ ...base, type: "browse", browseKind: param.browseKind, ...(param.required ? { required: true } : {}) }];
	}
}

/** A catalogue row as the model the generate form draws. */
export function toModel(row: ModelRow): ProviderModel {
	const fields: ProviderModelField[] = [];
	if (row.frames) {
		const names = FRAME_FIELDS[row.frames.scheme];
		fields.push({ key: START_IMAGE, label: "Start image", type: "image", ...(row.frames.startRequired ? { required: true } : {}) });
		if (names.end) fields.push({ key: END_IMAGE, label: "End image", type: "image", help: "Optional: the clip ends on this picture." });
	}
	for (const param of row.params) fields.push(...fieldsOfParam(param));
	// The published price rides in the one line the form shows under a model's name.
	const about = row.price ? `${row.about} Higgsfield's list price: ${row.price}.` : row.about;
	return { id: row.id, label: row.label, output: row.output, about, fields };
}

/** Every key a request for this row may carry. Anything else is refused. */
export function allowedKeys(row: ModelRow): Set<string> {
	const keys = new Set<string>();
	if (row.frames) {
		keys.add(START_IMAGE);
		if (FRAME_FIELDS[row.frames.scheme].end) keys.add(END_IMAGE);
	}
	for (const param of row.params) {
		keys.add(param.key);
		if (param.kind === "list") for (const key of slotKeys(param, param.max)) keys.add(key);
	}
	return keys;
}

// ── A request as a body ──────────────────────────────────────────────────────

/** Where one media address sits in a body: a field, or one entry of a field that is a list (uploads.ts). */
export interface MediaRef {
	key: string;
	index?: number;
}

export type ReadInput = { ok: true; body: Record<string, unknown>; media: MediaRef[] } | { ok: false; say: string };

const absent = (v: unknown): boolean => v === undefined || v === null || (typeof v === "string" && v.trim() === "");

const NOT_AN_ADDRESS = "must be a file from your library or an https address. A file kept only on this computer has to be added to your library first.";

/** One parameter's value from the input: the API value, `undefined` when not given, or a sentence. */
function readParam(param: Exclude<Param, { kind: "list" }>, raw: unknown): { value?: unknown; say?: string } {
	const none = absent(raw);
	switch (param.kind) {
		case "text": {
			if (none) return param.required ? { say: `${param.label} is needed.` } : {};
			if (typeof raw !== "string") return { say: `${param.label} must be text.` };
			const value = raw.trim();
			if (param.minLen !== undefined && value.length < param.minLen) return { say: `${param.label} must be at least ${param.minLen} characters.` };
			if (param.maxLen !== undefined && value.length > param.maxLen) return { say: `${param.label} must be at most ${param.maxLen} characters.` };
			return { value };
		}
		case "choice": {
			if (none) return param.default !== undefined ? { value: param.default } : {};
			const wanted = typeof raw === "string" || typeof raw === "number" ? String(raw).trim() : null;
			const found = wanted === null ? undefined : param.values.find((v) => String(v) === wanted);
			if (found === undefined) return { say: `${param.label} must be one of: ${param.values.join(", ")}.` };
			return { value: found };
		}
		case "number": {
			if (none) return param.default !== undefined ? { value: param.default } : param.required ? { say: `${param.label} is needed.` } : {};
			const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw) : Number.NaN;
			if (!Number.isFinite(n)) return { say: `${param.label} must be a number.` };
			if (param.integer && !Number.isInteger(n)) return { say: `${param.label} must be a whole number.` };
			if (n < param.min || n > param.max) return { say: `${param.label} must be between ${param.min} and ${param.max}.` };
			return { value: n };
		}
		case "flag": {
			if (none) return param.default !== undefined ? { value: param.default } : {};
			if (raw === true || raw === "true") return { value: true };
			if (raw === false || raw === "false") return { value: false };
			return { say: `${param.label} must be on or off.` };
		}
		case "media": {
			if (none) return param.required ? { say: `${param.label} is needed.` } : {};
			const url = httpsUrl(raw);
			return url ? { value: url } : { say: `${param.label} ${NOT_AN_ADDRESS}` };
		}
		case "pick": {
			if (param.shape === "selection") return readSelection(param.label, raw);
			if (none) return param.required ? { say: `${param.label} is needed: choose one from your Higgsfield account.` } : {};
			if (typeof raw !== "string" || raw.trim().length > 200 || /\s/.test(raw.trim())) return { say: `${param.label} is not an id from your Higgsfield account.` };
			return { value: raw.trim() };
		}
	}
}

/**
 * AI Influencer's `selection`: an object of category key → option keys (at most 18 categories).
 * The form's picker gives one entry as "category:option"; a tool may send the object itself.
 */
function readSelection(label: string, raw: unknown): { value?: unknown; say?: string } {
	if (absent(raw)) return {};
	if (typeof raw === "string") {
		const at = raw.indexOf(":");
		const category = raw.slice(0, at).trim();
		const option = raw.slice(at + 1).trim();
		if (at < 1 || !option) return { say: `${label} is not an option from the AI Influencer list.` };
		return { value: { [category]: [option] } };
	}
	if (typeof raw !== "object" || Array.isArray(raw)) return { say: `${label} is not an option from the AI Influencer list.` };
	const entries = Object.entries(raw as Record<string, unknown>);
	if (entries.length > 18) return { say: `${label} can name at most 18 categories.` };
	for (const [, options] of entries) {
		if (!Array.isArray(options) || options.some((o) => typeof o !== "string" || !o)) return { say: `${label} must list option names for each category.` };
	}
	return { value: Object.fromEntries(entries) };
}

/** A `list` parameter from its numbered form keys, or from the API's own array key. */
function readList(param: Extract<Param, { kind: "list" }>, input: Record<string, unknown>, seen: Record<string, unknown>): { value?: string[]; say?: string } {
	const urls: string[] = [];
	const whole = input[param.key];
	if (!absent(whole)) {
		if (!Array.isArray(whole)) return { say: `${param.label} must be a list of addresses.` };
		for (const entry of whole) {
			const url = httpsUrl(entry);
			if (!url) return { say: `${param.label} ${NOT_AN_ADDRESS}` };
			urls.push(url);
		}
	}
	for (const key of slotKeys(param, param.max)) {
		if (absent(input[key])) continue;
		const url = httpsUrl(input[key]);
		if (!url) return { say: `${param.label} ${NOT_AN_ADDRESS}` };
		urls.push(url);
	}
	// Rules name a slot ("image_1"): they hold whichever way the list was given.
	urls.forEach((url, i) => {
		seen[`${param.media}_${i + 1}`] = url;
	});
	if (urls.length < param.min) return { say: param.min === 1 ? `${param.label} is needed.` : `${param.label}: at least ${param.min} are needed.` };
	if (urls.length > param.max) return { say: `${param.label}: at most ${param.max} can be sent.` };
	return urls.length > 0 ? { value: urls } : {};
}

/**
 * Check a request's input against its row and build the endpoint's body. Strict: a key the row
 * does not list is refused, since each Higgsfield endpoint has its own schema. A choice, number
 * or switch left empty is sent with the row's default when it has one (two official pages
 * disagree on some defaults, so the value is always stated).
 */
export function readInput(row: ModelRow, input: unknown): ReadInput {
	if (!input || typeof input !== "object" || Array.isArray(input)) return { ok: false, say: "The settings for this model are missing." };
	const given = input as Record<string, unknown>;
	const allowed = allowedKeys(row);
	for (const key of Object.keys(given)) {
		if (!allowed.has(key)) return { ok: false, say: `${row.label} has no setting called "${key.replace(/[^\w.-]/g, "").slice(0, 60)}".` };
	}

	const body: Record<string, unknown> = {};
	/** Every address in the body that names a file, for the upload of the ones Higgsfield cannot fetch. */
	const media: MediaRef[] = [];
	/** Values by form key, for `onlyWith` and the rules. */
	const seen: Record<string, unknown> = {};

	if (row.frames) {
		const names = FRAME_FIELDS[row.frames.scheme];
		const startGiven = !absent(given[START_IMAGE]);
		const endGiven = !absent(given[END_IMAGE]);
		if (startGiven) {
			const url = httpsUrl(given[START_IMAGE]);
			if (!url) return { ok: false, say: `Start image ${NOT_AN_ADDRESS}` };
			body[names.start] = url;
			media.push({ key: names.start });
			seen[START_IMAGE] = url;
		} else if (row.frames.startRequired) {
			return { ok: false, say: "A start image is needed." };
		}
		if (endGiven && names.end) {
			if (!startGiven) return { ok: false, say: "An end image needs a start image too." };
			const url = httpsUrl(given[END_IMAGE]);
			if (!url) return { ok: false, say: `End image ${NOT_AN_ADDRESS}` };
			body[names.end] = url;
			media.push({ key: names.end });
			seen[END_IMAGE] = url;
		}
	}

	const held: { param: Param; value: unknown }[] = [];
	for (const param of row.params) {
		const read = param.kind === "list" ? readList(param, given, seen) : readParam(param, given[param.key]);
		if (read.say) return { ok: false, say: read.say };
		if (read.value === undefined) continue;
		if (param.kind !== "list") seen[param.key] = read.value;
		held.push({ param, value: read.value });
	}
	for (const { param, value } of held) {
		// A strength with no reference means nothing: it is left out, not refused.
		if (param.onlyWith && seen[param.onlyWith] === undefined) continue;
		body[param.key] = value;
		if (param.kind === "media") media.push({ key: param.key });
		else if (param.kind === "list") for (const index of (value as string[]).keys()) media.push({ key: param.key, index });
	}

	for (const rule of row.rules ?? []) {
		const [key, equals] = rule.when;
		if (seen[key] !== equals) continue;
		const has = seen[rule.need];
		if (has === undefined || (rule.oneOf && !rule.oneOf.includes(has as string | number | boolean))) return { ok: false, say: rule.say };
	}
	for (const need of row.needOne ?? []) {
		if (!need.keys.some((key) => seen[key] !== undefined)) return { ok: false, say: need.say };
	}
	return { ok: true, body, media };
}

// ── Submit ───────────────────────────────────────────────────────────────────

/**
 * Core's webhook address as Higgsfield will take it, or undefined. Higgsfield rejects the whole
 * submit for a webhook that is not https on a public host, so a local address is left off and
 * the job is found by polling instead.
 */
export function webhookFor(webhookUrl: string | undefined): string | undefined {
	const url = httpsUrl(webhookUrl);
	if (!url) return undefined;
	const { hostname, username, password } = new URL(url);
	if (username || password) return undefined;
	if (hostname === "localhost" || hostname.endsWith(".local") || hostname.endsWith(".localhost") || /^[\d.]+$/.test(hostname) || hostname.includes(":")) return undefined;
	return url;
}

/** Core's job id as an `Idempotency-Key` (1 to 255 visible ASCII characters), or undefined when it is not one. */
export function idempotencyKeyFor(key: string | undefined): string | undefined {
	return typeof key === "string" && /^[\x21-\x7e]{1,255}$/.test(key) ? key : undefined;
}

/** The request id from a submit's answer, or undefined. */
export function parseSubmit(json: unknown): string | undefined {
	return str(obj(json).request_id);
}

// ── Status ───────────────────────────────────────────────────────────────────

const MIME_BY_EXT: Record<string, string> = {
	mp4: "video/mp4",
	webm: "video/webm",
	mov: "video/quicktime",
	mp3: "audio/mpeg",
	wav: "audio/wav",
	m4a: "audio/mp4",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	webp: "image/webp",
	gif: "image/gif",
};

/** What a kind of output is when its address does not say. */
const MIME_BY_KIND = { image: "image/jpeg", video: "video/mp4", audio: "audio/mpeg" } as const;

/**
 * A file's mime. The status answer gives only `{url}`, so it is read from the address's
 * extension, else from which list the file came in. A webhook-style `content_type` wins when present.
 */
export function mimeOf(url: string, kind: keyof typeof MIME_BY_KIND, contentType?: string): string {
	const stated = contentType?.split(";")[0].trim().toLowerCase();
	if (stated && /^(image|video|audio)\/[a-z0-9.+-]+$/.test(stated)) return stated;
	let path = "";
	try {
		path = new URL(url).pathname;
	} catch {
		// keep ""
	}
	const ext = /\.([A-Za-z0-9]{2,5})$/.exec(path)?.[1]?.toLowerCase() ?? "";
	return MIME_BY_EXT[ext] ?? MIME_BY_KIND[kind];
}

function sentence(text: string | undefined, fallback: string): string {
	const said = (text ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
	return said || fallback;
}

/**
 * Higgsfield's status answer in core's words. `queued` → queued, `in_progress` → running,
 * `completed` → the files (video, then images, then audio; each address once), `failed`, `nsfw`
 * and `canceled` (one l) as themselves. A status this code does not know is read as still
 * running, so a new in-between state does not fail a job. `prefer` puts the model's own kind first.
 */
export function parseStatus(json: unknown, prefer?: "image" | "video"): ExternalStatus {
	const root = obj(json);
	const status = (str(root.status) ?? "").toLowerCase();
	switch (status) {
		case "queued":
			return { state: "queued" };
		case "completed": {
			const outputs: ExternalOutput[] = [];
			const taken = new Set<string>();
			const take = (entry: unknown, kind: keyof typeof MIME_BY_KIND) => {
				const e = obj(entry);
				const url = httpsUrl(e.url);
				if (!url || taken.has(url)) return;
				taken.add(url);
				outputs.push({ url, mime: mimeOf(url, kind, str(e.content_type)) });
			};
			take(root.video, "video");
			for (const image of list(root.images)) take(image, "image");
			take(root.audio, "audio");
			for (const audio of list(root.audios)) take(audio, "audio");
			if (outputs.length === 0) return { state: "failed", message: "Higgsfield finished but returned no file." };
			if (prefer) outputs.sort((a, b) => Number(b.mime.startsWith(`${prefer}/`)) - Number(a.mime.startsWith(`${prefer}/`)));
			return { state: "completed", outputs };
		}
		case "failed":
			return { state: "failed", message: sentence(str(root.error), "Higgsfield could not make this. Nothing was charged.") };
		case "nsfw":
			return { state: "nsfw", message: "Higgsfield's content check refused this. Nothing was charged." };
		case "canceled":
		case "cancelled":
			return { state: "canceled", message: "Cancelled before it started. Nothing was charged." };
		default:
			return { state: "running" };
	}
}

// ── Estimate ─────────────────────────────────────────────────────────────────

/** `{"usd": "0.094"}` → 0.094 USD. Null when the answer has no readable amount. */
export function parseEstimate(json: unknown): { amount: number; unit: string } | null {
	const usd = obj(json).usd;
	const amount = typeof usd === "string" && usd.trim() ? Number(usd) : num(usd);
	return amount !== undefined && Number.isFinite(amount) && amount >= 0 ? { amount, unit: "USD" } : null;
}
