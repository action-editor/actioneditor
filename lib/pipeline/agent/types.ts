/**
 * Pipeline Qwen author: settings, plan JSON, and work-graph jobs.
 * Lives on generation_settings.agent — not inside bulkGenerate.
 */

import type { StyleRecipe } from "@/lib/ai-director/style-recipes";
import type { SubtitleSettings } from "@/lib/caption/subtitle-builder";

export type PipelineAgentPublish =
	| "review"
	| "post_now"
	| "next_slot"
	| "scheduled_for";

export type PipelineAgentPhase = "plan" | "harvest" | null;

export type TeachingForm =
	| "slideshow"
	| "talking_avatar"
	| "broll_vo"
	| "clip_wrap"
	| "screen_steps";

export type PipelineAgentJobKind =
	| "extract"
	| "ocr"
	| "svg"
	| "txt2img"
	| "i2v"
	| "t2v"
	| "generate_run"
	| "social_meta"
	| "qc";

export interface PipelineAgentSlot {
	hour: number;
	minute: number;
	/** When this pipeline first saved this HH:MM. FCFS seniority. */
	claimedAt: string;
}

export interface PipelineAgentWorkGraph {
	jobIds: string[];
	phase: "plan" | "harvest";
	plannedAt: string;
	kinds?: PipelineAgentJobKind[];
	/** Remaining new footage idea groups this wake may still persist (legacy sum). */
	ideasQuota?: number;
	/** Remaining own-brand footage ideas this wake may still persist. */
	brandIdeasQuota?: number;
}

/** Persisted when a booked hour first comes due so leftovers drain after the clock moves. */
export interface PipelineAgentQueuedSlot {
	hour: number;
	minute: number;
	dayKey: string;
	claimedAt: string;
}

/**
 * One Auto generation or Auto post wake the owner chose to skip from the
 * bottom bar's Upcoming list. `at` is the
 * start of the wake's hour; mintAgentWakes does not mint a wake there.
 */
export interface PipelineAgentSkippedWake {
	kind: "generate" | "post";
	at: string;
}

/**
 * Auto generation and/or Auto post held from the bottom bar's Upcoming list
 * (or the pipeline's settings) until resumed. The schedule itself is kept;
 * mintAgentWakes mints no wake of a paused kind, and the wakes are not
 * projected. `generate` also holds the "generate before each post" wakes.
 */
export interface PipelineAgentPausedWakes {
	generate?: boolean;
	post?: boolean;
}

/** Shared clock: generate wakes and posting wakes each have their own. */
export interface PipelineAgentSchedule {
	enabled: boolean;
	timezone: string;
	slots: PipelineAgentSlot[];
	/** 0=Sunday … 6=Saturday. Empty / missing means every day. */
	activeDays: number[];
	lastWakeAt: string | null;
	queuedSlot?: PipelineAgentQueuedSlot | null;
}

export interface PipelineAgentPostingSettings extends PipelineAgentSchedule {
	publish: PipelineAgentPublish;
	autoApprove: boolean;
	accountIds: string[];
	/** Days to wait after a posting wake before scheduling (`publish: scheduled_for`). */
	delayDays: number;
	/** Extra hours to wait after a posting wake. */
	delayHours: number;
}

export type PipelineDocumentTreatment = "slideshow" | "storyline";

export type PipelineAgentCtaKind =
	| "visit_website"
	| "comment"
	| "like"
	| "share"
	| "buy"
	| "subscribe"
	| "join"
	| "follow"
	| "save"
	| "custom";

export interface PipelineAgentCta {
	kind?: PipelineAgentCtaKind;
	url?: string;
	message?: string;
	commentWord?: string;
	/** Saved short link. The public URL is copied onto `url`. */
	shortLinkId?: string;
	/** Saved workspace affiliate program. The chosen URL is copied onto `url`. */
	affiliateLinkId?: string;
	/**
	 * Which URL of that program to promote: `"signup"` or a landing-page id.
	 * Absent means the program's main affiliate link.
	 */
	affiliateTargetId?: string;
}

export interface PipelineAgentSettings extends PipelineAgentSchedule {
	lastPhase: PipelineAgentPhase;
	/** Legacy alias (1–20) of brandIdeasPerRun, for old readers. */
	ideasPerRun: number;
	/** Ideas this wake: documents/RSS first, then footage (1–20). */
	brandIdeasPerRun: number;
	/** Mirrored from `posting` so older MCP/schema paths still read. */
	publish: PipelineAgentPublish;
	autoApprove: boolean;
	accountIds: string[];
	delayDays: number;
	delayHours: number;
	workGraph?: PipelineAgentWorkGraph | null;
	notes?: string;
	/**
	 * The saved Research list that steers this pipeline's Clip Ideas: a
	 * reference only. The machine that runs the job reads the list (the
	 * account's for "account", the browser's for "device") and builds the style
	 * line from it (lib/inspiration/clip-steer.ts).
	 */
	steerList?: { where: "device" | "account"; listId: string } | null;
	/** RSS / document-slice ids already used in a plan. */
	plannedItemIds?: string[];
	posting: PipelineAgentPostingSettings;
	/** How new PDF/text slices become videos. Existing Module rows are left alone. */
	documentTreatment?: PipelineDocumentTreatment;
	cta?: PipelineAgentCta;
	/** Speak slideshow decks (Kokoro). Default off; storyline / clip-wrap skip. */
	narrateSlides?: boolean;
	/**
	 * Burn karaoke word highlighting when the video has clip audio or a
	 * generated voice. Style lives on {@link karaoke}.
	 */
	karaokeCaptions?: boolean;
	/** Preset, animation, colors, and font for Auto karaoke captions. */
	karaoke?: SubtitleSettings;
	/**
	 * Music under a narrated slideshow: auto lays a calm library track and
	 * ducks it under the voice; none leaves the mix as built. A soundtrack on
	 * the template always wins.
	 */
	musicBed?: "auto" | "none";
	/**
	 * How strongly titles, hooks and social copy may put things, 1 (most
	 * careful) to 5 (boldest); 3 is the standard. lib/pipeline/agent/claim-strength.ts.
	 */
	claimStrength?: 1 | 2 | 3 | 4 | 5;
	/**
	 * Add one clip idea per video that joins a hook, a body and a payoff from
	 * different places in it (lib/ai-director/brand-clip-board.ts). Off by default.
	 */
	joinedClipIdeas?: boolean;
	/**
	 * Make brand clip ideas from the file's cards and the links between them
	 * (lib/cards/ideas.ts) instead of a fresh read of the whole transcript.
	 * Faster; skips the detector's quality passes. Off by default.
	 */
	cardIdeas?: boolean;
	/**
	 * The video style the Director uses on this pipeline: a recipe id from
	 * lib/ai-director/style-recipes.ts or one of `savedStyles`. Empty or "auto"
	 * lets it choose from what the sources can fill, or write its own.
	 */
	style?: string;
	/** Styles written on this pipeline (by the Director or a user) and kept for reuse. */
	savedStyles?: StyleRecipe[];
	/**
	 * Minutes before each posting slot to start a generate wake.
	 * Used when After videos is not Leave in review.
	 */
	generateLeadMinutes?: number;
	/** Daily avatar stills and reels. Off unless a pipeline opts in. */
	avatarLooks?: AvatarLooksSettings;
	/** Wakes skipped from Upcoming. Past entries are dropped when normalized. */
	skipWakes?: PipelineAgentSkippedWake[];
	/** Kinds of wake held until resumed. Absent means none. */
	pausedWakes?: PipelineAgentPausedWakes;
	/** Light for generated photos. Off leaves the prompt unchanged. */
	photoTimeOfDay?: PhotoTimeOfDaySettings;
}

export const PHOTO_TIMES_OF_DAY = [
	"sunrise",
	"morning",
	"midday",
	"afternoon",
	"evening",
	"sunset",
	"night",
] as const;

export type PhotoTimeOfDay = (typeof PHOTO_TIMES_OF_DAY)[number];

export interface PhotoTimeOfDaySettings {
	enabled: boolean;
	/** generated follows the pipeline clock. set always uses `value`. */
	source: "generated" | "set";
	value: PhotoTimeOfDay;
}

export interface AvatarLooksSettings {
	enabled: boolean;
	imagesPerRun: number;
	videosPerRun: number;
	videoMode: "i2v" | "talking";
	talkingPoints: string;
	/** When off, every look that day keeps the anchor outfit. */
	varyClothes: boolean;
}

export interface PlannerSourceFile {
	fileId: string;
	sourceId?: string;
	provider?: string;
	name: string;
	url?: string;
	contentType?: string;
}

export interface PlannerTextBlock {
	id: string;
	kind: "pdf" | "text" | "rss" | "website" | "transcript" | "photos";
	title: string;
	text: string;
	url?: string;
	publishedAt?: string;
	enclosureUrl?: string;
	needsOcr?: boolean;
	imageUrls?: string[];
}

export interface PlannerGathered {
	notes: string;
	blocks: PlannerTextBlock[];
	/** Files with saved words whose remaining chunks are still running. */
	partialTranscriptIds?: string[];
	footage: PlannerSourceFile[];
	ocrCandidates: PlannerSourceFile[];
	rssChecked: boolean;
	rssError?: string;
	websiteChecked?: boolean;
	websiteError?: string;
}

export interface PipelinePlanGroup {
	name: string;
	role?: string;
	ratios?: string[];
	cloneFromSelected?: boolean;
}

export interface PipelinePlanRow {
	/** Stable group id (`idea_*` / `slice_*`) so upserts do not mint a new group. */
	groupId?: string;
	groupName?: string;
	values: Record<string, string>;
	teachingForm?: TeachingForm;
	clipSrc?: string;
	imageUrls?: string[];
	sourceText?: string;
}

export interface PipelinePlanJob {
	kind: PipelineAgentJobKind;
	prompt?: string;
	imageUrl?: string;
	fileId?: string;
	images?: string[];
	/** When set, generate_run renders these (group, ratio) slots instead of selectedGroupId. */
	slots?: Array<{ groupId: string; ratioId: string }>;
	narrateSlides?: boolean;
	voiceId?: string;
	/** Slideshow still job: which group / planned slide to patch when the image lands. */
	groupId?: string;
	slideIndex?: number;
}

export interface PipelinePlan {
	groups: PipelinePlanGroup[];
	rows: PipelinePlanRow[];
	jobs: PipelinePlanJob[];
	assets?: Array<{ kind: "svg" | "image"; prompt: string }>;
}

export const DEFAULT_AGENT_TIMEZONE = "UTC";

/** Clip-idea groups created each Auto generation wake (and Generate Ideas Now). */
export const DEFAULT_IDEAS_PER_RUN = 5;
export const MIN_IDEAS_PER_RUN = 1;
export const MAX_IDEAS_PER_RUN = 20;
export const MIN_SPLIT_IDEAS_PER_RUN = 0;
export const MAX_SPLIT_IDEAS_PER_RUN = 20;
export const DEFAULT_GENERATE_LEAD_MINUTES = 60;
export const MIN_GENERATE_LEAD_MINUTES = 15;
export const MAX_GENERATE_LEAD_MINUTES = 720;
export const DEFAULT_DOCUMENT_TREATMENT: PipelineDocumentTreatment =
	"slideshow";

export const EMPTY_PIPELINE_POSTING: PipelineAgentPostingSettings = {
	enabled: false,
	timezone: DEFAULT_AGENT_TIMEZONE,
	slots: [],
	activeDays: [1, 2, 3, 4, 5],
	lastWakeAt: null,
	queuedSlot: null,
	publish: "review",
	autoApprove: false,
	accountIds: [],
	delayDays: 0,
	delayHours: 1,
};

export const EMPTY_PIPELINE_AGENT: PipelineAgentSettings = {
	enabled: false,
	timezone: DEFAULT_AGENT_TIMEZONE,
	slots: [],
	activeDays: [1, 2, 3, 4, 5],
	lastWakeAt: null,
	lastPhase: null,
	ideasPerRun: DEFAULT_IDEAS_PER_RUN,
	brandIdeasPerRun: DEFAULT_IDEAS_PER_RUN,
	publish: "review",
	autoApprove: false,
	accountIds: [],
	delayDays: 0,
	delayHours: 1,
	workGraph: null,
	queuedSlot: null,
	plannedItemIds: [],
	posting: { ...EMPTY_PIPELINE_POSTING },
	documentTreatment: DEFAULT_DOCUMENT_TREATMENT,
	cta: {},
	narrateSlides: false,
	karaokeCaptions: false,
	musicBed: "auto",
	claimStrength: 3,
	karaoke: {
		enabled: false,
		presetId: "default",
		animationStyle: "karaoke",
		textColor: "#ffffff",
		highlightColor: "#efbf04",
		backgroundColor: "#000000",
		backgroundOpacity: 0.6,
		fontScale: 1.0,
	},
	generateLeadMinutes: DEFAULT_GENERATE_LEAD_MINUTES,
	avatarLooks: {
		enabled: false,
		imagesPerRun: 0,
		videosPerRun: 0,
		videoMode: "i2v",
		talkingPoints: "",
		varyClothes: false,
	},
	photoTimeOfDay: {
		enabled: false,
		source: "generated",
		value: "morning",
	},
};
