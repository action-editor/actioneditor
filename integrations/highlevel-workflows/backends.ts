/**
 * Where a workflow action's work runs.
 *
 * The agency, or one location, connects its own backends on the HighLevel
 * settings page. An action that needs a kind of work runs it only on a backend
 * of that scope (W2), whatever the plan. What no AI key of the scope's writes,
 * the open models on its machine do. On this site's own machines and AI a step
 * runs only when it says so itself, as a paid run (paid.ts). A scope that
 * connects its own Action Editor site gets every action forwarded there whole
 * (W6).
 *
 * Pure: no I/O. The store is backend-store.ts.
 */

import { siteName } from "@/lib/site/name";
import { wantsTranscript } from "./logic";

/** The kinds of work an action can need. */
export const WORK_KINDS = ["writing", "voice", "render", "media"] as const;
export type WorkKind = (typeof WORK_KINDS)[number];

export const BACKEND_PROVIDERS = ["anthropic", "openai", "gemini", "huggingface", "clore", "salad", "site"] as const;
export type BackendProvider = (typeof BACKEND_PROVIDERS)[number];

export function isBackendProvider(v: unknown): v is BackendProvider {
	return typeof v === "string" && (BACKEND_PROVIDERS as readonly string[]).includes(v);
}

/** Which providers can take each kind, in the order they are tried. A machine writes too, where no AI key does (writtenByMachine). */
export const KIND_PROVIDERS: Readonly<Record<WorkKind, readonly BackendProvider[]>> = {
	writing: ["anthropic", "openai", "gemini"],
	voice: ["huggingface", "clore", "salad"],
	render: ["huggingface", "clore", "salad"],
	media: ["huggingface", "clore", "salad"],
};

/** The providers that are machines: what a machine needs of this site (own-cloud.ts missingForMachines) goes for these alone. */
export const MACHINE_PROVIDERS: readonly BackendProvider[] = KIND_PROVIDERS.render;

/**
 * The provider/kind pairs a workflow can run on in this build. A connected
 * backend of a pair not listed here is kept and shown, but its runs are
 * refused rather than sent anywhere else (stages 2–4 fill this in).
 */
export const RUNNABLE: ReadonlySet<`${BackendProvider}:${WorkKind}`> = new Set([
	// Stage 2: captions, clip ideas and translation on the scope's own AI key.
	"anthropic:writing",
	"openai:writing",
	"gemini:writing",
	// Stage 3: voice, renders and transcription on the scope's own Hugging Face worker Space.
	"huggingface:voice",
	"huggingface:render",
	// Stage 3 part 2: AI images and video, from that Space on our studio Space with the scope's Hugging Face sign-in.
	"huggingface:media",
	// Stage 4: voice, renders and transcription on the scope's own Clore or SaladCloud machines.
	"clore:voice",
	"clore:render",
	"salad:voice",
	"salad:render",
	// Stage 4 part 2: AI images and video on the scope's own ComfyUI machines (upkeep holds them until our
	// media image can be pulled, and fails the step saying so).
	"clore:media",
	"salad:media",
] as const);

export const KIND_LABEL: Readonly<Record<WorkKind, string>> = {
	writing: "writing (an AI key)",
	voice: "voice and narration",
	render: "rendering and transcribing",
	media: "AI images and video",
};

/** Tools that do no heavy work: reads and writes on this site, posting through the account's own connections. */
const NO_WORK_TOOLS: ReadonlySet<string> = new Set([
	"check_status",
	"queue_list",
	"queue_approve",
	"queue_reject",
	"queue_schedule",
	"queue_auto_schedule",
	"queue_post_now",
	"queue_add_video",
	"queue_add_post",
	"queue_delete",
	"queue_reorder",
	"queue_set_social_meta",
	"queue_get_social_meta",
	// Not `publish`: it runs QC and writes social copy with our models (a saved publish call is refused).
	"template_list",
	"template_get",
	"pipeline_list",
	"pipeline_get",
	"folder_browse",
	"source_add_from_url",
	"social_accounts_list",
	"calendar_get_week",
	// Builds scenes from the slides it is given and writes template rows: no model is called.
	"slide_plan",
]);

const TOOL_KINDS: Readonly<Record<WorkKind, readonly string[]>> = {
	writing: ["generate_social_meta", "clip_generate_ideas", "translate"],
	voice: ["ai_preview_voice", "narrate", "editor_add_voiceover"],
	render: [
		"template_render_video",
		"template_render_image",
		"template_render_gif",
		"template_render_audio",
		"source_transcribe",
		"generate_run",
		"video_from_clips",
		"generate_videos_from_clips",
		"generate_videos_from_csv",
		"editor_export_video",
		"editor_export_audio",
	],
	// The ones the Space's page sends to our studio Space (mcp-editor-ops/own-machine.ts runToolOnMachine). The other
	// AI media tools (editor_ai_image, editor_ai_scene, editor_upscale_video, pipeline_generate_ai_content,
	// talking_scene, editor_interview) start work elsewhere first: a workflow cannot run them yet (null).
	media: ["editor_generate_image", "editor_compose_image", "editor_animate_image", "editor_animate_scene"],
};

/**
 * Tools that start many jobs of their own (a pipeline run, videos from clips or a
 * CSV): renders, writing and AI media, none of which would carry the step's
 * backend. They need every kind, and stay refused until those inner jobs follow
 * the step's backend too (W2: never our machines).
 */
const FAN_OUT_TOOLS: ReadonlySet<string> = new Set(["generate_run", "video_from_clips", "generate_videos_from_clips", "generate_videos_from_csv"]);

/**
 * Writing that runs whole in an editor page (many prompts over minutes, each answered by the scope's
 * AI key, or by the open model on that machine): the page is on the scope's own editor machine, the one
 * its renders use. Never one of this site's boxes, so these need a machine with a key too. A Hugging Face
 * CPU Basic Space is enough (their account needs PRO for it; the hardware is then free).
 */
const WRITING_IN_A_PAGE: ReadonlySet<string> = new Set(["generate_social_meta", "clip_generate_ideas"]);

/** The kinds a tool needs: [] for no heavy work, null for a tool a workflow cannot run yet. */
export function toolKinds(tool: string): WorkKind[] | null {
	if (NO_WORK_TOOLS.has(tool)) return [];
	if (FAN_OUT_TOOLS.has(tool)) return ["render", "writing", "media"];
	if (WRITING_IN_A_PAGE.has(tool)) return ["writing", "render"];
	for (const kind of WORK_KINDS) if (TOOL_KINDS[kind].includes(tool)) return [kind];
	return null;
}

/** What an action needs before it starts (O2: every kind, checked up front). */
export interface ActionNeeds {
	kinds: WorkKind[];
	/** Set when the action cannot run from a workflow at all; the reason says why. */
	refused?: string;
	/** Set when the action will run from a workflow but not in this build: Limit reached, nothing runs. */
	notYet?: string;
}

const FAN_OUT_NOT_YET =
	"Workflow runs on your backend for pipelines and videos made from clips or a CSV are not available yet: they start jobs of their own that would not follow your backend. Nothing was run.";

/**
 * The kinds of work an action needs. `savedTool` is the tool of the saved call
 * that run_saved_call names (null when there is no such call).
 */
export function actionNeeds(key: string, data: Record<string, unknown>, savedTool?: string | null): ActionNeeds {
	switch (key) {
		case "account_status":
		case "review_video":
		case "post_video":
			return { kinds: [] };
		case "write_social_copy":
			return { kinds: toolKinds("generate_social_meta") ?? ["writing", "render"] };
		case "generate_clip_ideas":
			return { kinds: toolKinds("clip_generate_ideas") ?? ["writing", "render"] };
		case "translate":
			// Answered here, on the server, through the scope's key. Without one it is a job of its machine's (writtenByMachine).
			return { kinds: ["writing"] };
		case "narrate":
			return { kinds: ["voice"] };
		case "render_template":
			return { kinds: ["render"] };
		case "generate_pipeline_videos":
			return { kinds: toolKinds("generate_run") ?? ["render"], notYet: FAN_OUT_NOT_YET };
		case "add_source":
			return { kinds: wantsTranscript(data) ? ["render"] : [] };
		case "run_saved_call": {
			if (!savedTool) return { kinds: [] };
			const kinds = toolKinds(savedTool);
			if (!kinds) return { kinds: [], refused: `A saved call to ${savedTool} cannot run from a workflow yet.` };
			return FAN_OUT_TOOLS.has(savedTool) ? { kinds, notYet: FAN_OUT_NOT_YET } : { kinds };
		}
		default:
			return { kinds: [] };
	}
}

/** One connected backend, as the handler needs it (no secret). */
export interface BackendRow {
	scope: "company" | "location";
	provider: BackendProvider;
	status: "ok" | "unchecked" | "needs_reconnect";
	/** A named key's id and name; absent for the scope's default connection. */
	keyId?: string;
	keyName?: string | null;
	/** Why its machines cannot work for this site now, whoever's they are: a step that would use them is refused with it. */
	wait?: string | null;
}

/** What tells which connection applies: of a stored row, or of one as the settings page shows it. */
type ScopedBackend = Pick<BackendRow, "scope" | "provider" | "status"> & { keyId?: string | null };

/** The providers a scope may keep named keys for, beside its default one. */
export const NAMED_KEY_PROVIDERS: readonly BackendProvider[] = ["anthropic", "openai", "gemini", "huggingface"];
export const KEY_NAME_MAX = 40;
export const KEY_ID_RE = /^[a-z0-9]{10}$/;

/**
 * The backends that apply to one location (W1): for each provider, the
 * location's own row when it has one, otherwise the agency's. A named key
 * is never among them: it is used only by a step that chose it.
 */
export function effectiveBackends<T extends ScopedBackend>(rows: readonly T[]): T[] {
	const out = new Map<BackendProvider, T>();
	for (const r of rows) {
		if (r.keyId) continue;
		const had = out.get(r.provider);
		if (!had || (had.scope === "company" && r.scope === "location")) out.set(r.provider, r);
	}
	return [...out.values()];
}

/** The Action Editor site every action is forwarded to, when the scope connected one (rows after payerRows). */
export function forwardingSite<T extends ScopedBackend>(rows: readonly T[]): T | null {
	return effectiveBackends(rows).find((r) => r.provider === "site" && r.status !== "needs_reconnect") ?? null;
}

/**
 * Who pays for a location's workflow runs, as its agency set it: the agency ("agency": the location
 * may run on the agency's backends, as well as its own) or the sub-account ("location": only the
 * backends the location connected itself; the agency's are never used for it).
 */
export type Payer = "agency" | "location";

export function isPayer(v: unknown): v is Payer {
	return v === "agency" || v === "location";
}

/** The rows a location's runs may use under its payer rule. */
export function payerRows<T extends { scope: "company" | "location" }>(rows: readonly T[], payer: Payer): T[] {
	return payer === "location" ? rows.filter((r) => r.scope === "location") : [...rows];
}

/**
 * One backend a workflow step names: whose it is, which provider and, for a named key, which one.
 * Never the scope's id: it is read against the calling location, so a key id works only where it was made.
 */
export type BackendChoice = { scope: "company" | "location"; provider: BackendProvider; keyId?: string; keyName?: string | null };

/** A step's field value for a backend: `location:<provider>`, `company:<provider>`, or with a named key `<scope>:<provider>:<key id>`. */
export function choiceValue(c: BackendChoice): string {
	return `${c.scope}:${c.provider}${c.keyId ? `:${c.keyId}` : ""}`;
}

/** Whether a row is the very one a choice names. */
export function isChosenRow(r: BackendRow, c: BackendChoice): boolean {
	return r.scope === c.scope && r.provider === c.provider && (r.keyId ?? "") === (c.keyId ?? "");
}

/** What a step's field holds: the value itself, or the choice it was picked from. */
function chosenValue(v: unknown): string {
	const raw = v && typeof v === "object" ? (v as { value?: unknown }).value : v;
	return typeof raw === "string" ? raw.trim() : "";
}

/** What a step's AI key field holds for no key at all, whatever is connected: the open models on the machine it runs on write it. */
export const OWN_MODELS_CHOICE = "own";

export function isOwnModelsChoice(v: unknown): boolean {
	return chosenValue(v).toLowerCase() === OWN_MODELS_CHOICE;
}

/**
 * A step's choice of backend: null for Automatic (empty, absent or "auto", as in a workflow saved
 * before the field existed), "invalid" for anything else that does not name one.
 */
export function parseBackendChoice(v: unknown): BackendChoice | null | "invalid" {
	const raw = chosenValue(v);
	if (!raw || raw.toLowerCase() === "auto") return null;
	const [scope, provider, keyId, ...rest] = raw.split(":");
	if (rest.length || (scope !== "company" && scope !== "location") || !isBackendProvider(provider) || provider === "site") return "invalid";
	if (keyId === undefined) return { scope, provider };
	if (!KEY_ID_RE.test(keyId) || !NAMED_KEY_PROVIDERS.includes(provider)) return "invalid";
	return { scope, provider, keyId };
}

/** What a step chose: the AI key that writes, and the machines that do voice, renders and AI media. */
export interface StepChoice {
	key?: BackendChoice | null;
	machine?: BackendChoice | null;
	/** No AI key writes it (keyWrites): the open models on the machine it runs on do. */
	ownModels?: boolean;
}

/** Whether an AI key of theirs writes a step: the one it names or, on Automatic, this location's own or its agency's. */
export function keyWrites(aiKey: unknown, rows: readonly BackendRow[], runnable: ReadonlySet<string> = RUNNABLE): boolean {
	if (isOwnModelsChoice(aiKey)) return false;
	if (parseBackendChoice(aiKey) !== null) return true;
	return effectiveBackends(rows).some((r) => r.status !== "needs_reconnect" && KIND_PROVIDERS.writing.includes(r.provider) && runnable.has(`${r.provider}:writing`));
}

/** The work a step needs when no AI key writes: that is work for the machine then, with its open models, where it renders too. */
export function writtenByMachine(kinds: readonly WorkKind[]): WorkKind[] {
	return [...new Set(kinds.map((kind) => (kind === "writing" ? "render" : kind)))];
}

const WHOSE: Readonly<Record<"company" | "location", string>> = { company: "The agency's", location: "This location's" };
export const PROVIDER_NAME: Readonly<Record<BackendProvider, string>> = {
	anthropic: "Claude",
	openai: "OpenAI",
	gemini: "Gemini",
	huggingface: "Hugging Face",
	clore: "Clore",
	salad: "SaladCloud",
	site: "Action Editor site",
};

/** How a choice reads in a dropdown and in a refusal: "This location's Hugging Face Space", "Client A (this location's Hugging Face Space)". */
export function choiceLabel(c: BackendChoice, what: "key" | "machine" | "bucket"): string {
	const noun =
		what === "key" ? "key" : what === "bucket" ? "bucket" : c.provider === "huggingface" ? "Space" : "machines";
	const plain = `${WHOSE[c.scope]} ${PROVIDER_NAME[c.provider]} ${noun}`;
	if (!c.keyId) return plain;
	const inside = plain.charAt(0).toLowerCase() + plain.slice(1);
	return c.keyName ? `${c.keyName} (${inside})` : `A named key (${inside})`;
}

/**
 * The backends a step can name for one kind of choice, from the rows its location may use (after
 * payerRows): every connected one that can run in this build, the location's own first. Unlike
 * effectiveBackends, a location's row does not hide the agency's: the step says which.
 */
export function choicesFor(what: "key" | "machine", rows: readonly BackendRow[], runnable: ReadonlySet<string> = RUNNABLE): BackendChoice[] {
	const kinds: WorkKind[] = what === "key" ? ["writing"] : ["render", "voice", "media"];
	const out: BackendChoice[] = [];
	for (const scope of ["location", "company"] as const) {
		for (const r of rows) {
			if (r.scope !== scope || r.status === "needs_reconnect") continue;
			if (!kinds.some((k) => KIND_PROVIDERS[k].includes(r.provider) && runnable.has(`${r.provider}:${k}`))) continue;
			out.push({ scope: r.scope, provider: r.provider, ...(r.keyId ? { keyId: r.keyId, keyName: r.keyName ?? null } : {}) });
		}
	}
	return out;
}

export type KindPick = {
	kind: WorkKind;
	provider: BackendProvider;
	scope: "company" | "location";
	keyId?: string;
	/** Whose connection it is when it is not the calling location's or its agency's: this site's own, for a paid run (paid.ts pickHouse). */
	ownerId?: string;
};

/**
 * The backend each needed kind runs on, or the reason the action cannot run
 * (W2). A backend that needs reconnecting is passed over.
 */
export function pickBackends(
	needs: WorkKind[],
	rows: BackendRow[],
	runnable: ReadonlySet<string> = RUNNABLE,
	/** What the step named. A named backend is used or the step is refused: never another in its place, which could move the cost. */
	choice: StepChoice = {},
): { picks: KindPick[] } | { refusal: string } {
	const usable = effectiveBackends(rows).filter((r) => r.status !== "needs_reconnect");
	const picks: KindPick[] = [];
	const missing: WorkKind[] = [];
	const notYet: WorkKind[] = [];
	const written = choice.ownModels === true && needs.includes("writing");
	/** Nothing but a text, for which an AI key alone would do as well. */
	const textOnly = written && needs.every((kind) => kind === "writing");
	const label = (kind: WorkKind) =>
		written && kind === "render" ? `writing (${textOnly ? "an AI key, or a machine: " : "a machine: "}Hugging Face, Clore or SaladCloud)` : KIND_LABEL[kind];
	for (const kind of written ? writtenByMachine(needs) : needs) {
		const named = kind === "writing" ? choice.key : choice.machine;
		if (named) {
			const what = kind === "writing" ? "key" : "machine";
			const row = rows.find((r) => isChosenRow(r, named));
			if (!row) {
				return { refusal: `${choiceLabel(named, what)}, chosen in this step, is not connected for this location's workflows. Connect it under Workflows in ${siteName()}'s HighLevel settings, or choose another in the step. Nothing was run.` };
			}
			if (row.status === "needs_reconnect") {
				return { refusal: `${choiceLabel({ ...named, keyName: row.keyName }, what)}, chosen in this step, needs connecting again in ${siteName()}'s HighLevel settings. Nothing was run.` };
			}
			if (!KIND_PROVIDERS[kind].includes(named.provider) || !runnable.has(`${named.provider}:${kind}`)) {
				return { refusal: `${choiceLabel({ ...named, keyName: row.keyName }, what)}, chosen in this step, cannot do ${label(kind)}. Choose another in the step. Nothing was run.` };
			}
			if (row.wait) return { refusal: `${row.wait} Nothing was run.` };
			picks.push({ kind, provider: named.provider, scope: named.scope, ...(named.keyId ? { keyId: named.keyId } : {}) });
			continue;
		}
		const connected = KIND_PROVIDERS[kind].filter((p) => usable.some((r) => r.provider === p));
		const pick = connected.find((p) => runnable.has(`${p}:${kind}`));
		const row = pick ? usable.find((r) => r.provider === pick) : undefined;
		if (row?.wait) return { refusal: `${row.wait} Nothing was run.` };
		if (pick && row) picks.push({ kind, provider: pick, scope: row.scope });
		else if (connected.length) notYet.push(kind);
		else missing.push(kind);
	}
	if (missing.length) {
		const wouldDo: readonly WorkKind[] = textOnly ? [...missing, "writing"] : missing;
		const named = wouldDo.some((k) => rows.some((r) => r.keyId && r.status !== "needs_reconnect" && KIND_PROVIDERS[k].includes(r.provider)));
		return {
			refusal: `This needs a backend for ${listOf(missing.map(label))}. Connect one under Workflows in ${siteName()}'s HighLevel settings.${named ? " Named keys are used only by a step that chooses one: choose it in this step instead of Automatic." : ""}`,
		};
	}
	if (notYet.length) {
		return {
			refusal: `Workflow runs on your backend for ${listOf(notYet.map(label))} are not available yet. Nothing was run.`,
		};
	}
	return { picks };
}

function listOf(items: string[]): string {
	if (items.length <= 1) return items[0] ?? "";
	return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`;
}

/** The header a forwarded call carries, so it is never forwarded again. */
export const FORWARDED_HEADER = "x-ae-forwarded";

/**
 * On the answer of a site that sends the contact on itself, which HighLevel holds at the step although it has its answer
 * (resume.ts). A site with older code does that only after a job, and does not say so.
 */
export const SENDS_ON_HEADER = "x-ae-sends-on";
