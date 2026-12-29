/**
 * lib/mcp/workflow.ts — Structured "what to do next" hints for MCP clients.
 *
 * Tool results and mcp_job_status include a `nextStep` object so agents
 * (ChatGPT, Claude, etc.) can chain template → render → social copy → approve
 * → schedule without guessing.
 */

import { getPreset, type StylePreset } from "./presets";
import { presetForCanvas } from "./quality-defaults";

export const PUBLISH_WORKFLOW_URI = "action-editor://skills/publish-workflow";
export const TEMPLATE_AUTHORING_URI =
	"action-editor://skills/template-authoring";
export const SCENE3D_URI = "action-editor://skills/scene3d";
export const MOTION_GRAPHICS_URI = "action-editor://skills/motion-graphics";

/** After a render is queued. The immediate tool is still generate_run or QC. */
export const PUBLISH_AFTER_RUN =
	"mcp_job_status → queue_qc_render → generate_social_meta → queue_approve";

export const PUBLISH_AFTER_QC =
	"generate_social_meta → queue_approve → queue_auto_schedule";

export const PUBLISH_AFTER_QC_REVIEW =
	"generate_social_meta → the user approves → queue_approve { userApproved: true } — not queue_auto_schedule";

const GENERATE_SECTION_ASK =
	"If the output size is still ambiguous, resolve it with video_format_resolve before generate_run (mode all, unless the user named one row).";

/**
 * Tools that make videos for the review queue, or schedule or post them. A
 * result's `nextStep.tool` names one of these only when the call itself was a
 * step of publishing (generate_run, a queued render, QC, social copy, approve).
 * After a save, an export or an unqueued render the chain ends: the server
 * instructions tell a client to follow `nextStep.tool`, so naming generate_run
 * there made an agent that was asked to save or export queue videos, and ask
 * which social accounts to post to.
 */
export const PUBLISHING_TOOLS: readonly string[] = [
	"generate_run",
	"generate_videos_from_csv",
	"generate_videos_from_clips",
	"queue_approve",
	"queue_schedule",
	"queue_auto_schedule",
	"queue_post_now",
	"publish",
];

/** True when following this step would generate, queue, schedule or post. */
export function isPublishingStep(step: { tool?: unknown; args?: unknown } | null | undefined): boolean {
	const tool = typeof step?.tool === "string" ? step.tool : "";
	if (!tool) return false;
	if (PUBLISHING_TOOLS.includes(tool)) return true;
	const args = step?.args && typeof step.args === "object" ? (step.args as Record<string, unknown>) : {};
	return tool === "template_render_video" && args.addToReviewQueue === true;
}

/** Calls whose result ends the chain unless the user asked for more. */
const CHAIN_ENDS_AFTER = new Set([
	"editor_save_template",
	"template_author",
	"editor_export_video",
	"editor_export_audio",
	"editor_render_gif",
]);

/**
 * A page that loaded before this rule shipped (an open tab, a box's Chrome)
 * still writes the old step into its result, and a handler's own nextStep is
 * kept as it is. This moves a publishing step such a page wrote into
 * `alternatives`, so the rule holds whichever build answered.
 */
export function withoutUnaskedPublishing(
	tool: string,
	result: Record<string, unknown>,
): Record<string, unknown> {
	const step = result.nextStep;
	if (!step || typeof step !== "object" || Array.isArray(step)) return result;
	const next = step as McpNextStep;
	const ends =
		CHAIN_ENDS_AFTER.has(tool) ||
		(tool === "template_render_video" && typeof result.queueItemId !== "string");
	if (!ends) return result;
	// After a save or an export, saving again is not a publishing step, but it
	// led straight to one; an export's old step was editor_save_template.
	const stale =
		isPublishingStep(next) ||
		(tool !== "editor_save_template" && tool !== "template_author" && next.tool === "editor_save_template");
	if (!stale || !next.tool) return result;
	const { tool: staleTool, askUser, ...rest } = next;
	// An old save asked "<canvas question> Then: Which connected social
	// accounts…". The canvas question still stands; the accounts one does not.
	const ask = askUser && /social accounts/i.test(askUser) ? askUser.split(" Then: ")[0] : askUser;
	const keepAsk = ask && !/social accounts/i.test(ask) ? { askUser: ask } : {};
	return {
		...result,
		nextStep: {
			...rest,
			...keepAsk,
			label: "Done unless the user asks for more",
			remaining: "Nothing is required.",
			alternatives: [
				{ tool: staleTool, label: "Only if the user asked for it", args: next.args ?? {} },
				...(next.alternatives ?? []),
			],
			args: {},
		},
	};
}

export interface McpNextStep {
	/** Workflow identifier for logging / docs lookup. */
	workflow:
		| "template-publish"
		| "clip-pipeline"
		| "editor-authoring"
		| "export"
		| "handoff"
		| "livestream"
		| "worker"
		| "guided";
	/** 1-based step number in that workflow (the step you should run next). */
	step: number;
	/** Short human label for the next action. */
	label: string;
	/** MCP tool to call next. Omitted when Leave in review and the agent must ask. */
	tool?: string;
	/** Suggested arguments — merge with pipelineId from context. */
	args: Record<string, unknown>;
	/** Remaining steps after this one (one-line chain). */
	remaining?: string;
	/** MCP resource with full step-by-step instructions. */
	workflowDoc?: string;
	/**
	 * A question the agent should put to the user before calling `tool` — e.g.
	 * which social account to post to, or what date/time to schedule. Use this
	 * to gather human preferences the workflow can't infer.
	 */
	askUser?: string;
	/**
	 * Other valid tools the agent may choose instead of `tool` (same step),
	 * with their own suggested args. E.g. scheduling offers `queue_schedule`
	 * (specific time) and `queue_post_now` (immediate) alongside the default
	 * `queue_auto_schedule`.
	 */
	alternatives?: Array<{
		tool: string;
		label: string;
		args?: Record<string, unknown>;
	}>;
}

const DEFAULT_PLATFORMS = ["tiktok", "instagram", "youtube"];

/**
 * After listing export sources.
 *
 * The failure mode without this is an agent reading "3 sources would be
 * upscaled", saying so, and then exporting anyway — the list is only useful if
 * the next call is the one that acts on it.
 */
export function nextStepAfterListExportSources(
	result: Record<string, unknown>,
): McpNextStep | undefined {
	const sources = Array.isArray(result.sources) ? result.sources : [];
	if (sources.length === 0) return undefined;
	const width = typeof result.targetWidth === "number" ? result.targetWidth : 0;
	const height =
		typeof result.targetHeight === "number" ? result.targetHeight : 0;

	if (result.boxReady !== true) {
		return {
			workflow: "export",
			step: 1,
			label: "Pull the Real-ESRGAN bundle onto a GPU box before preparing",
			tool: "worker_prefetch",
			args: { bundle: "realesrgan" },
			remaining:
				"editor_prepare_export_sources → editor_export_video. Or export now with prepareSources:false and accept the softer Lanczos fallback.",
		};
	}
	return {
		workflow: "export",
		step: 1,
		label: `Upscale ${sources.length} source(s) once, then export`,
		tool: "editor_prepare_export_sources",
		args: { width, height },
		remaining: "editor_export_video (or editor_render_gif) at the same size",
	};
}

/** After preparing sources, the only sensible next call is the export itself. */
export function nextStepAfterPrepareExportSources(
	result: Record<string, unknown>,
): McpNextStep | undefined {
	if (result.ok !== true) return undefined;
	const width = typeof result.targetWidth === "number" ? result.targetWidth : 0;
	const height =
		typeof result.targetHeight === "number" ? result.targetHeight : 0;
	return {
		workflow: "export",
		step: 2,
		label: "Export at the size the sources were prepared for",
		tool: "editor_export_video",
		args:
			width && height
				? { width, height, prepareSources: false }
				: { prepareSources: false },
		remaining:
			"The children are persisted — later caption or text edits re-export without upscaling again.",
	};
}

export function nextStepAfterTemplateRenderVideo(
	result: Record<string, unknown>,
): McpNextStep | undefined {
	const queueItemId =
		typeof result.queueItemId === "string" ? result.queueItemId : undefined;
	if (!queueItemId) {
		// Rendered to a file and nothing else. The caller did not ask for the
		// review queue (addToReviewQueue false, or no pipeline), so the chain
		// ends at the URL; queueing it is there for when the user asks.
		const videoUrl =
			typeof result.videoUrl === "string"
				? result.videoUrl
				: typeof result.url === "string"
					? result.url
					: undefined;
		return {
			workflow: "export",
			step: 3,
			label: "The file is uploaded — give the user its URL",
			args: {},
			remaining: "Nothing is required. This render is not in the review queue.",
			workflowDoc: PUBLISH_WORKFLOW_URI,
			...(videoUrl ? { askUser: `Rendered file: ${videoUrl}` } : {}),
			alternatives: [
				{
					tool: "template_render_video",
					label: "User asked to publish it: render again into the review queue",
					args: {
						templateId: result.templateId,
						pipelineId:
							typeof result.pipelineId === "string" && result.pipelineId
								? result.pipelineId
								: "<pipeline-id>",
						addToReviewQueue: true,
					},
				},
			],
		};
	}
	return {
		workflow: "template-publish",
		step: 5,
		label: "QC the rendered clip",
		tool: "queue_qc_render",
		args: { queueItemId },
		remaining: PUBLISH_AFTER_QC_REVIEW,
		workflowDoc: PUBLISH_WORKFLOW_URI,
	};
}

/**
 * Ask which pipeline a new canvas should live on. A headless worker has no
 * Generate tab selected, so Save will not auto-attach unless the agent passes
 * pipelineId — and an unsaved canvas never appears in the app.
 */
export const PIPELINE_DESTINATION_ASK =
	"Which pipeline should this video live on? Call pipeline_list and ask the user (or pipeline_create if they want a new one), then pass that pipelineId on editor_save_template so Save attaches a group. A canvas that is never saved onto a pipeline is invisible in the app and gone when the tab closes. Do not tell the user the video is done until it is on a pipeline.";

export function nextStepAfterEditorSave(
	templateId: string,
	_templateName?: string,
	/** Canvas sizing left unconfirmed, from `canvasQuestion`. Asked first. */
	canvasAsk?: string,
	opts?: {
		ratioId?: string;
		/** Selected pipeline the save already attached a group on. */
		assignedPipelineId?: string | null;
		/** Sibling sizes created or rebuilt from this save. */
		adapted?: Array<{ ratio: string; templateId: string }>;
	},
): McpNextStep {
	const assignedPipelineId = opts?.assignedPipelineId?.trim();
	const adapted = (opts?.adapted ?? []).filter((a) => a.ratio && a.templateId);
	const adaptedNote = adapted.length
		? ` Also created/updated ${adapted
				.map((a) => `${a.ratio} (${a.templateId})`)
				.join(", ")} with template-component layout (auto-update on). generate_run will render every assigned size.`
		: "";
	if (assignedPipelineId) {
		// Saved and filed: that is what was asked. Generating is offered, not
		// told (see PUBLISHING_TOOLS).
		return {
			workflow: "template-publish",
			step: 3,
			label:
				"Saved on the selected pipeline (its own group, or the group already using it). Done unless the user asks for videos or a file",
			args: {},
			remaining: `Nothing is required. Save already attached this template — not pipeline_set_generate_section.${adaptedNote}`,
			workflowDoc: PUBLISH_WORKFLOW_URI,
			...(canvasAsk ? { askUser: canvasAsk } : {}),
			alternatives: [
				{
					tool: "generate_run",
					label: "User asked for the videos: render the rows into the review queue",
					args: { pipelineId: assignedPipelineId, mode: "all" },
				},
				{
					tool: "editor_export_video",
					label: "User asked for one file only",
					args: {},
				},
			],
		};
	}
	const ratioId = opts?.ratioId?.trim() || "9:16";
	const attachArgs = {
		pipelineId: "<pipeline-id>",
		// Omitting groupId writes the selected group. Do not set
		// reframe.targetRatios — the group's assigned keys are the run.
		bulkGenerate: {
			templatesByRatio: { [ratioId]: templateId },
		},
	};
	const nameHint =
		typeof _templateName === "string" && _templateName.trim()
			? _templateName.trim()
			: undefined;
	return {
		workflow: "template-publish",
		step: 2,
		label:
			"This template is not on a pipeline yet — ask which one, then attach it",
		tool: "pipeline_list",
		args: {},
		remaining: `pipeline_set_generate_section { pipelineId, bulkGenerate.templatesByRatio: { "${ratioId}": "${templateId}" } }`,
		workflowDoc: PUBLISH_WORKFLOW_URI,
		askUser: canvasAsk
			? `${canvasAsk} Then: ${PIPELINE_DESTINATION_ASK}`
			: PIPELINE_DESTINATION_ASK,
		alternatives: [
			{
				tool: "pipeline_create",
				label: "Create a new pipeline, then attach this template",
				args: nameHint ? { name: nameHint } : {},
			},
			{
				tool: "pipeline_set_generate_section",
				label: "Attach to a pipeline the user already named",
				args: attachArgs,
			},
		],
	};
}

export function nextStepAfterSetGenerateSection(
	pipelineId: string,
): McpNextStep {
	return {
		workflow: "template-publish",
		step: 3,
		label:
			"Render the Merge Data rows (generates video + adds to review queue)",
		tool: "generate_run",
		args: { pipelineId, mode: "all" },
		remaining: PUBLISH_AFTER_RUN,
		workflowDoc: PUBLISH_WORKFLOW_URI,
		askUser: GENERATE_SECTION_ASK,
	};
}

export function nextStepAfterGenerateBatch(
	videos: Array<{ queueItemId?: string }>,
	publish?: string,
): McpNextStep | undefined {
	const first = videos.find((v) => v.queueItemId);
	if (!first?.queueItemId) return undefined;
	const leaveInReview = publish === "review";
	return {
		workflow: "template-publish",
		step: 5,
		label: leaveInReview
			? "QC or keep editing — do not auto-schedule"
			: "QC the first rendered clip (repeat per videos[].queueItemId)",
		tool: "queue_qc_render",
		args: {
			queueItemId: first.queueItemId,
		},
		remaining: leaveInReview ? PUBLISH_AFTER_QC_REVIEW : PUBLISH_AFTER_QC,
		workflowDoc: PUBLISH_WORKFLOW_URI,
		askUser: leaveInReview
			? "After videos is Leave in review: QC the clip and write its text, then ask the user whether it may go out. Without their yes it stays in review. Do not call queue_auto_schedule unless the user asks to publish."
			: "QC pass before approving: a finished render isn't a finished clip. Call queue_qc_render with this clip's queueItemId (nudity check + Qwen layout). Do not queue_approve if verdict.pass is false. If layout fails, fix the template and re-render; if kind=nudity, discard the clip. Then generate_social_meta for each queue item.",
		alternatives: [
			{
				tool: "generate_social_meta",
				label: "Skip QC and write social copy (not recommended)",
				args: {
					queueItemId: first.queueItemId,
					platforms: DEFAULT_PLATFORMS,
				},
			},
		],
	};
}

export function nextStepAfterApplyPreset(
	pipelineId: string,
	bulk?: {
		groups?: Array<{ templatesByRatio?: Record<string, string> }>;
	} | null,
): McpNextStep {
	const hasTemplate = (bulk?.groups ?? []).some((g) =>
		Object.values(g.templatesByRatio ?? {}).some((id) => id?.trim()),
	);
	if (!hasTemplate) {
		return {
			workflow: "editor-authoring",
			step: 1,
			label: "Author the first template for the selected group",
			tool: "editor_begin",
			args: { pipelineId },
			remaining:
				"editor_begin { pipelineId } → editor_save_template { pipelineId } (Save attaches a group). generate_run only when the user asks for the videos.",
			workflowDoc: TEMPLATE_AUTHORING_URI,
		};
	}
	return nextStepAfterSetGenerateSection(pipelineId);
}

export function nextStepAfterGenerateSocialMeta(
	queueItemId: string,
): McpNextStep {
	return {
		workflow: "template-publish",
		step: 6,
		label: "Once the user approves the clip: approve it and assign the social account(s) to post to",
		tool: "queue_approve",
		// accountIds intentionally omitted — resolve real ids via social_accounts_list
		// first (see askUser) rather than passing a placeholder that could be sent verbatim.
		args: { id: queueItemId },
		remaining: "queue_auto_schedule (or queue_schedule for a specific time)",
		workflowDoc: PUBLISH_WORKFLOW_URI,
		askUser:
			"Show the user the clip and its text. Do they approve it, and which connected social account(s) should it post to? On a yes pass userApproved: true, and the accounts from social_accounts_list as accountIds. If they have no accounts, share connectUrl so they connect one first.",
	};
}

export function nextStepAfterQueueApprove(
	id: string,
	pipelineId?: string,
	leaveInReview = false,
): McpNextStep {
	const scheduleArgs = pipelineId ? { pipelineId } : {};
	if (leaveInReview) {
		return {
			workflow: "template-publish",
			step: 7,
			label: "Leave in review — ask before scheduling",
			args: scheduleArgs,
			remaining: "not queue_auto_schedule unless the user asks",
			workflowDoc: PUBLISH_WORKFLOW_URI,
			askUser:
				"After videos is Leave in review. Do not call queue_auto_schedule unless the user asks to publish.",
			alternatives: [
				{
					tool: "queue_auto_schedule",
					label: "User asked to fill the next open slot",
					args: scheduleArgs,
				},
				{
					tool: "queue_schedule",
					label: "User named a date and time",
					args: { id, scheduledFor: "<ISO 8601>" },
				},
				{
					tool: "queue_post_now",
					label: "User asked to publish now",
					args: { id },
				},
			],
		};
	}
	return {
		workflow: "template-publish",
		step: 7,
		label:
			"Schedule the approved clip. Default: auto-fill the next open posting slot from the schedule rules.",
		tool: "queue_auto_schedule",
		args: scheduleArgs,
		remaining: "done — clip moves to scheduled and syncs to GHL",
		workflowDoc: PUBLISH_WORKFLOW_URI,
		askUser:
			"When should this go out? queue_schedule for a specific time, queue_post_now to publish now, or queue_auto_schedule for the next open slot.",
		alternatives: [
			{
				tool: "queue_schedule",
				label:
					"Pin to a specific date/time chosen by the user (ISO 8601 with timezone).",
				args: { id, scheduledFor: "<ISO 8601, e.g. 2026-07-15T14:30:00Z>" },
			},
			{
				tool: "queue_post_now",
				label: "Publish immediately to the assigned social account(s).",
				args: { id },
			},
		],
	};
}

/**
 * The canvas size is settled on the first call and every later position is a
 * fraction of it, so a size we had to guess is worth one question NOW rather
 * than a rebuild after the layout work. Reads the `format` block the sizing
 * resolver attaches (lib/mcp/video-format.ts); silent when the caller pinned
 * the ratio and resolution down themselves.
 */
export function canvasQuestion(
	result: Record<string, unknown>,
): string | undefined {
	const format = result.format;
	if (!format || typeof format !== "object") return undefined;
	const askUser = (format as { askUser?: unknown }).askUser;
	if (typeof askUser !== "string" || !askUser) return undefined;
	return `${askUser} Settle this before doing layout work — resizing later rescales every layer. video_format_resolve lists every ratio/resolution with its pixel size, and editor_set_project { op: "updateSettings", ratio, resolution } applies a change.`;
}

/**
 * Ops that renumber or replace clip ids. An agent holding ids from an earlier
 * `editor_state` will address clips that no longer exist after one of these, so
 * the next step is always to re-read the timeline.
 */
const RESTRUCTURING_OPS = new Set([
	"split",
	"ripple",
	"rippleDelete",
	"rippleDeleteRange",
	"delete",
	"duplicate",
	"nest",
	"separateAudio",
	"cutSilence",
	"splitOnBeats",
	"autoCut",
	"import",
]);

/**
 * What to do after an `editor_*` mutation.
 *
 * Editing is a loop rather than a chain — the useful hint is almost always
 * "verify what you just did, then save" — but the three cases where it is *not*
 * that are the three that silently produce a broken template: footage that never
 * landed on a track, stale clip ids after a restructuring op, and a save with no
 * preview behind it.
 */
export function nextStepAfterEditorEdit(
	tool: string,
	result: Record<string, unknown>,
): McpNextStep | undefined {
	const clipId = typeof result.clipId === "string" ? result.clipId : undefined;
	const op = typeof result.op === "string" ? result.op : undefined;

	if (tool === "editor_begin" || tool === "editor_open") {
		const pipelineId =
			typeof result.pipelineId === "string" ? result.pipelineId.trim() : "";
		const authoringAlts = [
			{
				tool: "editor_ai_scene",
				label: "Author generated hops on this canvas",
				args: { op: "add_hop" },
			},
			{
				tool: "editor_generate_image",
				label: "Generate a still (stop there unless the user asked for motion)",
				args: { prompt: "<what to draw>" },
			},
			{
				tool: "editor_add_scene3d",
				label: "Start a 3D scene (read scene3d first)",
				args: {},
			},
		];
		if (tool === "editor_begin" && !pipelineId) {
			const name =
				typeof result.name === "string" && result.name.trim()
					? result.name.trim()
					: undefined;
			return {
				workflow: "editor-authoring",
				step: 1,
				label:
					"Ask which pipeline this video should live on before you spend the build",
				tool: "pipeline_list",
				args: {},
				remaining:
					"editor_add_media → editor_state (confirm hasFootage) → overlays → editor_render_preview → editor_save_template { pipelineId }. Save attaches a group even on a headless worker.",
				workflowDoc: TEMPLATE_AUTHORING_URI,
				askUser: [
					canvasQuestion(result),
					PIPELINE_DESTINATION_ASK,
					"Then add footage — text on a black plate is not a finished clip.",
				]
					.filter(Boolean)
					.join(" "),
				alternatives: [
					{
						tool: "pipeline_create",
						label: "Create a pipeline for this video, then pass its id on save",
						args: name ? { name } : {},
					},
					{
						tool: "editor_add_media",
						label:
							"Keep building now and pass pipelineId on editor_save_template",
						args: { src: "<video url>", kind: "video", start: 0 },
					},
					...authoringAlts,
				],
			};
		}
		return {
			workflow: "editor-authoring",
			step: 1,
			label:
				tool === "editor_open"
					? "Inspect the loaded template before changing it"
					: "Add footage, generate a still, or start an AI scene — text on a black plate is not a finished clip",
			tool: tool === "editor_open" ? "editor_state" : "editor_add_media",
			args:
				tool === "editor_open"
					? {}
					: { src: "<video url>", kind: "video", start: 0 },
			remaining: pipelineId
				? `editor_state (confirm hasFootage) → overlays → editor_render_preview → editor_save_template { pipelineId: "${pipelineId}" }. Save attaches a group on that pipeline.`
				: "editor_state (confirm hasFootage) → overlays → editor_render_preview → editor_save_template",
			workflowDoc: TEMPLATE_AUTHORING_URI,
			askUser: [
				canvasQuestion(result),
				"If this is a talking scene or generated still, use editor_ai_scene / editor_generate_image / editor_add_scene3d instead of editor_add_media.",
			]
				.filter(Boolean)
				.join(" "),
			alternatives: authoringAlts,
		};
	}

	if (tool === "editor_add_media") {
		// An image lands on an image track, so videoClipCount stays 0 for a
		// slideshow that is entirely finished. hasFootage covers both; the count to
		// check is the one for the kind that was just added.
		const count =
			result.kind === "image" ? "imageClipCount" : "videoClipCount";
		return {
			workflow: "editor-authoring",
			step: 2,
			label: `Confirm the media actually landed: require hasFootage and ${count} >= 1`,
			tool: "editor_state",
			args: {},
			remaining: "overlays → editor_render_preview → editor_save_template",
			workflowDoc: TEMPLATE_AUTHORING_URI,
			askUser:
				"A successful add is not proof the clip is on the track — the editor host or a generate run can wipe the store right after. If hasFootage is false, re-add when the tab is idle instead of saving text-on-black.",
		};
	}

	if (op && RESTRUCTURING_OPS.has(op)) {
		return {
			workflow: "editor-authoring",
			step: 3,
			label: "Re-read the timeline — this op changed which clip ids exist",
			tool: "editor_state",
			args: {},
			remaining: "editor_render_preview → editor_save_template",
			workflowDoc: TEMPLATE_AUTHORING_URI,
		};
	}

	// An export is the end of the line, not a change to verify. The generic
	// branch below would tell an agent that just produced a 4K MP4 to render a
	// preview frame of the project it exported.
	if (
		tool === "editor_export_video" ||
		tool === "editor_export_audio" ||
		tool === "editor_render_gif"
	) {
		const url =
			typeof result.videoUrl === "string"
				? result.videoUrl
				: typeof result.gifUrl === "string"
					? result.gifUrl
					: typeof result.audioUrl === "string"
						? result.audioUrl
						: undefined;
		return {
			workflow: "export",
			step: 3,
			label: "The file is uploaded — give the user its URL",
			args: {},
			remaining: "Nothing is required. A one-off export creates no queue row.",
			workflowDoc: TEMPLATE_AUTHORING_URI,
			...(url ? { askUser: `Exported file: ${url}` } : {}),
			alternatives: [
				{
					tool: "editor_save_template",
					label: "User wants to keep the project to re-render later",
					args: {},
				},
			],
		};
	}


	if (tool === "editor_render_preview") {
		return nextStepAfterRenderPreview(
			typeof result.imageUrl === "string" ? result.imageUrl : undefined,
			{
				width: typeof result.width === "number" ? result.width : undefined,
				height: typeof result.height === "number" ? result.height : undefined,
			},
		);
	}

	// Every other mutation: verify it before it gets baked into a template.
	return {
		workflow: "editor-authoring",
		step: 3,
		label: clipId
			? `Verify ${clipId} on a rendered frame`
			: "Verify the change on a rendered frame",
		tool: "editor_render_preview",
		args: { time: 1 },
		remaining: "editor_save_template",
		workflowDoc: TEMPLATE_AUTHORING_URI,
	};
}

/**
 * The layout questions a vision model answers about one rendered frame, with
 * the safe area of the preset the canvas posts under. A yes/no and a reason per
 * question is an answer a small model can act on.
 */
export function layoutCheckQuestion(preset: StylePreset = getPreset()): string {
	const top = Math.round(preset.safeArea.top * 100);
	const bottom = Math.round(preset.safeArea.bottom * 100);
	return [
		"Is any text cut off by the frame edge?",
		`Is any text inside the top ${top}% or bottom ${bottom}% of the frame?`,
		"Is the caption readable against its background?",
		"Answer each yes/no with a one-line reason.",
	].join(" ");
}

const PREVIEW_SAMPLING =
	"Sample several timestamps before saving — the opening title, each segment, mid-transition (text can be clipped while animating) and the final CTA. For 9:16, keep critical text in the centre ~80%.";

const AFTER_PREVIEW_SAVE =
	"Nothing after the save unless the user asks for videos (then pipeline_set_generate_section → generate_run).";

/**
 * After editor_render_preview.
 *
 * A small model renders a preview and saves without looking at it, so text cut
 * off at the edge or tucked under the platform UI ships. With a frame URL the
 * next step is a vision pass over it: media_understand with a fixed layout
 * question, using the safe area of the preset the canvas posts under (shorts
 * unless the shape says otherwise, or `opts.preset`). It is labelled optional
 * and the save is its first alternative, so a model that already checked this
 * frame skips it. With no fetchable URL there is nothing to look at, and the
 * save stays the next step.
 */
export function nextStepAfterRenderPreview(
	imageUrl?: string,
	opts: { preset?: string; width?: number; height?: number } = {},
): McpNextStep {
	const url = typeof imageUrl === "string" ? imageUrl.trim() : "";
	if (!/^https?:\/\//i.test(url)) {
		return {
			workflow: "editor-authoring",
			step: 4,
			label: "Looks right? Save it. Otherwise keep editing and preview again",
			tool: "editor_save_template",
			args: {},
			remaining: AFTER_PREVIEW_SAVE,
			workflowDoc: TEMPLATE_AUTHORING_URI,
			askUser: PREVIEW_SAMPLING,
		};
	}
	const preset = opts.preset
		? getPreset(opts.preset)
		: presetForCanvas(opts.width, opts.height);
	// The layout check costs one vision ask (a cloud credit on Free), so Save
	// stays the primary step and the check is the alternative a careful model
	// takes on a frame it is unsure about.
	return {
		workflow: "editor-authoring",
		step: 4,
		label: `Looks right? Save it. Unsure about text near the edges or caption contrast? Take the optional layout check (one vision ask) against the ${preset.id} safe area first`,
		tool: "editor_save_template",
		args: {},
		remaining: AFTER_PREVIEW_SAVE,
		workflowDoc: TEMPLATE_AUTHORING_URI,
		askUser: PREVIEW_SAMPLING,
		alternatives: [
			{
				tool: "media_understand",
				label:
					"Optional layout check: a yes to either of the first two questions means move that text inward or shrink it; a no to the third means give the caption a plate or a stroke. Fix, preview again, then save",
				args: { images: [url], mode: "ask", question: layoutCheckQuestion(preset) },
			},
		],
	};
}

export function nextStepAfterGenerateProductMesh(glbUrl?: string): McpNextStep {
	return {
		workflow: "editor-authoring",
		step: 3,
		label: glbUrl
			? "Place the packshot in a 3D scene"
			: "Place the packshot once its URL comes back",
		tool: "editor_add_object3d",
		args: {
			modelUrl: glbUrl ?? "<glbUrl from this result>",
		},
		remaining: "editor_render_preview → editor_save_template",
		workflowDoc: TEMPLATE_AUTHORING_URI,
		askUser:
			"This is a product scan, not a Mixamo character. Tick clearGlass only for bottles and see-through packaging — that recovers a cylinder plus label, not real glass.",
	};
}

export function nextStepAfterGenerateMesh(glbUrl?: string): McpNextStep {
	return {
		workflow: "editor-authoring",
		step: 3,
		label: glbUrl
			? "Attach the mesh as an avatar presenter (Mixamo idle + speech/idle face morphs)"
			: "Attach the generated mesh once its URL comes back",
		tool: "editor_add_presenter",
		args: {
			mode: "avatar",
			avatarCustomGlbUrl: glbUrl ?? "<glbUrl from this result>",
			script: "<what they say>",
		},
		remaining: "editor_render_preview → editor_save_template",
		workflowDoc: TEMPLATE_AUTHORING_URI,
		askUser:
			"The GLB has puppet lips (aa/ih/ou/ee/oh + jawOpen), idle blink/smile, and no teeth. Pass the script and a voice from ai_list_voices. To put it in a 3D scene with other characters instead of over the frame, add placement:'in-scene'.",
	};
}

export function nextStepAfterAnimateScene(url?: string): McpNextStep {
	return {
		workflow: "editor-authoring",
		step: 2,
		label: "Place the scene clip on the timeline",
		tool: "editor_add_media",
		args: url
			? { src: url, kind: "video", start: 0 }
			: { src: "<scene url>", kind: "video", start: 0 },
		remaining:
			"Optional 2×: editor_upscale_video { video: this url, scale: 2 } (~1–2 min after Wan unloads; 832×480 → 1664×960). To extend past ~5s: another hop (continueFrom / avatar_expand_clip) — each hop is its own MP4. When every hop is done, editor_add_media them in order (or avatar_assemble_in_editor), then editor_state → editor_render_preview in Chrome. Do not concat in Comfy. Do not raise generate size.",
		workflowDoc: TEMPLATE_AUTHORING_URI,
		askUser:
			"Read result.mode. i2v is walking video, talking_scene is Wan S2V (motion and lip-sync in one pass), still_hold skipped Wan. One clip is ~5s of Wan motion. A longer scene is more hops (continueFrom / avatar_expand_clip), each its own MP4 — regenerate any hop, then avatar_assemble_in_editor or editor_add_media in order and editor_render_preview in Chrome. Do not concat in Comfy. To invent detail (not just place a small clip on a large canvas), call editor_upscale_video on a hop after Wan finishes.",
		alternatives: [
			{
				tool: "editor_upscale_video",
				label: "2× Real-ESRGAN after Wan unloads (832×480 → 1664×960). Do not raise generate size.",
				args: url
					? { video: url, scale: 2 }
					: { video: "<scene url>", scale: 2 },
			},
		],
	};
}

export function nextStepAfterUpscaleVideo(url?: string): McpNextStep {
	return {
		workflow: "editor-authoring",
		step: 2,
		label: "Place the upscaled clip on the timeline",
		tool: "editor_add_media",
		args: url
			? { src: url, kind: "video", start: 0 }
			: { src: "<upscaled url>", kind: "video", start: 0 },
		remaining:
			"editor_state (confirm hasFootage) → editor_render_preview → editor_save_template.",
		workflowDoc: TEMPLATE_AUTHORING_URI,
	};
}

export function nextStepPollJob(jobId: string, tool: string): McpNextStep {
	return {
		workflow: "template-publish",
		step: 0,
		label: `Wait for ${tool} to finish, then follow result.nextStep`,
		tool: "mcp_job_status",
		args: { jobId, waitMs: 30000 },
		workflowDoc: PUBLISH_WORKFLOW_URI,
	};
}

export function nextStepResumeJob(jobId: string): McpNextStep {
	return {
		workflow: "template-publish",
		step: 0,
		label: "This job is paused. Resume it, then poll mcp_job_status.",
		tool: "mcp_job_resume",
		args: { jobId },
		remaining: "mcp_job_status → follow result.nextStep",
		workflowDoc: PUBLISH_WORKFLOW_URI,
	};
}

/**
 * A minted link only does something once a human opens it, so the next step is
 * always the same shape: give them the URL, ask them to confirm, and only then
 * look for what landed. Called by the handoff handlers directly — server-tool
 * results don't pass through `enrichToolResult`.
 */
export function nextStepAfterHandoffLink(
	tool: "account_upload_link" | "account_record_link" | "account_connect_link",
	opts: { url: string; pipelineId?: string | null },
): McpNextStep {
	const { url } = opts;
	if (tool === "account_upload_link") {
		const pipelineId = opts.pipelineId || undefined;
		// Uploading is not asking for videos: generate_run is offered, not told.
		return {
			workflow: "handoff",
			step: 2,
			label: "After they confirm the upload, list their sources",
			tool: "folder_browse",
			args: {},
			askUser: `Open this link in your browser and upload the file(s), then tell me when it's done: ${url}`,
			remaining: pipelineId
				? "Nothing else is required: the uploads are this pipeline's sources."
				: "source_select_for_pipeline when the user wants them on a pipeline.",
			...(pipelineId
				? {
						alternatives: [
							{
								tool: "generate_run",
								label: "User asked for videos from these uploads",
								args: { pipelineId },
							},
						],
					}
				: {}),
		};
	}
	if (tool === "account_record_link") {
		return {
			workflow: "handoff",
			step: 2,
			label: "After they confirm the recording, find it in their library",
			tool: "folder_browse",
			args: {},
			askUser: `Open this link, make the recording, and tell me when it's saved: ${url}`,
		};
	}
	return {
		workflow: "handoff",
		step: 2,
		label: "After they connect an account, re-read the account list",
		tool: "social_accounts_list",
		args: {},
		askUser: `Open this link and connect the account(s) you want to post to, then tell me when it's done: ${url}`,
	};
}

function stillUrlFromResult(out: Record<string, unknown>): string | undefined {
	const first =
		Array.isArray(out.kept) && out.kept[0] && typeof out.kept[0] === "object"
			? (out.kept[0] as { url?: string })
			: null;
	return (
		(first && typeof first.url === "string" && first.url) ||
		(typeof out.url === "string" ? out.url : undefined)
	);
}

function nextStepAfterStillKept(url: string | undefined): McpNextStep {
	return {
		workflow: "editor-authoring",
		step: 2,
		label: "Place or keep the still — only walk it if the user asked for motion",
		tool: "editor_add_media",
		args: url
			? { src: url, kind: "image", start: 0 }
			: { src: "<kept url>", kind: "image", start: 0 },
		remaining:
			"editor_state → editor_render_preview → editor_save_template. Optional: editor_animate_scene / editor_ai_scene if they asked for motion.",
		workflowDoc: TEMPLATE_AUTHORING_URI,
		askUser:
			"A still-only request is done. Do not start Wan unless they asked for motion or a talking scene.",
		alternatives: [
			{
				tool: "editor_animate_scene",
				label: "Walk the still with Wan I2V (only if they asked for motion)",
				args: url
					? { image: url, motionPrompt: "subtle natural motion" }
					: { image: "<kept url>", motionPrompt: "subtle natural motion" },
			},
		],
	};
}

function nextStepAfterComposeImage(out: Record<string, unknown>): McpNextStep {
	const url = stillUrlFromResult(out);
	const poseRisk =
		out.composePoseRisk && typeof out.composePoseRisk === "object"
			? (out.composePoseRisk as {
					risky?: boolean;
					poseChange?: boolean;
					transition?: string;
					reasons?: string[];
				})
			: null;
	const deferred = out.skipped === "pose-change";
	const action =
		poseRisk?.transition === "stand_to_lie"
			? "lie"
			: poseRisk?.transition === "stand_to_sit"
				? "sit"
				: poseRisk?.transition === "to_stand"
					? "stand"
					: null;
	if (deferred && action) {
		return {
			workflow: "editor-authoring",
			step: 2,
			label: `Pose the avatar mesh (${action}) — do not send the standing still to Qwen`,
			tool: "editor_add_object3d",
			args: { op: "action", action, clipId: "<avatar clipId>" },
			remaining:
				"editor_render_preview → editor_compose_image with keep the pose plus clothes/scene. Do not forceCompose unless they insist Qwen try the skeleton rewrite.",
			workflowDoc: SCENE3D_URI,
			askUser: `${typeof out.error === "string" ? `${out.error} ` : ""}Standing → ${action === "lie" ? "lying" : action} has to happen on the mesh. If there is no scene yet: editor_add_scene3d → editor_add_object3d kind:avatar → action ${action}. If there is no mesh: avatar_generate_mesh first.`,
			alternatives: [
				{
					tool: "avatar_generate_mesh",
					label: "Generate the avatar mesh if it does not exist yet",
					args: {},
				},
				{
					tool: "editor_compose_image",
					label: "Try Qwen anyway (rewrites the body)",
					args: { forceCompose: true },
				},
			],
		};
	}
	const placed = nextStepAfterStillKept(url);
	if (!poseRisk?.risky) return placed;
	const poseAsk = `Pose/camera change was flagged (${(poseRisk.reasons ?? []).join("; ") || "new pose"}). If the body slimmed, pose the avatar mesh and compose clothes on that render — do not keep asking Qwen to invent a skeleton. `;
	return {
		...placed,
		askUser: `${poseAsk}${placed.askUser ?? ""}`,
		alternatives: [
			...(placed.alternatives ?? []),
			{
				tool: "avatar_generate_mesh",
				label: "Pose the avatar mesh, then compose clothes on the render",
				args: {},
			},
		],
	};
}

/**
 * On a generation job whose result goes on a clip of the open edit by itself (editor_ai_image and
 * editor_ai_scene op:"generate"; services/ai-recipe-jobs.ts puts it there).
 */
export const LANDS_ON_CLIP_ARG = "__landsOnClip";

function nextStepAfterItLands(): McpNextStep {
	return {
		workflow: "editor-authoring",
		step: 2,
		label: "It goes on its clip by itself: look at the timeline. Do not add this url with editor_add_media, it would be there twice",
		tool: "editor_state",
		args: {},
		remaining: "editor_render_preview → editor_save_template",
		workflowDoc: TEMPLATE_AUTHORING_URI,
	};
}

/** Generation tools whose result is otherwise put on the timeline with editor_add_media. */
const MADE_FOR_ADD_MEDIA: ReadonlySet<string> = new Set(["editor_generate_image", "editor_compose_image", "editor_animate_scene"]);

/** Look at it where it is: the usual frame at 1 s may be long before it. */
function nextStepAfterPlaced(tool: string, out: Record<string, unknown>): McpNextStep | undefined {
	const step = nextStepAfterEditorEdit(tool, out);
	const start = Number(out.start) || 0;
	const half = (Number(out.duration) || 2) / 2;
	return step ? { ...step, args: { time: Math.round((start + Math.min(1, half)) * 100) / 100 } } : undefined;
}

/** Attach nextStep to a tool result when the handler did not set one. */
export function enrichToolResult(
	tool: string,
	result: unknown,
	/** The job's arguments, where the caller has them. */
	args?: Record<string, unknown>,
): Record<string, unknown> {
	if (!result || typeof result !== "object" || Array.isArray(result)) {
		return result as Record<string, unknown>;
	}
	const out = { ...(result as Record<string, unknown>) };
	// Before any step the result brings along: that one places the file on the timeline.
	if (args?.[LANDS_ON_CLIP_ARG] === true) return { ...out, nextStep: nextStepAfterItLands() };
	if (out.nextStep) return withoutUnaskedPublishing(tool, out);
	// The person's own machine put it in the open edit: added by its url again, it would be there twice.
	if (out.added === true && MADE_FOR_ADD_MEDIA.has(tool)) return { ...out, nextStep: nextStepAfterPlaced(tool, out) };

	switch (tool) {
		case "editor_save_template": {
			const tid = typeof out.templateId === "string" ? out.templateId : undefined;
			if (tid) {
				// A save that attached says so in pipelineId; without it this
				// answered "not on a pipeline yet" for a template that was.
				out.nextStep = nextStepAfterEditorSave(
					tid,
					typeof out.name === "string" ? out.name : undefined,
					undefined,
					{
						assignedPipelineId:
							typeof out.pipelineId === "string" ? out.pipelineId : null,
					},
				);
			}
			break;
		}
		case "pipeline_set_generate_section": {
			const pid = typeof out.pipelineId === "string" ? out.pipelineId : undefined;
			if (pid) out.nextStep = nextStepAfterSetGenerateSection(pid);
			break;
		}
		case "template_render_video": {
			const next = nextStepAfterTemplateRenderVideo(out);
			if (next) out.nextStep = next;
			break;
		}
		case "editor_list_export_sources": {
			const next = nextStepAfterListExportSources(out);
			if (next) out.nextStep = next;
			break;
		}
		case "editor_prepare_export_sources": {
			const next = nextStepAfterPrepareExportSources(out);
			if (next) out.nextStep = next;
			break;
		}
		case "generate_videos_from_clips":
		case "generate_videos_from_csv":
		case "generate_run": {
			const videos = Array.isArray(out.videos)
				? (out.videos as Array<{ queueItemId?: string }>)
				: [];
			const publish = typeof out.publish === "string" ? out.publish : undefined;
			const next = nextStepAfterGenerateBatch(videos, publish);
			if (next) out.nextStep = next;
			break;
		}
		case "editor_generate_mesh":
		// The same model held for the person's tab and their Hugging Face (lib/object/mesh-route.ts).
		case "studio_product_mesh":
		case "editor_generate_product_mesh": {
			const glb =
				typeof out.glbUrl === "string"
					? out.glbUrl
					: typeof out.url === "string"
						? out.url
						: "";
			// Even a result whose URL has not landed yet needs a hint, or the
			// mesh is generated and then left sitting there unused.
			out.nextStep =
				tool === "editor_generate_product_mesh" || tool === "studio_product_mesh"
					? nextStepAfterGenerateProductMesh(glb || undefined)
					: nextStepAfterGenerateMesh(glb || undefined);
			break;
		}
		case "editor_animate_scene": {
			out.nextStep = nextStepAfterAnimateScene(
				typeof out.url === "string" ? out.url : undefined,
			);
			break;
		}
		case "editor_upscale_video": {
			out.nextStep = nextStepAfterUpscaleVideo(
				typeof out.url === "string" ? out.url : undefined,
			);
			break;
		}
		case "editor_compose_image": {
			out.nextStep = nextStepAfterComposeImage(out);
			break;
		}
		case "editor_generate_image": {
			const first =
				Array.isArray(out.kept) && out.kept[0] && typeof out.kept[0] === "object"
					? (out.kept[0] as { url?: string })
					: null;
			const url =
				(first && typeof first.url === "string" && first.url) ||
				(typeof out.url === "string" ? out.url : undefined);
			out.nextStep = nextStepAfterStillKept(url);
			break;
		}
		case "queue_qc_render": {
			const qid = typeof out.queueItemId === "string" ? out.queueItemId : "";
			const verdict = out.verdict && typeof out.verdict === "object"
				? (out.verdict as { pass?: boolean; quick?: boolean })
				: {};
			const pass = verdict.pass === true;
			out.nextStep = pass
				? {
						workflow: "template-publish",
						step: 6,
						label:
							verdict.quick === true
								? "QC passed, but the layout was not looked at: look at the video, then generate social copy and ask the user to approve"
								: "QC passed — generate social copy, then ask the user to approve",
						tool: "generate_social_meta",
						args: qid ? { queueItemId: qid } : {},
						remaining: "queue_approve once the user says yes → queue_auto_schedule",
						workflowDoc: PUBLISH_WORKFLOW_URI,
					}
				: {
						workflow: "template-publish",
						step: 5,
						label: "QC failed — fix the layout and re-render; do not approve",
						tool: "editor_state",
						args: {},
						remaining: "fix → generate_run → queue_qc_render",
						workflowDoc: PUBLISH_WORKFLOW_URI,
					};
			break;
		}
		default:
			// Read-only editor tools describe state; they have no next step to suggest.
			if (
				tool.startsWith("editor_") &&
				tool !== "editor_state" &&
				tool !== "editor_get_clip" &&
				tool !== "editor_history"
			) {
				const next = nextStepAfterEditorEdit(tool, out);
				if (next) out.nextStep = next;
			}
			break;
	}
	return out;
}
