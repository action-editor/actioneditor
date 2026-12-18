/**
 * ai-director/session.ts — High-level orchestration for the AI video chat
 * director. Owns one LIVE editor session: it builds the first deck from source
 * (`create_from_source`), applies subsequent chat edits, and finalizes the
 * current live project into Review.
 *
 * The UI ([AiDirectorPanel](../../packages/actioneditor-editor/editor/ai-director/AiDirectorPanel.tsx)
 * inside [AiVideoChatInline]) drives this; it deliberately mirrors the seeding
 * `handleGenerate` already does so the result is identical to the one-shot
 * generator — just interactive.
 */

import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { withGenerationLock } from "../editor/generation-queue";
import { resetRun } from "../render/export-strategy";
import {
	prepareSourceContent,
	buildDeckIntoLiveSession,
	finalizeIdeaToReview,
	type GenerateVideoTemplateOptions,
	type GenerateVideoTemplateResult,
} from "../video-template/generate-video-template";
import type { PreparedSourceContent } from "../video-template/generate-video-template";
import { THEME_PRESETS, DEFAULT_THEME } from "../video-template/themes";
import type {
	PlannedSlide,
	VideoTemplateProgress,
	VideoTemplateSettings,
	ResolvedTheme,
} from "../video-template/types";
import {
	interpretMessage,
	type InterpretTurn,
} from "./interpreter";
import { answerQuestion } from "./answer";
import type { PipelineEditRecord, StoredSessionState } from "./chat-store";
import {
	executeOps,
	readCompactDeck,
	readDeckSpec,
	type EditOp,
	type OpResult,
} from "./ops";
import { PIPELINE_SETTING_ALLOWLIST } from "./pipeline-settings-schema";

// ─── Public config / state ────────────────────────────────────────────────────

/** Everything needed to seed a director session (mirrors `handleGenerate`). */
export interface DirectorSessionConfig {
	topic: string;
	files: GenerateVideoTemplateOptions["files"];
	pastedText?: string;
	settings: VideoTemplateSettings;
	subtitleSettings?: GenerateVideoTemplateOptions["subtitleSettings"];
	pipelineId?: string;
	context: MediaEditorContext;
	aiSettings?: GenerateVideoTemplateOptions["aiSettings"];
	requiredTextRules?: GenerateVideoTemplateOptions["requiredTextRules"];
	targetPlatforms?: string[];
	reframeTargetRatios?: string[];
}

export interface TurnResult {
	/** Ops the interpreter produced. */
	ops: EditOp[];
	/** Per-op execution results (empty for create_from_source). */
	results: OpResult[];
	/** Assistant message to show in the chat. */
	reply: string;
	/** Where the ops came from. */
	source: "llm" | "heuristic" | "clarify";
	/** True when the deck was (re)built this turn. */
	built: boolean;
	changed: boolean;
	/** How many `store.undo()` calls revert this turn (0 = nothing to undo). */
	undoSteps: number;
	/**
	 * Set when the user asked to change a pipeline-wide setting (affects FUTURE
	 * clips). NOT applied automatically — the UI shows Apply/Cancel and, on
	 * Apply, persists it to the shared pipeline config.
	 */
	pendingPipelineSetting?: { path: string; value: unknown; label: string };
}

function dimsForRatio(ratio: string): { width: number; height: number } {
	switch (ratio) {
		case "1:1":
			return { width: 1080, height: 1080 };
		case "16:9":
			return { width: 1920, height: 1080 };
		case "4:5":
			return { width: 1080, height: 1350 };
		case "4:3":
			return { width: 1440, height: 1080 };
		case "21:9":
			return { width: 2520, height: 1080 };
		default:
			return { width: 1080, height: 1920 };
	}
}

// ─── Session ──────────────────────────────────────────────────────────────────

export class DirectorSession {
	readonly config: DirectorSessionConfig;
	readonly aspectRatio: string;
	readonly width: number;
	readonly height: number;

	private prepared: PreparedSourceContent | null = null;
	private history: InterpretTurn[] = [];
	private built = false;
	private pipelineEdits: PipelineEditRecord[] = [];

	/**
	 * The persisted chat row this session is bound to (set by the UI once a
	 * chat record exists). Used to stamp the finalized clip with a private
	 * reference back to the conversation.
	 */
	chatId: string | null = null;

	constructor(config: DirectorSessionConfig) {
		this.config = config;
		this.aspectRatio =
			config.reframeTargetRatios?.[0] || config.settings.aspectRatio || "9:16";
		const dims = dimsForRatio(this.aspectRatio);
		this.width = dims.width;
		this.height = dims.height;
	}

	get hasDeck(): boolean {
		return this.built || !!readDeckSpec();
	}

	// ── Resume / persistence ──────────────────────────────────────────────────

	/** Snapshot of the interpreter history for persistence. */
	getHistory(): InterpretTurn[] {
		return [...this.history];
	}

	/** Restore a prior conversation's interpreter history (on resume). */
	hydrateHistory(turns: InterpretTurn[], markBuilt = false): void {
		this.history = [...turns];
		if (markBuilt) this.built = true;
	}

	/** Pipeline-setting changes applied through this chat (for resume + revert). */
	getPipelineEdits(): PipelineEditRecord[] {
		return [...this.pipelineEdits];
	}

	recordPipelineEdit(rec: PipelineEditRecord): void {
		this.pipelineEdits.push(rec);
	}

	hydratePipelineEdits(edits: PipelineEditRecord[]): void {
		this.pipelineEdits = [...edits];
	}

	/**
	 * Keep the session's settings snapshot in sync after a pipeline-default
	 * change to a `videoTemplate.*` path (so later character ops / saves use the
	 * new value). Mutates the shared settings object in place.
	 */
	updateSettings(patch: Partial<VideoTemplateSettings>): void {
		Object.assign(this.config.settings, patch);
	}

	/** Full resume state persisted alongside the transcript. */
	getSessionState(): StoredSessionState {
		return {
			history: this.getHistory(),
			topic: this.config.topic,
			aspectRatio: this.aspectRatio,
			pipelineEdits: this.getPipelineEdits(),
		};
	}

	hydrateSessionState(state: StoredSessionState | null | undefined): void {
		if (!state) return;
		if (Array.isArray(state.history)) this.hydrateHistory(state.history, true);
		if (Array.isArray(state.pipelineEdits)) this.hydratePipelineEdits(state.pipelineEdits);
	}

	/** Build the options object shared by build + finalize. */
	private toGenOptions(
		onProgress: (info: VideoTemplateProgress) => void,
		signal?: AbortSignal,
	): GenerateVideoTemplateOptions {
		const c = this.config;
		return {
			topic: c.topic,
			files: c.files,
			pastedText: c.pastedText,
			settings: c.settings,
			subtitleSettings: c.subtitleSettings,
			pipelineId: c.pipelineId,
			context: c.context,
			aiSettings: c.aiSettings,
			requiredTextRules: c.requiredTextRules,
			targetPlatforms: c.targetPlatforms,
			reframeTargetRatios: c.reframeTargetRatios,
			onProgress,
			signal,
		};
	}

	/**
	 * Process one chat message. The first actionable message builds the deck; all
	 * later messages are interpreted into edits and applied to the live session.
	 */
	async runTurn(
		message: string,
		opts: {
			onProgress?: (info: VideoTemplateProgress) => void;
			signal?: AbortSignal;
		} = {},
	): Promise<TurnResult> {
		const onProgress = opts.onProgress ?? (() => {});
		const deck = readCompactDeck();

		const interp = await interpretMessage({
			message,
			deck,
			history: this.history,
			rag: this.prepared?.rag ?? null,
			signal: opts.signal,
		});

		this.history.push({ role: "user", content: message });

		// Conversational / product-help turn — even before a deck exists, so a
		// question like "what's ripple delete?" does not kick off a first build.
		const answerOp = interp.ops.find((o) => o.op === "answer");
		const mutatingOps = interp.ops.filter(
			(o) =>
				o.op !== "answer" &&
				o.op !== "clarify" &&
				o.op !== "create_from_source" &&
				o.op !== "set_pipeline_setting",
		);
		if (answerOp && mutatingOps.length === 0) {
			const reply = await answerQuestion({
				message,
				history: this.history,
				rag: this.prepared?.rag ?? null,
				signal: opts.signal,
			});
			this.history.push({ role: "assistant", content: reply });
			return {
				ops: interp.ops,
				results: [],
				reply,
				source: interp.source,
				built: false,
				changed: false,
				undoSteps: 0,
			};
		}

		// First turn (or rebuild request when no deck): build from source.
		if (interp.ops.some((o) => o.op === "create_from_source") || !this.hasDeck) {
			const topicOverride =
				(interp.ops.find((o) => o.op === "create_from_source") as
					| { topic?: string }
					| undefined)?.topic ?? message;
			const res = await this.createFromSource(topicOverride, onProgress, opts.signal);
			const reply = res.ok
				? "Built your first draft — preview it on the left. Tell me what to change (text, slides, theme, background, graphics, a character…) or say \"save to review\" when you're happy."
				: `I couldn't build the deck: ${res.error ?? "unknown error"}.`;
			this.history.push({ role: "assistant", content: reply });
			return {
				ops: interp.ops,
				results: [],
				reply,
				source: interp.source,
				built: res.ok,
				changed: res.ok,
				undoSteps: 0,
			};
		}

		// Pipeline-default change (affects FUTURE clips): surface for confirmation
		// instead of mutating the current deck. The UI applies it to the shared
		// pipeline config on Apply.
		const pipelineOp = interp.ops.find((o) => o.op === "set_pipeline_setting") as
			| Extract<EditOp, { op: "set_pipeline_setting" }>
			| undefined;
		if (pipelineOp && mutatingOps.length === 0) {
			const spec = PIPELINE_SETTING_ALLOWLIST[pipelineOp.path];
			const label = spec?.label ?? pipelineOp.path;
			const reply =
				`That changes a pipeline default for FUTURE clips (not this one): set ${label} to "${String(
					pipelineOp.value,
				)}". Apply it to the pipeline?`;
			this.history.push({ role: "assistant", content: reply });
			return {
				ops: interp.ops,
				results: [],
				reply,
				source: interp.source,
				built: false,
				changed: false,
				undoSteps: 0,
				pendingPipelineSetting: { path: pipelineOp.path, value: pipelineOp.value, label },
			};
		}

		const onlyClarify =
			interp.ops.length > 0 && interp.ops.every((op) => op.op === "clarify");
		if (onlyClarify) {
			const reply =
				interp.ops
					.map((op) => (op.op === "clarify" ? op.message : ""))
					.filter(Boolean)
					.join("\n") || "What should I change?";
			this.history.push({ role: "assistant", content: reply });
			return {
				ops: interp.ops,
				results: [],
				reply,
				source: "clarify",
				built: false,
				changed: false,
				undoSteps: 0,
			};
		}

		// Edit turn.
		const exec = await executeOps(interp.ops, {
			context: this.config.context,
			settings: this.config.settings,
			signal: opts.signal,
		});
		const reply = exec.changed ? exec.summary : exec.summary || "No changes made.";
		this.history.push({ role: "assistant", content: reply });
		return {
			ops: interp.ops,
			results: exec.results,
			reply,
			source: interp.source,
			built: false,
			changed: exec.changed,
			undoSteps: exec.undoSteps,
		};
	}

	/** Ingest + plan + build the deck into the live store (no export). */
	async createFromSource(
		topic: string,
		onProgress: (info: VideoTemplateProgress) => void,
		signal?: AbortSignal,
	): Promise<{ ok: boolean; error?: string }> {
		const effectiveTopic = topic.trim() || this.config.topic.trim() || "Untitled Video";
		try {
			resetRun();
			await withGenerationLock(
				async () => {
					const genOpts = this.toGenOptions(onProgress, signal);
					genOpts.topic = effectiveTopic;
					this.prepared = await prepareSourceContent(genOpts, effectiveTopic);
					await buildDeckIntoLiveSession({
						opts: genOpts,
						settings: this.config.settings,
						topic: effectiveTopic,
						content: this.prepared.content,
						rag: this.prepared.rag,
						aspectRatio: this.aspectRatio,
						width: this.width,
						height: this.height,
					});
				},
				{
					onWaiting: () =>
						onProgress({
							phase: "initializing",
							progress: 0,
							message: "Waiting for another generation to finish…",
						}),
				},
			);
			this.built = true;
			return { ok: true };
		} catch (err) {
			return { ok: false, error: err instanceof Error ? err.message : String(err) };
		}
	}

	/**
	 * Export the CURRENT live project → upload → finalize into Review. Uses the
	 * live deckSpec for transcript/metadata so user edits are reflected.
	 */
	async saveToReview(
		onProgress: (info: VideoTemplateProgress) => void,
		signal?: AbortSignal,
	): Promise<GenerateVideoTemplateResult> {
		const spec = readDeckSpec();
		if (!spec) return { ok: false, error: "Nothing to save yet — build a deck first." };

		const theme: ResolvedTheme =
			THEME_PRESETS.find((t) => t.id === spec.themeId) ?? DEFAULT_THEME;
		const slides: PlannedSlide[] = spec.slides.map((s) => ({
			kind: s.kind,
			heading: s.heading,
			body: s.body,
			imageUrl: s.imageUrl,
			narration: s.narration ?? s.body ?? s.heading,
			layout: s.layout as PlannedSlide["layout"],
			svgConcept: s.svgConcept,
		}));
		const totalDuration =
			spec.slides.reduce((max, s) => Math.max(max, s.startTime + s.duration), 0) || 0;

		const projectName = `Video: ${spec.topic}`;
		const genOpts = this.toGenOptions(onProgress, signal);
		genOpts.topic = spec.topic;

		return withGenerationLock(
			() =>
				finalizeIdeaToReview({
					opts: genOpts,
					settings: this.config.settings,
					topic: spec.topic,
					aspectRatio: this.aspectRatio,
					width: spec.width ?? this.width,
					height: spec.height ?? this.height,
					theme,
					slides,
					totalDuration,
					slideCount: spec.slides.length,
					projectName,
					aiDirectorChatId: this.chatId ?? undefined,
				}),
			{
				onWaiting: () =>
					onProgress({
						phase: "initializing",
						progress: 0,
						message: "Waiting for another generation to finish…",
					}),
			},
		);
	}
}
