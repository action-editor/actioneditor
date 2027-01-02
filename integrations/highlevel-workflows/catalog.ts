/**
 * What this integration offers HighLevel's workflow builder: every trigger and
 * every action, with the sample JSON HighLevel builds a workflow's variables
 * and filters from. Pure data, no imports: the marketplace setup script
 * (scripts/highlevel-workflow-modules.ts), the routes and the settings page all
 * read it, so the code and the portal cannot drift apart.
 *
 * The keys are permanent
 * once a trigger or action is published in the marketplace app.
 */

/**
 * Whose things a dynamic field lists. HighLevel tells an address which location asks only for a field of its type
 * "Dynamic", and takes one of those per entry: an entry's lists are that one field (modules.ts), answered by options.ts.
 */
export type OptionsSource =
	| "templates"
	| "pipelines"
	| "social_accounts"
	| "feeds"
	| "voices"
	| "folders"
	| "saved_calls"
	// What the location may run on and save to: its own connections, the agency's when its agency pays, and a paid run where those are on.
	| "ai_keys"
	| "run_on"
	| "save_to";

export interface Choice {
	label: string;
	value: string;
}

/**
 * What the later steps of a workflow can use of a trigger's payload or a step's answer, by field, with the name they see
 * (HighLevel: "custom variables"). HighLevel offers nothing that is not listed.
 */
export type Variables = Readonly<Record<string, string>>;

export interface TriggerFilter {
	/** The payload field it compares. */
	field: string;
	title: string;
	type: "select" | "multiselect" | "dynamic";
	options?: Choice[];
	dynamic?: OptionsSource;
}

export interface TriggerDef {
	key: string;
	name: string;
	description: string;
	filters: TriggerFilter[];
	/** Every field a fire sends, with example values. */
	sample: Record<string, unknown>;
	variables: Variables;
}

export interface ActionField {
	key: string;
	label: string;
	type: "string" | "textarea" | "number" | "select" | "multiselect" | "toggle" | "dynamic" | "dynamic-multi";
	required?: boolean;
	options?: Choice[];
	dynamic?: OptionsSource;
	help?: string;
}

export interface ActionDef {
	key: string;
	name: string;
	description: string;
	fields: ActionField[];
	/** True when the work can outlast the call: the step pauses until it ends (when resume is set up). */
	long: boolean;
	/** It only tells how things stand: a workflow run with no other step of ours than this costs nothing (run-fee.ts). */
	free?: true;
	/** The response's fields beside `ok`, `branchId` and `reason`, with example values. */
	sample: Record<string, unknown>;
	variables: Variables;
}

/** The branches every action answers on. `done` is the normal path. */
export const ACTION_BRANCHES = [
	{ id: "done", name: "Done" },
	{ id: "limit_reached", name: "Limit reached" },
	{ id: "failed", name: "Failed" },
] as const;
export type ActionBranch = (typeof ACTION_BRANCHES)[number]["id"];

export const PLATFORM_CHOICES: Choice[] = [
	{ label: "TikTok", value: "tiktok" },
	{ label: "YouTube", value: "youtube" },
	{ label: "Instagram", value: "instagram" },
	{ label: "Facebook", value: "facebook" },
	{ label: "LinkedIn", value: "linkedin" },
	{ label: "X", value: "x" },
	{ label: "Pinterest", value: "pinterest" },
	{ label: "Threads", value: "threads" },
	{ label: "Bluesky", value: "bluesky" },
	{ label: "Google Business", value: "google" },
];

/** The languages `translate` speaks (Kokoro's). */
export const LANGUAGE_CHOICES: Choice[] = [
	{ label: "English", value: "en" },
	{ label: "Spanish", value: "es" },
	{ label: "French", value: "fr" },
	{ label: "Hindi", value: "hi" },
	{ label: "Italian", value: "it" },
	{ label: "Japanese", value: "ja" },
	{ label: "Portuguese", value: "pt" },
	{ label: "Chinese", value: "zh" },
];

/**
 * The three fields a step uses to say whose resources it runs on. Their choices are the location's
 * own connections, the agency's when its agency absorbs the cost, and this site's own machines and AI
 * where paid runs are on (options.ts, paid.ts). Left empty, a step runs on the location's own
 * connection when it has one, else the agency's, never as a paid run, and saves to the location's
 * HighLevel media library. No choice saves to this site's storage.
 *
 * These texts and the actions' descriptions are typed into HighLevel's portal once, for every
 * location: they have to be true where paid runs are on and where they are not. The portal refuses
 * a description that names HighLevel.
 */
const AI_KEY_FIELD: ActionField = {
	key: "aiKey",
	label: "AI key",
	type: "dynamic",
	dynamic: "ai_keys",
	help: "Whose Claude, OpenAI or Gemini key writes this, or no key: the open models on the machine it runs on write it. Or, where offered, Action Editor's AI for a price for each finished run. Empty = automatic: this location's own key, else the agency's, else no key, never a paid run. On Action Editor's machines not every step can do without a key: the app's settings name those that can.",
};
const RUN_ON_FIELD: ActionField = {
	key: "runOn",
	label: "Where it runs",
	type: "dynamic",
	dynamic: "run_on",
	help: "Whose Hugging Face Space, Clore or SaladCloud machines do the work, or, where offered, Action Editor's machines for a price for each finished run. Empty = automatic: this location's own, else the agency's, never a paid run. When many contacts reach a paid step at once, put a Drip step before it.",
};
const SAVE_TO_FIELD: ActionField = {
	key: "saveTo",
	label: "Where to save",
	type: "dynamic",
	dynamic: "save_to",
	help: "Empty = this location's HighLevel media library. Or a Hugging Face bucket of this location's or the agency's.",
};

/** Minutes before a scheduled post that `post_upcoming` can fire. */
export const UPCOMING_MINUTES = [15, 60, 1440] as const;

const common = { event: "video_ready_for_review", occurredAt: "2026-12-11T09:00:00.000Z", accountEmail: "owner@example.com" };
const COMMON_VARIABLES: Variables = { accountEmail: "Account email", occurredAt: "Happened at" };

export const TRIGGERS: readonly TriggerDef[] = [
	{
		key: "video_ready_for_review",
		name: "Video ready for review",
		description: "A generated video entered the review queue.",
		filters: [{ field: "pipelineId", title: "Pipeline", type: "dynamic", dynamic: "pipelines" }],
		sample: {
			...common,
			videoId: "6f1c2b9e-0000-4000-8000-000000000001",
			title: "3 hooks that doubled our views",
			pipelineId: "b1d2c3e4-0000-4000-8000-000000000002",
			pipelineName: "Weekly shorts",
			templateId: "tpl_123",
			previewUrl: "https://www.example.com/p/abc",
			thumbnailUrl: "https://cdn.example.com/thumb.jpg",
			durationSec: 42,
		},
		// Not thumbnailUrl: no fire has one yet.
		variables: {
			videoId: "Video id",
			title: "Title",
			previewUrl: "Preview link",
			durationSec: "Length in seconds",
			pipelineId: "Pipeline id",
			pipelineName: "Pipeline name",
			templateId: "Template id",
			...COMMON_VARIABLES,
		},
	},
	{
		key: "video_reviewed",
		name: "Video approved or rejected",
		description: "Someone approved or rejected a video in the review queue.",
		filters: [
			{ field: "pipelineId", title: "Pipeline", type: "dynamic", dynamic: "pipelines" },
			{
				field: "decision",
				title: "Decision",
				type: "select",
				options: [
					{ label: "Approved", value: "approved" },
					{ label: "Rejected", value: "rejected" },
				],
			},
		],
		sample: {
			...common,
			event: "video_reviewed",
			videoId: "6f1c2b9e-0000-4000-8000-000000000001",
			title: "3 hooks that doubled our views",
			decision: "approved",
			decidedBy: "owner@example.com",
			pipelineId: "b1d2c3e4-0000-4000-8000-000000000002",
		},
		variables: { videoId: "Video id", title: "Title", decision: "Decision", decidedBy: "Decided by", pipelineId: "Pipeline id", ...COMMON_VARIABLES },
	},
	{
		key: "post_published",
		name: "Post published",
		description: "A post went out on a social account.",
		filters: [
			{ field: "platform", title: "Platform", type: "multiselect", options: PLATFORM_CHOICES },
			{ field: "accountId", title: "Account", type: "dynamic", dynamic: "social_accounts" },
		],
		sample: {
			...common,
			event: "post_published",
			postId: "6f1c2b9e-0000-4000-8000-000000000001",
			platform: "tiktok",
			accountId: "acc_1",
			accountName: "@brand",
			postUrl: "https://www.tiktok.com/@brand/video/1",
			caption: "3 hooks that doubled our views #shorts",
			videoId: "6f1c2b9e-0000-4000-8000-000000000001",
		},
		variables: {
			videoId: "Video id",
			platform: "Platform",
			accountName: "Account name",
			accountId: "Account id",
			postUrl: "Post link",
			caption: "Caption",
			...COMMON_VARIABLES,
		},
	},
	{
		key: "post_failed",
		name: "Post failed",
		description: "A post failed after its retries.",
		filters: [{ field: "platform", title: "Platform", type: "multiselect", options: PLATFORM_CHOICES }],
		sample: {
			...common,
			event: "post_failed",
			postId: "6f1c2b9e-0000-4000-8000-000000000001",
			platform: "youtube",
			accountId: "acc_2",
			accountName: "Brand channel",
			error: "The account needs to be reconnected.",
			videoId: "6f1c2b9e-0000-4000-8000-000000000001",
		},
		variables: { videoId: "Video id", platform: "Platform", accountName: "Account name", accountId: "Account id", error: "Error", ...COMMON_VARIABLES },
	},
	{
		key: "render_finished",
		name: "Render finished",
		description: "A template render or export ended, done or failed.",
		filters: [
			{
				field: "status",
				title: "Status",
				type: "select",
				options: [
					{ label: "Done", value: "done" },
					{ label: "Failed", value: "failed" },
				],
			},
			{
				field: "format",
				title: "Format",
				type: "multiselect",
				options: [
					{ label: "Video", value: "video" },
					{ label: "GIF", value: "gif" },
					{ label: "Image", value: "image" },
				],
			},
		],
		sample: {
			...common,
			event: "render_finished",
			jobId: "6f1c2b9e-0000-4000-8000-000000000003",
			templateId: "tpl_123",
			status: "done",
			format: "video",
			fileUrl: "https://cdn.example.com/render.mp4",
			durationSec: 42,
			error: "",
		},
		variables: {
			fileUrl: "File link",
			status: "Status",
			format: "Format",
			durationSec: "Length in seconds",
			error: "Error",
			templateId: "Template id",
			jobId: "Job id",
			...COMMON_VARIABLES,
		},
	},
	{
		key: "clip_ideas_ready",
		name: "New clip ideas",
		description: "Clip ideas were generated from a source.",
		filters: [{ field: "pipelineId", title: "Pipeline", type: "dynamic", dynamic: "pipelines" }],
		sample: {
			...common,
			event: "clip_ideas_ready",
			jobId: "6f1c2b9e-0000-4000-8000-000000000004",
			sourceId: "lib_1",
			pipelineId: "b1d2c3e4-0000-4000-8000-000000000002",
			count: 2,
			ideas: [
				{ title: "The one mistake", startSec: 12.5, endSec: 41, score: 0.91 },
				{ title: "Why it works", startSec: 80, endSec: 112, score: 0.84 },
			],
		},
		variables: { count: "How many", ideas: "Ideas", sourceId: "Source id", pipelineId: "Pipeline id", jobId: "Job id", ...COMMON_VARIABLES },
	},
	{
		key: "source_transcribed",
		name: "Source transcribed",
		description: "A source finished transcription.",
		filters: [],
		sample: {
			...common,
			event: "source_transcribed",
			jobId: "6f1c2b9e-0000-4000-8000-000000000005",
			sourceId: "lib_1",
			title: "Podcast episode 12",
			wordCount: 5210,
			durationSec: 1830,
			textPreview: "Welcome back to the show…",
		},
		variables: {
			sourceId: "Source id",
			title: "Title",
			wordCount: "Words",
			durationSec: "Length in seconds",
			textPreview: "Start of the text",
			jobId: "Job id",
			...COMMON_VARIABLES,
		},
	},
	{
		key: "feed_item_new",
		name: "New RSS item",
		description: "A watched RSS feed has a new item.",
		filters: [{ field: "feedId", title: "Feed", type: "dynamic", dynamic: "feeds" }],
		sample: {
			...common,
			event: "feed_item_new",
			feedId: "b1d2c3e4-0000-4000-8000-000000000006",
			feedName: "Company blog",
			itemTitle: "We launched a new product",
			itemUrl: "https://example.com/blog/launch",
			summary: "Today we…",
			publishedAt: "2026-12-11T08:30:00.000Z",
		},
		variables: {
			itemTitle: "Item title",
			itemUrl: "Item link",
			summary: "Summary",
			publishedAt: "Published at",
			feedName: "Feed name",
			feedId: "Feed id",
			...COMMON_VARIABLES,
		},
	},
	{
		key: "post_upcoming",
		name: "Scheduled post coming up",
		description: "A scheduled post is due soon (15 minutes, 1 hour or 1 day before, per the filter).",
		filters: [
			{ field: "platform", title: "Platform", type: "multiselect", options: PLATFORM_CHOICES },
			{
				field: "minutesBefore",
				title: "How long before",
				type: "select",
				options: [
					{ label: "15 minutes", value: "15" },
					{ label: "1 hour", value: "60" },
					{ label: "1 day", value: "1440" },
				],
			},
		],
		sample: {
			...common,
			event: "post_upcoming",
			postId: "6f1c2b9e-0000-4000-8000-000000000001",
			platform: "instagram",
			title: "3 hooks that doubled our views",
			scheduledAt: "2026-12-11T15:00:00.000Z",
			previewUrl: "https://www.example.com/p/abc",
			minutesBefore: "60",
		},
		// A post's id is its video's, and that is what the steps ask for.
		variables: {
			postId: "Video id",
			title: "Title",
			platform: "Platform",
			scheduledAt: "Goes out at",
			minutesBefore: "Minutes before",
			previewUrl: "Preview link",
			...COMMON_VARIABLES,
		},
	},
	{
		key: "storage_threshold",
		name: "Storage almost full",
		description: "The account passed 80% or 95% of its storage.",
		filters: [
			{
				field: "level",
				title: "Level",
				type: "select",
				options: [
					{ label: "80%", value: "80" },
					{ label: "95%", value: "95" },
				],
			},
		],
		sample: { ...common, event: "storage_threshold", usedBytes: 4_200_000_000, limitBytes: 5_000_000_000, percent: 84, level: "80" },
		variables: { percent: "Percent used", level: "Level", usedBytes: "Used (bytes)", limitBytes: "Limit (bytes)", ...COMMON_VARIABLES },
	},
	{
		key: "plan_changed",
		name: "Plan changed",
		description: "The account's plan started, renewed, failed a payment, was cancelled, or a prepaid month is about to end.",
		filters: [
			{
				field: "change",
				title: "Change",
				type: "multiselect",
				options: [
					{ label: "Started", value: "started" },
					{ label: "Renewed", value: "renewed" },
					{ label: "Payment failed", value: "payment_failed" },
					{ label: "Cancelled", value: "cancelled" },
					{ label: "Ending soon", value: "ending" },
				],
			},
		],
		sample: { ...common, event: "plan_changed", plan: "STARTER", change: "started", periodEnd: "2027-01-11T09:00:00.000Z" },
		variables: { plan: "Plan", change: "Change", periodEnd: "Period ends", ...COMMON_VARIABLES },
	},
];

/** Why a step took the branch Limit reached or Failed. */
const REASON_VARIABLE: Variables = { reason: "Reason" };

export const ACTIONS: readonly ActionDef[] = [
	{
		key: "render_template",
		name: "Render a template",
		description:
			"Render one saved template to a video, GIF or image. Runs on the Hugging Face, Clore or SaladCloud machines you or your agency connected in the app's settings (Where the work runs), or, where offered, on Action Editor's machines for a price for each finished run. With neither it takes Limit reached.",
		fields: [
			{ key: "templateId", label: "Template", type: "dynamic", dynamic: "templates", required: true },
			{
				key: "format",
				label: "Format",
				type: "select",
				options: [
					{ label: "Video (MP4)", value: "mp4" },
					{ label: "GIF", value: "gif" },
					{ label: "Image (PNG)", value: "png" },
				],
			},
			{
				key: "quality",
				label: "Quality",
				type: "select",
				options: ["480p", "720p", "1080p", "4k"].map((q) => ({ label: q, value: q })),
			},
			RUN_ON_FIELD,
			SAVE_TO_FIELD,
		],
		long: true,
		sample: { jobId: "6f1c2b9e-0000-4000-8000-000000000003", fileUrl: "https://cdn.example.com/render.mp4", status: "done" },
		variables: { fileUrl: "File link", status: "Status", jobId: "Job id", ...REASON_VARIABLE },
	},
	{
		key: "generate_pipeline_videos",
		name: "Generate videos in a pipeline",
		description:
			"Render a pipeline's Merge Data rows into videos that land in its review queue. Leave How many empty for every row. Each contact that gets here starts a new run of the same rows. Runs on the Hugging Face, Clore or SaladCloud machines you or your agency connected in the app's settings (Where the work runs), or, where offered, on Action Editor's machines for a price for each finished run. With neither it takes Limit reached.",
		fields: [
			{ key: "pipelineId", label: "Pipeline", type: "dynamic", dynamic: "pipelines", required: true },
			{ key: "count", label: "How many rows (empty = all)", type: "number" },
			RUN_ON_FIELD,
			SAVE_TO_FIELD,
		],
		long: true,
		sample: {
			jobId: "6f1c2b9e-0000-4000-8000-000000000007",
			status: "done",
			count: 2,
			videoId: "6f1c2b9e-0000-4000-8000-000000000001",
			videoUrl: "https://cdn.example.com/video-1.mp4",
			videoIds: ["6f1c2b9e-0000-4000-8000-000000000001", "6f1c2b9e-0000-4000-8000-000000000002"],
			problems: "",
		},
		variables: {
			count: "Videos made",
			videoId: "First video's id",
			videoUrl: "First video's link",
			videoIds: "All video ids",
			problems: "Problems",
			status: "Status",
			jobId: "Job id",
			...REASON_VARIABLE,
		},
	},
	{
		key: "add_source",
		name: "Add a source from a link",
		description: "Add a video, audio, image or document from a public link to the library, and optionally transcribe it. Transcribing runs on the Hugging Face, Clore or SaladCloud machines you or your agency connected in the app's settings (Where the work runs), or, where offered, on Action Editor's machines for a price for each finished run. A link to another site is downloaded by your own computer, so keep Action Editor open in a tab or the desktop app; a link to a file in your media library needs neither.",
		fields: [
			{ key: "url", label: "Link", type: "string", required: true },
			{ key: "name", label: "Name", type: "string" },
			{
				key: "mediaType",
				label: "Kind",
				type: "select",
				options: [
					{ label: "Video", value: "video" },
					{ label: "Audio", value: "audio" },
					{ label: "Image", value: "image" },
					{ label: "Document", value: "document" },
				],
			},
			{ key: "transcribe", label: "Transcribe it", type: "toggle" },
			{ key: "folderId", label: "Folder", type: "dynamic", dynamic: "folders" },
			{ key: "pipelineId", label: "Pipeline", type: "dynamic", dynamic: "pipelines" },
			{ ...RUN_ON_FIELD, label: "Where transcribing runs" },
			SAVE_TO_FIELD,
		],
		long: true,
		sample: { sourceId: "lib_1", title: "Product demo", url: "https://cdn.example.com/demo.mp4", jobId: "" },
		variables: { sourceId: "Source id", title: "Title", url: "Link", jobId: "Job id", ...REASON_VARIABLE },
	},
	{
		key: "review_video",
		name: "Approve or reject a video",
		description: "Approve or reject a video in the review queue. Rejecting removes it from the queue.",
		fields: [
			{ key: "videoId", label: "Video id", type: "string", required: true },
			{
				key: "decision",
				label: "Decision",
				type: "select",
				required: true,
				options: [
					{ label: "Approve", value: "approve" },
					{ label: "Reject", value: "reject" },
				],
			},
			{ key: "accountIds", label: "Accounts to post to (approve)", type: "dynamic-multi", dynamic: "social_accounts" },
		],
		long: false,
		sample: { videoId: "6f1c2b9e-0000-4000-8000-000000000001", status: "approved" },
		variables: { videoId: "Video id", status: "Status", ...REASON_VARIABLE },
	},
	{
		key: "post_video",
		name: "Publish or schedule a post",
		description:
			"Post a queued video, or a video file by its link, to social accounts now or at a set time (ISO 8601 with a time zone).",
		fields: [
			{ key: "videoId", label: "Video id (or leave empty and give a link)", type: "string" },
			{ key: "videoUrl", label: "Video link", type: "string" },
			{ key: "accountIds", label: "Accounts", type: "dynamic-multi", dynamic: "social_accounts", required: true },
			{ key: "caption", label: "Caption", type: "textarea" },
			{ key: "pipelineId", label: "Pipeline (for a link)", type: "dynamic", dynamic: "pipelines" },
			{ key: "scheduledFor", label: "Time (empty = now)", type: "string", help: "e.g. 2027-12-24T15:00:00-05:00" },
		],
		long: false,
		sample: { videoId: "6f1c2b9e-0000-4000-8000-000000000001", status: "scheduled", scheduledFor: "2026-12-24T20:00:00.000Z" },
		variables: { videoId: "Video id", status: "Status", scheduledFor: "Scheduled for", ...REASON_VARIABLE },
	},
	{
		key: "write_social_copy",
		name: "Write a caption",
		description: "Write platform-specific social copy (title, description, hashtags) for a queued video and save it on the video. Needs a machine (a Hugging Face Space on CPU Basic is enough) that you or your agency connected in the app's settings (Where the work runs), or, where offered, Action Editor's machines and AI for a price for each finished run. Without one it takes Limit reached. An AI key (Claude, OpenAI or Gemini) is optional: without it the open models on the machine write the text, which takes minutes.",
		fields: [
			{ key: "videoId", label: "Video id", type: "string", required: true },
			{ key: "platforms", label: "Platforms", type: "multiselect", options: PLATFORM_CHOICES },
			AI_KEY_FIELD,
			RUN_ON_FIELD,
		],
		long: true,
		sample: { videoId: "6f1c2b9e-0000-4000-8000-000000000001", title: "3 hooks that doubled our views", caption: "…", hashtags: "#shorts #marketing" },
		variables: { videoId: "Video id", title: "Title", caption: "Caption", hashtags: "Hashtags", ...REASON_VARIABLE },
	},
	{
		key: "generate_clip_ideas",
		name: "Generate clip ideas",
		description: "Find clip ideas in a transcribed source. Transcribe it first (Add a source → Transcribe it). Needs a machine (a Hugging Face Space on CPU Basic is enough) that you or your agency connected in the app's settings (Where the work runs), or, where offered, Action Editor's machines and AI for a price for each finished run. Without one it takes Limit reached. An AI key (Claude, OpenAI or Gemini) is optional: without it the open models on the machine find the ideas, which takes minutes.",
		fields: [
			{ key: "sourceId", label: "Source id", type: "string", required: true },
			{ key: "count", label: "How many", type: "number" },
			{ key: "pipelineId", label: "Pipeline", type: "dynamic", dynamic: "pipelines" },
			AI_KEY_FIELD,
			RUN_ON_FIELD,
		],
		long: true,
		sample: { count: 2, ideas: [{ title: "The one mistake", startSec: 12.5, endSec: 41, score: 0.91 }] },
		variables: { count: "How many", ideas: "Ideas", ...REASON_VARIABLE },
	},
	{
		key: "narrate",
		name: "Narrate text",
		description: "Turn up to 400 characters of text into speech with one of the account's voices and return the audio file's link. Runs on the Hugging Face, Clore or SaladCloud machines you or your agency connected in the app's settings (Where the work runs), or, where offered, on Action Editor's machines for a price for each finished run. With neither it takes Limit reached.",
		fields: [
			{ key: "text", label: "Text", type: "textarea", required: true },
			{ key: "speed", label: "Speed (0.5–2)", type: "number" },
			{ key: "voiceId", label: "Voice", type: "dynamic", dynamic: "voices" },
			RUN_ON_FIELD,
			SAVE_TO_FIELD,
		],
		long: true,
		sample: { audioUrl: "https://cdn.example.com/voice.mp3" },
		variables: { audioUrl: "Audio link", ...REASON_VARIABLE },
	},
	{
		key: "translate",
		name: "Translate text",
		description: "Translate text into one or more languages. Written with the AI key (Claude, OpenAI or Gemini) you or your agency connected in the app's settings (Where the work runs), or without one by the open models on the machine connected there, or, where offered, by Action Editor's AI for a price for each finished run. With none of these it takes Limit reached.",
		fields: [
			{ key: "text", label: "Text", type: "textarea", required: true },
			{ key: "languages", label: "Languages", type: "multiselect", required: true, options: LANGUAGE_CHOICES },
			{ key: "source", label: "From (empty = detect)", type: "select", options: LANGUAGE_CHOICES, help: "The language the text is in. Choose it when you know it: a short text is not always enough to tell." },
			AI_KEY_FIELD,
		],
		// Without an AI key a machine makes it, for minutes.
		long: true,
		sample: { results: [{ language: "es", text: "Hola" }], text: "Hola" },
		variables: { text: "Translated text", results: "Results", ...REASON_VARIABLE },
	},
	{
		key: "run_saved_call",
		name: "Run a saved call",
		description: "Run one of the account's saved Run later calls now, on whatever that call needs (an AI key, Hugging Face, Clore or SaladCloud) as you or your agency connected it in the app's settings (Where the work runs). It never uses Action Editor's machines or AI.",
		fields: [
			{ key: "scheduledId", label: "Saved call", type: "dynamic", dynamic: "saved_calls", required: true },
			AI_KEY_FIELD,
			RUN_ON_FIELD,
			SAVE_TO_FIELD,
		],
		long: true,
		sample: { result: {} },
		variables: { ...REASON_VARIABLE },
	},
	{
		key: "account_status",
		name: "Get account status",
		description: "Read the account's plan, storage and queue counts.",
		fields: [{ key: "pipelineId", label: "Pipeline (empty = all)", type: "dynamic", dynamic: "pipelines", help: "Whose videos are counted: those in review, scheduled and failed." }],
		long: false,
		free: true,
		sample: {
			plan: "STARTER",
			paid: true,
			storageUsedBytes: 1_200_000_000,
			storageLimitBytes: 5_000_000_000,
			queueReviewing: 3,
			queueScheduled: 5,
			queueFailed: 0,
		},
		variables: {
			queueReviewing: "Videos in review",
			queueScheduled: "Videos scheduled",
			queueFailed: "Videos failed",
			plan: "Plan",
			paid: "Paid",
			storageUsedBytes: "Storage used (bytes)",
			storageLimitBytes: "Storage limit (bytes)",
			...REASON_VARIABLE,
		},
	},
];

export function triggerDef(key: string): TriggerDef | null {
	return TRIGGERS.find((t) => t.key === key) ?? null;
}

export function actionDef(key: string): ActionDef | null {
	return ACTIONS.find((a) => a.key === key) ?? null;
}
