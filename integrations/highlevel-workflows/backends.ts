/**
 * Where a workflow action's work runs.
 *
 * The agency, or one location, connects its own backends on the HighLevel
 * settings page. An action that needs a kind of work runs it only on a backend
 * of that scope (W2): never on this site's machines, whatever the plan. A
 * scope that connects its own Action Editor site gets every action forwarded
 * there whole (W6).
 *
 * Pure: no I/O. The store is backend-store.ts.
 */

/** The kinds of work an action can need. */
export const WORK_KINDS = ["writing", "voice", "render", "media"] as const;
export type WorkKind = (typeof WORK_KINDS)[number];

export const BACKEND_PROVIDERS = ["anthropic", "openai", "gemini", "huggingface", "clore", "salad", "site"] as const;
export type BackendProvider = (typeof BACKEND_PROVIDERS)[number];

export function isBackendProvider(v: unknown): v is BackendProvider {
	return typeof v === "string" && (BACKEND_PROVIDERS as readonly string[]).includes(v);
}

/** Which providers can take each kind, in the order they are tried. */
export const KIND_PROVIDERS: Readonly<Record<WorkKind, readonly BackendProvider[]>> = {
	writing: ["anthropic", "openai", "gemini"],
	voice: ["huggingface", "clore", "salad"],
	render: ["huggingface", "clore", "salad"],
	media: ["huggingface", "clore", "salad"],
};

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
]);

const TOOL_KINDS: Readonly<Record<WorkKind, readonly string[]>> = {
	writing: ["generate_social_meta", "clip_generate_ideas", "translate", "slide_plan"],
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

/** The kinds a tool needs: [] for no heavy work, null for a tool a workflow cannot run yet. */
export function toolKinds(tool: string): WorkKind[] | null {
	if (NO_WORK_TOOLS.has(tool)) return [];
	if (FAN_OUT_TOOLS.has(tool)) return ["render", "writing", "media"];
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
		case "generate_clip_ideas":
		case "translate":
			return { kinds: ["writing"] };
		case "narrate":
			return { kinds: ["voice"] };
		case "render_template":
			return { kinds: ["render"] };
		case "generate_pipeline_videos":
			return { kinds: toolKinds("generate_run") ?? ["render"], notYet: FAN_OUT_NOT_YET };
		case "add_source":
			return { kinds: wants(data.transcribe) ? ["render"] : [] };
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

function wants(v: unknown): boolean {
	return v === true || v === "true" || v === "yes" || v === "on" || v === "1" || v === 1;
}

/** One connected backend, as the handler needs it (no secret). */
export interface BackendRow {
	scope: "company" | "location";
	provider: BackendProvider;
	status: "ok" | "unchecked" | "needs_reconnect";
}

/**
 * The backends that apply to one location (W1): for each provider, the
 * location's own row when it has one, otherwise the agency's.
 */
export function effectiveBackends(rows: BackendRow[]): BackendRow[] {
	const out = new Map<BackendProvider, BackendRow>();
	for (const r of rows) {
		const had = out.get(r.provider);
		if (!had || (had.scope === "company" && r.scope === "location")) out.set(r.provider, r);
	}
	return [...out.values()];
}

/** The Action Editor site every action is forwarded to, when the scope connected one. */
export function forwardingSite(rows: BackendRow[]): BackendRow | null {
	return effectiveBackends(rows).find((r) => r.provider === "site" && r.status !== "needs_reconnect") ?? null;
}

export type KindPick = { kind: WorkKind; provider: BackendProvider; scope: "company" | "location" };

/**
 * The backend each needed kind runs on, or the reason the action cannot run
 * (W2). A backend that needs reconnecting is passed over.
 */
export function pickBackends(
	needs: WorkKind[],
	rows: BackendRow[],
	runnable: ReadonlySet<string> = RUNNABLE,
): { picks: KindPick[] } | { refusal: string } {
	const usable = effectiveBackends(rows).filter((r) => r.status !== "needs_reconnect");
	const picks: KindPick[] = [];
	const missing: WorkKind[] = [];
	const notYet: WorkKind[] = [];
	for (const kind of needs) {
		const connected = KIND_PROVIDERS[kind].filter((p) => usable.some((r) => r.provider === p));
		const pick = connected.find((p) => runnable.has(`${p}:${kind}`));
		const row = pick ? usable.find((r) => r.provider === pick) : undefined;
		if (pick && row) picks.push({ kind, provider: pick, scope: row.scope });
		else if (connected.length) notYet.push(kind);
		else missing.push(kind);
	}
	if (missing.length) {
		return {
			refusal: `This needs a backend for ${listOf(missing.map((k) => KIND_LABEL[k]))}. Connect one under Workflows in Action Editor's HighLevel settings.`,
		};
	}
	if (notYet.length) {
		return {
			refusal: `Workflow runs on your backend for ${listOf(notYet.map((k) => KIND_LABEL[k]))} are not available yet. Nothing was run.`,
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
