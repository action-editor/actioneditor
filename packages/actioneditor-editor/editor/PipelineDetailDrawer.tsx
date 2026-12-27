/**
 * PipelineDetailDrawer — Expandable panel for pipeline details in the editor.
 *
 * Appears between the pipeline icon rail and the preview. Contains 3 tabs:
 * - Sources (file browser)
 * - Generate (template groups, then Auto generation + AI Model + output quality + Generate Ideas Now)
 * - Publish (accordion: Publish settings, AI Settings, To Review)
 *
 * Mirrors the functionality of GenerateColumn in content-pipelines.tsx,
 * adapted for the editor's dark theme and vertical drawer layout.
 */

import { publicSiteOrigin } from "@/lib/site/public-site";
import { RunLater, scheduleToolCallLater } from "./RunLater";
import { PastPostsList } from "./PastPostsList";
import {
	Box,
	Calendar as CalendarIcon,
	Check,
	CheckCircle2,
	ChevronLeft,
	ChevronRight,
	Copy,
	Download,
	Folder,
	ListVideo,
	History,
	Loader2,
	Plus,
	Scissors,
	Search,
	Share2,
	Sparkles,
	Trash2,
	UserPlus,
	Wand2,
	X,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { isLocalPipelineId } from "@/lib/editor/session";
import { registerOpenPipelineDrawer } from "../services/local-pipeline-drawer-sync";
import { useUIStore } from "../stores/ui-store";
import { LocalPipelineHandoff } from "./LocalPipelineHandoff";
import { LocalPostsPanel } from "./LocalPostsPanel";
import { pipelinePanelBlock } from "./mobile-pipeline-panels";
import {
	type ClipIdeasController,
	type ClipIdeasControllerState,
	ClipIdeasPanel,
	type SourceFileForClipping,
} from "@/app/(workspace)/workspace/media/components/clip-ideas-panel";
import { ClipSteerPicker } from "./ClipSteerPicker";
import { CLIP_STEER_SET_EVENT, type SteerSetDetail } from "./clip-steer-store";
import {
	type AILength,
	type AIPlatformOverride,
	type AISettings,
	type AITone,
	DEFAULT_REFRAME_SETTINGS,
	type ReframeSettings,
	type RequiredTextRule,
} from "@/lib/pipeline/pipeline-settings";
import { usePipelineQueue } from "@/app/(workspace)/workspace/media/components/pipeline-queue-hooks";
import { OUTPUT_LANGUAGES } from "@/lib/translate/text";
import { PipelineShareModal } from "@/app/(workspace)/workspace/media/components/pipeline-share-modal";
import type {
	DefaultPublishingProfile,
	SocialAccount,
} from "@/app/(workspace)/workspace/media/components/review-card";
import { useVisiblePoll } from "@/lib/hooks/use-visible-poll";
import type {
	TranscriptResult,
	TranscriptWord,
} from "@/components/transcribe-button";
import {
	type PipelineAvatarsSettings,
	type PipelineObjectsSettings,
	parsePipelineAvatars,
	parsePipelineObjects,
} from "@/lib/avatar/types";
import {
	type BrandGuide,
	parseBrandGuide,
} from "@/lib/pipeline/brand-guide";
import { absorbDeprecatedPreset } from "@/lib/bulk-generate/absorb-preset";
import { addIdeaTemplateGroups } from "@/lib/bulk-generate/idea-template-groups";
import {
	collectLikedClips,
	type LikedClip,
} from "@/lib/bulk-generate/liked-clips";
import { parseManifest } from "@/lib/bulk-generate/source-parts";
import {
	bulkGenerateToSave as omitUnchangedGroupRows,
	selectGroup,
	unsavedLocalGroups,
	upsertGroup,
} from "@/lib/bulk-generate/template-groups";
import {
	type ApiExportConfig,
	type BulkGenerateConfig,
	DEFAULT_BULK_GENERATE,
	emptyApiExport,
	normalizeBulkGenerate,
} from "@/lib/bulk-generate/types";
import { attachRulesToProfiles, stripProfileTextRules } from "@/lib/posting/publishing-profile-rules";
import type { LLMDetectedSegment } from "@/lib/clip/segment-detection-llm";
import { BrowserAiModelPicker } from "../components/browser-ai/BrowserAiModelPicker";
import type { LLMStatus } from "@/lib/llm/engine";
import {
	isDocumentSource,
	isImageSource,
} from "@/lib/pipeline/agent/classify-source";
import {
	conversionPreviewParts,
	workGraphStatusId,
} from "@/lib/pipeline/agent/conversion-preview";
import {
	docIdeaSettingsFromPipeline,
	docIdeaText,
	type LocalDocIdea,
	MAX_LOCAL_DOC_IDEAS,
} from "@/lib/pipeline/agent/local-doc-ideas";
import { transcriptHasWordTimings } from "@/lib/pipeline/agent/existing-transcripts";
import {
	accountGeneratesCopy,
	accountIdsFromPublishingProfiles,
} from "@/lib/pipeline/agent/posting-accounts";
import {
	normalizePipelineAgent,
	postingEnabledFromAfterVideos,
} from "@/lib/pipeline/agent/settings";
import type { PipelineAgentSettings } from "@/lib/pipeline/agent/types";
import {
	mergeSelectedFiles,
	normalizeSelectedFilesRecord,
} from "@/lib/pipeline/selected-files";
import { parseIdList } from "@/lib/source/project-kit";
import {
	fetchSocialAccounts,
	type ReviewQueueItem,
} from "@/lib/clip/review-actions";
import { isSelectedFootageFile } from "@/lib/rss/types";
import type { GenerateSocialMetaOptions } from "@/lib/social/meta-llm";
import {
	DEFAULT_SUBTITLE_SETTINGS,
	type SubtitleSettings as SubtitleSettingsType,
} from "@/lib/caption/subtitle-builder";
import { usePipelineBrandGuideStore } from "../stores/pipeline-brand-guide-store";
import { useVoicesStore } from "../stores/voices-store";
import { AvatarLookCalendar } from "./AvatarLookCalendar";
import { registerAssignSavedTemplateListener } from "./assign-saved-template-pipeline";
import { BulkGenerateSection } from "./BulkGenerateSection";
import { GenerateImageButton } from "./GenerateImageButton";
import { GenerateVideoButton } from "./GenerateVideoButton";
import {
	ApiExportControls,
	ClipLengthControls,
	ReframeControls,
} from "./generate/controls";
import { DefaultWrapControls } from "./generate/DefaultWrapControls";
import { MediaRecordPanel } from "./MediaRecordPanel";
import {
	AgentCallToAction,
	AgentClaimStrength,
	AgentClipIdeasMix,
	AgentDocumentTreatment,
	AgentKaraokeCaptions,
	AgentNarrateSlides,
	type LegacyPostingRules,
	ArtifactAutoSchedule,
	PipelineAgentSection,
	PipelinePostingSection,
	PublishingAccountsHeader,
} from "./PipelineAgentSection";
import { PipelineAvatarsSection } from "./PipelineAvatarsSection";
import { PipelineBrandGuideSection } from "./PipelineBrandGuideSection";
import { PipelineObjectsSection } from "./PipelineObjectsSection";
import { PipelineSetsSection } from "./PipelineSetsSection";
import type { PipelineConfig } from "./PipelineSidebar";
import { PipelineSourcesTab, type SelectedFile } from "./PipelineSourcesTab";
import { PipelineUniquenessSection } from "./PipelineUniquenessSection";
import {
	persistDrawerTab,
	readPersistedDrawerTab,
} from "./pipeline-drawer-tab";
import { NewPostForm } from "./NewPostForm";
import { ReviewQueueRail } from "./ReviewQueueRail";
import { VoicesButton } from "./VoicesButton";
import { platformBrand } from "./platform-brand-colors";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import type { AutoIdeasOutcome } from "../services/artifact-auto-schedule";

/* ------------------------------------------------------------------ */
/*  Types (mirrored from content-pipelines.tsx exports)                */
/* ------------------------------------------------------------------ */

interface SubtitleSettings {
	enabled: boolean;
	position: string;
	presetId: string;
	textColor: string;
	highlightColor: string;
	backgroundColor: string;
	backgroundOpacity: number;
	animationStyle: string;
	fontFamily?: string;
	fontScale?: number;
	maxWordsPerLine?: number;
}

/** A text requirement attached to a publishing profile (scoped by the profile). */
interface ProfileTextRule {
	id: string;
	field: "description" | "hashtags" | "title";
	/** "merge" = prepend/append around AI output. "replace" = skip AI, use exactly. */
	mode: "merge" | "replace";
	position: "prepend" | "append";
	text: string;
}

/** AI copy settings that can be attached to any profile entry. */
interface ProfileAiCopy {
	tone?: AITone;
	length?: AILength;
	/** Two-letter code the copy is written in; unset means the transcript's language. */
	language?: string;
	hashtagCount?: number;
	minChars?: number;
	maxChars?: number;
	includeEmojis?: boolean;
	includeCTA?: boolean;
}

/** Default pipeline-wide AI copy settings. */
const DEFAULT_AI_COPY: Required<
	Pick<
		ProfileAiCopy,
		"tone" | "length" | "hashtagCount" | "includeEmojis" | "includeCTA"
	>
> = {
	tone: "professional",
	length: "medium",
	hashtagCount: 5,
	includeEmojis: true,
	includeCTA: true,
};

/** Default pipeline-wide min/max clip length (seconds) used for fallbacks + prefill. */
const DEFAULT_MIN_CLIP_LENGTH = 8;
const DEFAULT_MAX_CLIP_LENGTH = 90;

const AI_TONE_OPTIONS: { value: AITone; label: string; emoji: string }[] = [
	{ value: "professional", label: "Professional", emoji: "💼" },
	{ value: "casual", label: "Casual", emoji: "😊" },
	{ value: "witty", label: "Witty", emoji: "😏" },
	{ value: "inspirational", label: "Inspirational", emoji: "✨" },
	{ value: "educational", label: "Educational", emoji: "📚" },
	{ value: "bold", label: "Bold", emoji: "🔥" },
	{ value: "friendly", label: "Friendly", emoji: "👋" },
];

const AI_LENGTH_OPTIONS: { value: AILength; label: string }[] = [
	{ value: "short", label: "Short" },
	{ value: "medium", label: "Medium" },
	{ value: "long", label: "Long" },
];

/**
 * Unified publishing profile: a single entry that carries publishing
 * settings (Type/Privacy/…), text requirements, AND AI copy preferences,
 * scoped to a specific account, a whole platform, or all platforms.
 */
interface PublishingProfileEntry {
	id: string;
	scope: "account" | "platform" | "all";
	/** Present when scope === "account". */
	accountId?: string;
	accountName?: string;
	/** Present when scope === "account" or "platform". */
	platform?: string;
	/** Publishing settings (Type/Privacy/…). Empty for scope === "all". */
	settings: Record<string, unknown>;
	textRules: ProfileTextRule[];
	/** AI copy generation overrides (unset fields = inherit from parent scope). */
	aiCopy?: ProfileAiCopy;
	/**
	 * Subtitle/caption style for this scope. `enabled` toggles burn-in. Applied at
	 * render time for the "all" and "platform" scopes; unset = inherit from "all".
	 * (Account scope does not re-render the video, so it is not applied here.)
	 */
	subtitles?: SubtitleSettingsType;
	/** Clip length override in seconds (unset fields inherit / widen the net). */
	clipLength?: { min?: number; max?: number };
	/** When true, auto-posting sends clips to this profile's destination. */
	post?: boolean;
	/**
	 * Account cards only. When false, skip this account for social copy.
	 * Unset means generate — adding the card is for captions.
	 */
	generate?: boolean;
}

interface GenerationSettings {
	subtitles?: SubtitleSettings;
	videoGeneration?: boolean;
	imageGeneration?: boolean;
	videoTemplateGeneration?: boolean;
	selectedFiles?: Record<string, SelectedFile>;
	minClipLength?: number;
	/** Maximum clip length in seconds (derived widest-net max from profiles). */
	maxClipLength?: number;
	/** Per-platform subtitle overrides (derived from publishing profiles). */
	subtitlesByPlatform?: Record<string, SubtitleSettingsType>;
	/** Per-account subtitle overrides (derived from publishing profiles). */
	subtitlesByAccount?: Record<string, SubtitleSettingsType>;
	/** Per-platform clip length ranges (derived; used for posting eligibility). */
	clipLengthByPlatform?: Record<string, { min?: number; max?: number }>;
	/** Unified publishing profiles (editor source of truth). */
	publishingProfiles?: PublishingProfileEntry[];
	/** Derived per-account publishing settings (consumed by ReviewCard). */
	defaultPublishingProfiles?: DefaultPublishingProfile[];
	/** Derived per-platform publishing settings, applied to all matching accounts. */
	platformPublishingDefaults?: Record<string, Record<string, unknown>>;
	/** Derived text rules (consumed at generation time). */
	requiredText?: { rules: RequiredTextRule[] };
	/** AI copy generation settings (legacy flat shape, derived from unified profiles). */
	aiSettings?: AISettings;
	/** Bulk Generate config: a template per ratio + the Merge Data table. */
	bulkGenerate?: BulkGenerateConfig;
	/** Selected avatars, require/presence, and uniqueness policy. */
	avatars?: PipelineAvatarsSettings;
	/** The object ids this pipeline uses. */
	objectIds?: string[];
	/** Require-in-every-video policy for selected objects. */
	objects?: PipelineObjectsSettings;
	/** The voice ids this pipeline uses (Kokoro ids or `clone:{uuid}`). */
	voiceIds?: string[];
	/** Pipeline brand guide (full blob when detached; sparse override when a project is attached). */
	brandGuide?: BrandGuide;
	[key: string]: unknown;
}

/** Prefer Generate's reframe; fill missing knobs from the pipeline-level copy. */
function withPipelineReframe(
	bulk: BulkGenerateConfig,
	gs: GenerationSettings,
): BulkGenerateConfig {
	const top = (gs.reframe ?? {}) as Partial<ReframeSettings>;
	return {
		...bulk,
		reframe: {
			...DEFAULT_REFRAME_SETTINGS,
			...top,
			...(bulk.reframe ?? {}),
		},
	};
}

/** Sensible per-platform defaults applied when a profile is first added. */
const PLATFORM_DEFAULT_SETTINGS: Record<string, Record<string, unknown>> = {
	facebook: { type: "reel" },
	instagram: { type: "reel", showOnFeed: true },
	youtube: { type: "video", privacyLevel: "public" },
	tiktok: { privacyLevel: "PUBLIC_TO_EVERYONE", enableComment: true },
	linkedin: { postAsPdf: false },
	pinterest: { title: "", link: "" },
	google_business: { gmbEventType: "STANDARD", actionType: "none" },
};

const PLATFORM_LABELS: Record<string, string> = {
	facebook: "Facebook",
	instagram: "Instagram",
	youtube: "YouTube",
	tiktok: "TikTok",
	linkedin: "LinkedIn",
	pinterest: "Pinterest",
	google_business: "Google Biz",
};


/** Platforms that can be scoped for a publishing profile. */
const PLATFORM_OPTIONS: { value: string; label: string }[] = [
	{ value: "facebook", label: "Facebook" },
	{ value: "instagram", label: "Instagram" },
	{ value: "youtube", label: "YouTube" },
	{ value: "tiktok", label: "TikTok" },
	{ value: "linkedin", label: "LinkedIn" },
	{ value: "pinterest", label: "Pinterest" },
	{ value: "google_business", label: "Google Biz" },
];

const TEXT_FIELD_OPTIONS: { value: ProfileTextRule["field"]; label: string }[] =
	[
		{ value: "description", label: "Description" },
		{ value: "hashtags", label: "Hashtags" },
		{ value: "title", label: "Title" },
	];

const TEXT_POSITION_OPTIONS: {
	value: ProfileTextRule["position"];
	label: string;
}[] = [
	{ value: "prepend", label: "Beginning" },
	{ value: "append", label: "End" },
];

function randomId(prefix: string): string {
	return `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
}

/**
 * Ensure a single "all platforms" entry exists as the pipeline-wide defaults
 * anchor. When missing, one is prepended so its AI Copy settings act as the
 * baseline that platform/account entries inherit from (and can override).
 */
function ensureAllScopeEntry(
	entries: PublishingProfileEntry[],
): PublishingProfileEntry[] {
	if (entries.some((e) => e.scope === "all")) return entries;
	const allEntry: PublishingProfileEntry = {
		id: randomId("pp"),
		scope: "all",
		settings: {},
		textRules: [],
	};
	return [allEntry, ...entries];
}

/**
 * Seed the "all" scope entry with legacy pipeline-wide subtitle + clip-length
 * settings when it doesn't already carry them, so pre-existing pipelines migrate
 * their standalone Subtitles / Clip Length values into Publishing Profiles.
 */
function seedAllVideoDefaults(
	entries: PublishingProfileEntry[],
	gs: GenerationSettings,
): PublishingProfileEntry[] {
	const all = entries.find((e) => e.scope === "all");
	if (!all) return entries;
	if (!all.subtitles && gs.subtitles) {
		all.subtitles = { ...DEFAULT_SUBTITLE_SETTINGS, ...gs.subtitles };
	}
	const hasMin = all.clipLength?.min != null;
	const hasMax = all.clipLength?.max != null;
	if (
		(!hasMin && gs.minClipLength != null) ||
		(!hasMax && gs.maxClipLength != null)
	) {
		all.clipLength = {
			min: hasMin
				? all.clipLength?.min
				: (gs.minClipLength ?? all.clipLength?.min),
			max: hasMax
				? all.clipLength?.max
				: (gs.maxClipLength ?? all.clipLength?.max),
		};
	}
	// Default the pipeline-wide max clip length to 90s so the "All Platforms"
	// card shows a sensible pre-filled maximum rather than an empty field.
	if (all.clipLength?.max == null) {
		all.clipLength = { ...all.clipLength, max: DEFAULT_MAX_CLIP_LENGTH };
	}
	return entries;
}

/**
 * Build the unified profile list from generation settings. Prefers the new
 * `publishingProfiles` array; otherwise migrates from the legacy
 * `defaultPublishingProfiles` (per-account settings) + `requiredText.rules`
 * (per-scope text) so existing pipelines surface their data unified.
 * Always guarantees an "all platforms" defaults entry is present.
 */
function buildEntriesFromSettings(
	gs: GenerationSettings,
): PublishingProfileEntry[] {
	if (Array.isArray(gs.publishingProfiles)) {
		// The cards' text rules come from requiredText.rules, the one place they
		// are stored (lib/posting/publishing-profile-rules.ts). Stored profile textRules
		// are only read for an old pipeline with no requiredText yet.
		return seedPostFlagsFromAgent(
			seedAllVideoDefaults(
				ensureAllScopeEntry(
					attachRulesToProfiles(
						gs.publishingProfiles.map((e) => ({
							...e,
							settings: e.settings ?? {},
							textRules: e.textRules ?? [],
						})),
						gs.requiredText?.rules,
						(scope): PublishingProfileEntry => ({
							id: randomId("pp"),
							...scope,
							settings: {},
							textRules: [],
						}),
					).map((e) => ({ ...e, textRules: e.textRules as ProfileTextRule[] })),
				),
				gs,
			),
			gs,
		);
	}

	const entries: PublishingProfileEntry[] = [];
	const keyOf = (e: PublishingProfileEntry) =>
		e.scope === "account"
			? `account:${e.accountId}`
			: e.scope === "platform"
				? `platform:${e.platform}`
				: "all";
	const byKey = new Map<string, PublishingProfileEntry>();

	const upsert = (
		partial: Omit<PublishingProfileEntry, "id" | "settings" | "textRules"> & {
			settings?: Record<string, unknown>;
		},
	): PublishingProfileEntry => {
		const probe = {
			id: "",
			settings: {},
			textRules: [],
			...partial,
		} as PublishingProfileEntry;
		const key = keyOf(probe);
		const existing = byKey.get(key);
		if (existing) {
			if (partial.settings)
				existing.settings = { ...partial.settings, ...existing.settings };
			return existing;
		}
		const created: PublishingProfileEntry = {
			id: randomId("pp"),
			scope: partial.scope,
			accountId: partial.accountId,
			accountName: partial.accountName,
			platform: partial.platform,
			settings: partial.settings ?? {},
			textRules: [],
		};
		byKey.set(key, created);
		entries.push(created);
		return created;
	};

	for (const p of gs.defaultPublishingProfiles ?? []) {
		upsert({
			scope: "account",
			accountId: p.accountId,
			accountName: p.accountName,
			platform: p.platform,
			settings: { ...(p.settings ?? {}) },
		});
	}

	for (const [platform, settings] of Object.entries(
		gs.platformPublishingDefaults ?? {},
	)) {
		upsert({ scope: "platform", platform, settings: { ...(settings ?? {}) } });
	}

	for (const rule of gs.requiredText?.rules ?? []) {
		// A rule saved for old campaign clips (sources: { campaignIds }) follows nothing now.
		const ruleSources = (rule as unknown as { sources?: unknown }).sources;
		if (ruleSources && typeof ruleSources === "object") continue;
		let entry: PublishingProfileEntry;
		if (rule.scopeMode === "account" && rule.accountId) {
			entry = upsert({ scope: "account", accountId: rule.accountId });
		} else if (rule.platform && rule.platform !== "all") {
			entry = upsert({ scope: "platform", platform: rule.platform });
		} else {
			entry = upsert({ scope: "all" });
		}
		entry.textRules.push({
			id: rule.id || randomId("tr"),
			field: rule.field,
			mode: rule.mode ?? "merge",
			position: rule.position,
			text: rule.text,
		});
	}

	// ── Migrate legacy aiSettings into the unified entries ──
	const legacyAi = gs.aiSettings;
	if (legacyAi) {
		// Pipeline-wide defaults go into the "all" scope entry
		const allEntry = upsert({ scope: "all" });
		allEntry.aiCopy = {
			tone: legacyAi.tone,
			length: legacyAi.length,
			language: legacyAi.language,
			hashtagCount: legacyAi.hashtagCount,
			minChars: legacyAi.minChars,
			maxChars: legacyAi.maxChars,
			includeEmojis: legacyAi.includeEmojis,
			includeCTA: legacyAi.includeCTA,
		};
		// Per-account overrides
		for (const ovr of legacyAi.accountOverrides ?? []) {
			const accEntry = upsert({ scope: "account", accountId: ovr.accountId });
			accEntry.aiCopy = {
				tone: ovr.tone,
				length: ovr.length,
				language: ovr.language,
				hashtagCount: ovr.hashtagCount,
				minChars: ovr.minChars,
				maxChars: ovr.maxChars,
				includeEmojis: ovr.includeEmojis,
				includeCTA: ovr.includeCTA,
			};
		}
	}

	return seedPostFlagsFromAgent(
		seedAllVideoDefaults(ensureAllScopeEntry(entries), gs),
		gs,
	);
}

/** Stamp `post` from legacy Auto Posting accountIds when no profile has a toggle yet. */
function seedPostFlagsFromAgent(
	entries: PublishingProfileEntry[],
	gs: GenerationSettings,
): PublishingProfileEntry[] {
	if (entries.some((e) => e.post === true || e.post === false)) return entries;
	const wanted = new Set(normalizePipelineAgent(gs.agent).posting.accountIds);
	if (wanted.size === 0) return entries;
	return entries.map((e) =>
		e.scope === "account" && e.accountId
			? { ...e, post: wanted.has(e.accountId) }
			: e,
	);
}

function addMissingAccountPostProfiles(
	entries: PublishingProfileEntry[],
	accounts: SocialAccount[],
	accountIds: string[],
): PublishingProfileEntry[] {
	const wanted = new Set(accountIds);
	if (wanted.size === 0) return entries;
	const next = [...entries];
	let changed = false;
	for (const acc of accounts) {
		if (!wanted.has(acc.id)) continue;
		if (next.some((e) => e.scope === "account" && e.accountId === acc.id)) {
			continue;
		}
		next.push({
			id: randomId("pp"),
			scope: "account",
			accountId: acc.id,
			accountName: acc.name,
			platform: acc.platform,
			settings: { ...(PLATFORM_DEFAULT_SETTINGS[acc.platform] ?? {}) },
			textRules: [],
			post: true,
			generate: true,
		});
		changed = true;
	}
	return changed ? next : entries;
}

/** Per-account publishing settings for ReviewCard (legacy `defaultPublishingProfiles`). */
function deriveDefaultProfiles(
	entries: PublishingProfileEntry[],
): DefaultPublishingProfile[] {
	return entries
		.filter((e) => e.scope === "account" && e.accountId)
		.map((e) => ({
			accountId: e.accountId as string,
			platform: e.platform ?? "",
			accountName: e.accountName ?? "",
			settings: e.settings ?? {},
		}));
}

/** Per-platform publishing settings applied to all matching accounts. */
function derivePlatformDefaults(
	entries: PublishingProfileEntry[],
): Record<string, Record<string, unknown>> {
	const out: Record<string, Record<string, unknown>> = {};
	for (const e of entries) {
		if (
			e.scope === "platform" &&
			e.platform &&
			Object.keys(e.settings ?? {}).length > 0
		) {
			out[e.platform] = e.settings;
		}
	}
	return out;
}

/** Flatten every entry's text rules into the legacy RequiredTextRule[] shape. */
function deriveRequiredRules(
	entries: PublishingProfileEntry[],
): RequiredTextRule[] {
	const rules: RequiredTextRule[] = [];
	for (const e of entries) {
		for (const tr of e.textRules) {
			rules.push({
				id: tr.id,
				scopeMode: e.scope === "account" ? "account" : "platform",
				platform:
					e.scope === "platform" && e.platform
						? (e.platform as RequiredTextRule["platform"])
						: "all",
				accountId: e.scope === "account" ? e.accountId : undefined,
				field: tr.field,
				mode: tr.mode,
				position: tr.position,
				text: tr.text,
			});
		}
	}
	return rules;
}

/** Drop account-scoped rules for accounts whose Copy switch is off. */
function deriveRequiredRulesForGeneration(
	entries: PublishingProfileEntry[],
): RequiredTextRule[] {
	const skip = new Set(
		entries
			.filter((e) => e.scope === "account" && e.generate === false)
			.map((e) => e.accountId)
			.filter((id): id is string => !!id),
	);
	return deriveRequiredRules(entries).filter(
		(r) => !(r.scopeMode === "account" && r.accountId && skip.has(r.accountId)),
	);
}

/**
 * Derive the legacy flat `aiSettings` shape from the unified entries.
 * The "all" scope entry provides pipeline-wide defaults; per-account entries
 * become items in `accountOverrides[]`.
 */
function deriveAiSettings(entries: PublishingProfileEntry[]): AISettings {
	const allEntry = entries.find((e) => e.scope === "all");
	const allCopy = allEntry?.aiCopy;
	const base: AISettings = {
		tone: allCopy?.tone ?? DEFAULT_AI_COPY.tone,
		length: allCopy?.length ?? DEFAULT_AI_COPY.length,
		language: allCopy?.language,
		hashtagCount: allCopy?.hashtagCount ?? DEFAULT_AI_COPY.hashtagCount,
		minChars: allCopy?.minChars,
		maxChars: allCopy?.maxChars,
		includeEmojis: allCopy?.includeEmojis ?? DEFAULT_AI_COPY.includeEmojis,
		includeCTA: allCopy?.includeCTA ?? DEFAULT_AI_COPY.includeCTA,
	};

	const overrides: AIPlatformOverride[] = [];
	for (const e of entries) {
		if (
			e.scope === "account" &&
			e.accountId &&
			accountGeneratesCopy(e) &&
			e.aiCopy
		) {
			// Only include if at least one field is actually set
			const c = e.aiCopy;
			const hasOverride =
				c.tone !== undefined ||
				c.length !== undefined ||
				c.language !== undefined ||
				c.hashtagCount !== undefined ||
				c.minChars !== undefined ||
				c.maxChars !== undefined ||
				c.includeEmojis !== undefined ||
				c.includeCTA !== undefined;
			if (hasOverride) {
				overrides.push({
					accountId: e.accountId,
					tone: c.tone,
					length: c.length,
					language: c.language,
					hashtagCount: c.hashtagCount,
					minChars: c.minChars,
					maxChars: c.maxChars,
					includeEmojis: c.includeEmojis,
					includeCTA: c.includeCTA,
				});
			}
		}
	}
	if (overrides.length > 0) base.accountOverrides = overrides;
	return base;
}

/** True when a ProfileAiCopy actually sets at least one field (vs. pure inherit). */
function aiCopyHasOverride(c?: ProfileAiCopy): c is ProfileAiCopy {
	return (
		!!c &&
		(c.tone !== undefined ||
			c.length !== undefined ||
			c.language !== undefined ||
			c.hashtagCount !== undefined ||
			c.minChars !== undefined ||
			c.maxChars !== undefined ||
			c.includeEmojis !== undefined ||
			c.includeCTA !== undefined)
	);
}

/**
 * Resolve the AI copy settings consumed by `generateSocialMeta`: the "all"
 * entry provides the base (All Platforms defaults), platform-scoped entries
 * contribute `platformOverrides`, and account-scoped entries contribute
 * `accountOverrides` (carrying their platform so the override drives a
 * dedicated per-account variant). Only fields the entry actually sets override.
 */
function resolveGenerationAiSettings(
	entries: PublishingProfileEntry[],
): NonNullable<GenerateSocialMetaOptions["aiSettings"]> {
	const allCopy = entries.find((e) => e.scope === "all")?.aiCopy ?? {};
	const base = {
		tone: allCopy.tone ?? DEFAULT_AI_COPY.tone,
		length: allCopy.length ?? DEFAULT_AI_COPY.length,
		language: allCopy.language,
		hashtagCount: allCopy.hashtagCount ?? DEFAULT_AI_COPY.hashtagCount,
		minChars: allCopy.minChars,
		maxChars: allCopy.maxChars,
		includeEmojis: allCopy.includeEmojis ?? DEFAULT_AI_COPY.includeEmojis,
		includeCTA: allCopy.includeCTA ?? DEFAULT_AI_COPY.includeCTA,
	};
	const platformOverrides: Record<string, ProfileAiCopy> = {};
	const accountOverrides: NonNullable<
		NonNullable<GenerateSocialMetaOptions["aiSettings"]>["accountOverrides"]
	> = [];
	for (const e of entries) {
		if (e.scope === "platform" && e.platform && aiCopyHasOverride(e.aiCopy)) {
			platformOverrides[e.platform] = { ...e.aiCopy };
		} else if (
			e.scope === "account" &&
			e.accountId &&
			accountGeneratesCopy(e) &&
			aiCopyHasOverride(e.aiCopy)
		) {
			accountOverrides.push({
				accountId: e.accountId,
				platform: e.platform,
				...e.aiCopy,
			});
		}
	}
	return {
		...base,
		...(Object.keys(platformOverrides).length ? { platformOverrides } : {}),
		...(accountOverrides.length ? { accountOverrides } : {}),
	};
}

/**
 * Platforms to generate social copy for: the union of platforms referenced by
 * platform- and account-scoped profiles. Empty means "no specific platforms"
 * (the caller falls back to generating for all platforms, honoring the
 * All Platforms defaults).
 */
function resolveTargetPlatforms(entries: PublishingProfileEntry[]): string[] {
	const set = new Set<string>();
	for (const e of entries) {
		if (e.scope === "platform" && e.platform) set.add(e.platform);
		if (accountGeneratesCopy(e) && e.platform) set.add(e.platform);
	}
	return Array.from(set);
}

/** Transcript data collected from SourceFileTranscriber widgets */
export interface FileTranscriptData {
	words: TranscriptWord[];
	text: string;
	duration_sec: number | null;
}

/** Cached clip analysis data */
export interface FileClipAnalysisData {
	status: string;
	clips: unknown[];
	chunks_done?: number;
	chunks_total?: number;
}

/* ------------------------------------------------------------------ */
/*  Props                                                              */
/* ------------------------------------------------------------------ */

/* ------------------------------------------------------------------ */
/*  Tab types                                                          */
/* ------------------------------------------------------------------ */

type DrawerTab = "sources" | "generate" | "publish";

/**
 * Write a pipeline change where the pipeline lives: the server for an account
 * pipeline, this browser for one saved here (services/local-pipelines.ts).
 */
async function patchPipelineConfig(body: {
	id: string;
	name?: string;
	generationSettings?: Record<string, unknown>;
}): Promise<void> {
	if (isLocalPipelineId(body.id)) {
		const { patchLocalPipeline } = await import("../services/local-pipelines");
		await patchLocalPipeline(body.id, {
			name: body.name,
			generationSettings: body.generationSettings,
		});
		return;
	}
	await fetch("/api/pipeline-configs", {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify(body),
	});
}

/**
 * Read one account pipeline's stored settings. The list the editor holds was
 * fetched when the page opened, so it is older than anything written since
 * (another tab, a collaborator, the MCP); a pipeline switch reads from here.
 */
async function fetchStoredPipelineConfig(
	pipelineId: string,
): Promise<{ name?: string; generation_settings?: GenerationSettings } | null> {
	if (isLocalPipelineId(pipelineId)) {
		const { readLocalPipeline } = await import("../services/local-pipelines");
		const row = await readLocalPipeline(pipelineId);
		return row
			? {
					name: row.name,
					generation_settings: row.generation_settings as GenerationSettings,
				}
			: null;
	}
	const res = await fetch("/api/pipeline-configs", { credentials: "include" });
	if (!res.ok) return null;
	const data = (await res.json()) as {
		configs?: Array<{
			id: string;
			name?: string;
			generation_settings?: GenerationSettings;
		}>;
	};
	return (data.configs ?? []).find((c) => c.id === pipelineId) ?? null;
}

/** How often an open pipeline re-reads its stored settings. */
const SETTINGS_POLL_MS = 30_000;

/**
 * Commits from a live refresh land within this long. It covers the voices store's
 * commit, which React makes apart from the Generate slices.
 */
const LIVE_REFRESH_SETTLE_MS = 300;

interface PipelineDetailDrawerProps {
	pipelineId: string;
	pipeline: PipelineConfig | undefined;
	onRename?: (id: string, name: string) => void;
	/** Reload the pipeline list after a plan link is saved or duplicated. */
	onPlanSaved?: () => void;
	/** Delete the pipeline. Resolves true when the deletion succeeded. */
	onDelete?: (id: string) => Promise<boolean> | void;
	/** A copy of this pipeline was made: reload the list and open the copy. */
	onDuplicated?: (id: string) => void;
	/** Minimize the panel while keeping the pipeline selected. */
	onCollapse?: () => void;
	onClose: () => void;
	/** Open a generated clip in the review canvas (drives EditorInterface). */
	onOpenReview?: (item: ReviewQueueItem) => void;
	/** Currently-open review item id, for highlighting in the Publish queue. */
	reviewActiveId?: string | null;
	/** Bump to re-fetch the Publish review queue after approve/reject. */
	reviewReloadToken?: number;
	/** Open this tab when the value (or `requestedTabKey`) changes. */
	requestedTab?: DrawerTab | null;
	requestedTabKey?: number;
}

function withoutPlanLink<T extends object>(settings: T): Omit<T, "socialPlan"> {
	const { socialPlan: _plan, ...rest } = settings as T & {
		socialPlan?: unknown;
	};
	void _plan;
	return rest;
}

function readPlanLink(settings: unknown): {
	slug: string;
	title: string;
	letter: string;
	logoUrl: string;
	sales: boolean;
	passwordEnabled: boolean;
	password: string;
} {
	const plan =
		settings && typeof settings === "object" && "socialPlan" in settings
			? ((settings as { socialPlan?: unknown }).socialPlan ?? {})
			: {};
	const record =
		plan && typeof plan === "object" ? (plan as Record<string, unknown>) : {};
	const board =
		record.board && typeof record.board === "object"
			? (record.board as Record<string, unknown>)
			: {};
	const brand =
		board.brandKit && typeof board.brandKit === "object"
			? (board.brandKit as { logo?: { url?: unknown } })
			: {};
	const logo = brand.logo?.url;
	return {
		slug: typeof record.slug === "string" ? record.slug : "",
		title: typeof record.title === "string" ? record.title : "",
		letter: typeof board.letter === "string" ? board.letter : "",
		logoUrl: typeof logo === "string" ? logo : "",
		sales: board.salesMessaging === true,
		passwordEnabled: record.passwordEnabled === true,
		password: typeof record.password === "string" ? record.password : "",
	};
}

function planPublicUrl(slug: string): string {
	return `${publicSiteOrigin()}/social/${slug}`;
}

function slugifyPlan(raw: string): string {
	return raw
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9-]/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
}

function PlanLinkSettings({
	pipelineId,
	settings,
	onPlanSaved,
}: {
	pipelineId: string;
	settings: unknown;
	onPlanSaved?: () => void;
}) {
	const t = useTranslations("pipelineSources.drawer.planLink");
	const initial = readPlanLink(settings);
	const saved = useRef(initial);
	const [title, setTitle] = useState(initial.title);
	const [slug, setSlug] = useState(initial.slug);
	const [letter, setLetter] = useState(initial.letter);
	const [logoUrl, setLogoUrl] = useState(initial.logoUrl);
	const [sales, setSales] = useState(initial.sales);
	const [passwordOn, setPasswordOn] = useState(initial.passwordEnabled);
	const [password, setPassword] = useState(initial.password);
	const [savedSlug, setSavedSlug] = useState(initial.slug);
	const [note, setNote] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [open, setOpen] = useState(false);
	const nextSlug = slugifyPlan(slug);
	const slugChanged = Boolean(savedSlug) && nextSlug !== savedSlug;
	const save = (mode: "rename" | "duplicate") => {
		setBusy(true);
		setNote(null);
		void fetch("/api/social/from-pipeline", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				pipelineId,
				slug: nextSlug,
				title,
				mode,
				letter,
				logoUrl,
				salesMessaging: sales,
				passwordEnabled: passwordOn,
				password,
			}),
		})
			.then(async (res) => {
				const body = (await res.json().catch(() => null)) as {
					error?: string;
					slug?: string;
				} | null;
				if (!res.ok || !body?.slug) {
					setNote(body?.error || t("couldNotSave"));
					return;
				}
				if (mode === "duplicate") {
					const kept = saved.current;
					setTitle(kept.title);
					setSlug(kept.slug);
					setSavedSlug(kept.slug);
					setLetter(kept.letter);
					setLogoUrl(kept.logoUrl);
					setSales(kept.sales);
					setPasswordOn(kept.passwordEnabled);
					setPassword(kept.password);
					setNote(t("duplicatedOnto", { url: planPublicUrl(body.slug) }));
				} else {
					saved.current = {
						slug: body.slug,
						title,
						letter,
						logoUrl,
						sales,
						passwordEnabled: passwordOn,
						password,
					};
					setSlug(body.slug);
					setSavedSlug(body.slug);
					setNote(t("saved"));
				}
				onPlanSaved?.();
			})
			.catch(() => setNote(t("couldNotSave")))
			.finally(() => setBusy(false));
	};
	return (
		<div className="rounded-md border border-border bg-background-tertiary/60 p-2 space-y-1.5">
			<div className="flex items-center gap-1 min-w-0">
				<button
					type="button"
					aria-expanded={open}
					onClick={() => setOpen((value) => !value)}
					className="shrink-0 flex items-center gap-1 text-left"
				>
					<span className="text-10px font-semibold uppercase tracking-wide text-text-muted">
						{t("title")}
					</span>
					<ChevronRight
						size={12}
						className={`text-text-muted transition-transform ${open ? "rotate-90" : ""}`}
					/>
				</button>
				{!open && savedSlug ? (
					<a
						href={planPublicUrl(savedSlug)}
						target="_blank"
						rel="noreferrer"
						className="min-w-0 text-10px text-primary truncate hover:underline"
					>
						{planPublicUrl(savedSlug)}
					</a>
				) : !open ? (
					<span className="text-10px text-text-muted">{t("none")}</span>
				) : null}
			</div>
			{open ? (
			<>
			{savedSlug ? (
				<a
					href={planPublicUrl(savedSlug)}
					target="_blank"
					rel="noreferrer"
					className="block text-10px text-primary truncate hover:underline"
				>
					{planPublicUrl(savedSlug)}
				</a>
			) : (
				<p className="text-10px text-text-muted">{t("none")}</p>
			)}
			<input
				value={title}
				onChange={(event) => setTitle(event.target.value)}
				placeholder={t("namePlaceholder")}
				aria-label={t("namePlaceholder")}
				className="w-full px-2 py-1 rounded-md bg-background border border-border text-11px text-text-primary"
			/>
			<div className="flex items-center rounded-md border border-border overflow-hidden bg-background">
				<span className="px-1.5 text-10px text-text-muted">/social/</span>
				<input
					value={slug}
					onChange={(event) => setSlug(event.target.value)}
					placeholder="plan-name"
					aria-label={t("slugLabel")}
					className="flex-1 min-w-0 px-1 py-1 bg-transparent text-11px text-text-primary outline-none"
				/>
			</div>
			<input
				value={logoUrl}
				onChange={(event) => setLogoUrl(event.target.value)}
				placeholder={t("logoPlaceholder")}
				aria-label={t("logoLabel")}
				className="w-full px-2 py-1 rounded-md bg-background border border-border text-11px text-text-primary"
			/>
			<textarea
				value={letter}
				onChange={(event) => setLetter(event.target.value)}
				placeholder={t("welcomeMessage")}
				aria-label={t("welcomeMessage")}
				rows={3}
				className="w-full px-2 py-1 rounded-md bg-background border border-border text-11px text-text-primary resize-y"
			/>
			<label className="flex items-center gap-1.5 text-10px text-text-secondary">
				<input
					type="checkbox"
					checked={sales}
					onChange={(event) => setSales(event.target.checked)}
				/>
				{t("salesLinks")}
			</label>
			<label className="flex items-center gap-1.5 text-10px text-text-secondary">
				<input
					type="checkbox"
					checked={passwordOn}
					onChange={(event) => setPasswordOn(event.target.checked)}
				/>
				{t("passwordToggle")}
			</label>
			{passwordOn ? (
				<input
					type="password"
					value={password}
					onChange={(event) => setPassword(event.target.value)}
					placeholder={t("passwordPlaceholder")}
					aria-label={t("passwordLabel")}
					autoComplete="new-password"
					className="w-full px-2 py-1 rounded-md bg-background border border-border text-11px text-text-primary"
				/>
			) : null}
			{note ? <p className="text-10px text-text-muted">{note}</p> : null}
			{slugChanged ? (
				<div className="flex gap-1">
					<button
						type="button"
						disabled={busy || !nextSlug}
						onClick={() => save("rename")}
						className="flex-1 text-10px font-semibold px-2 py-1 rounded-md border border-border hover:bg-background disabled:opacity-40"
					>
						{t("changeLink")}
					</button>
					<button
						type="button"
						disabled={busy || !nextSlug}
						onClick={() => save("duplicate")}
						className="flex-1 text-10px font-semibold px-2 py-1 rounded-md border border-border hover:bg-background disabled:opacity-40"
					>
						{t("duplicatePipeline")}
					</button>
				</div>
			) : (
				<button
					type="button"
					disabled={busy || !nextSlug}
					onClick={() => save("rename")}
					className="w-full text-10px font-semibold px-2 py-1 rounded-md border border-border hover:bg-background disabled:opacity-40"
				>
					{savedSlug ? t("savePlan") : t("createPlanLink")}
				</button>
			)}
			</>
			) : null}
		</div>
	);
}

const TABS: { id: DrawerTab; icon: React.ElementType }[] = [
	{ id: "sources", icon: Folder },
	{ id: "generate", icon: Wand2 },
	{ id: "publish", icon: Share2 },
];

/* ------------------------------------------------------------------ */
/*  Component                                                          */
/* ------------------------------------------------------------------ */

export const PipelineDetailDrawer: React.FC<PipelineDetailDrawerProps> = ({
	pipelineId,
	pipeline,
	onRename,
	onPlanSaved,
	onDelete,
	onDuplicated,
	onCollapse,
	onClose,
	onOpenReview,
	reviewActiveId = null,
	reviewReloadToken = 0,
	requestedTab = null,
	requestedTabKey = 0,
}) => {
	const tDrawer = useTranslations("pipelineSources.drawer");
	const tPublish = useTranslations("pipelinePublish.drawer");
	const [activeTab, setActiveTab] = useState<DrawerTab>(
		requestedTab ?? readPersistedDrawerTab(pipelineId) ?? "sources",
	);
	const [publishPanel, setPublishPanel] = useState<
		"settings" | "ai" | "review" | "past"
	>("review");
	const [aiCopyHost, setAiCopyHost] = useState<HTMLElement | null>(null);
	const [copyLlmStatus, setCopyLlmStatus] = useState<LLMStatus>("unloaded");
	const [copyGenerating, setCopyGenerating] = useState(false);
	const [reviewQueueCount, setReviewQueueCount] = useState(0);
	// A guest's pipeline, or one saved on this device only, has no Review Queue:
	// "To review" said so instead of showing nothing (a guest) or "No videos to
	// review" (a local pipeline), which reads as an empty queue.
	const guest = useUIStore((s) => s.sessionMode === "guest");
	const reviewBlock = pipelinePanelBlock({
		panel: "review",
		activePipelineId: pipelineId,
		guest,
	});
	const reviewNote =
		reviewBlock === "signup" || reviewBlock === "device-only"
			? reviewBlock
			: null;
	// MCP relay asks the editor to land on Generate before claiming a job.
	useEffect(() => {
		const onOpen = (ev: Event) => {
			const detail = (ev as CustomEvent<{ pipelineId?: string }>).detail;
			if (detail?.pipelineId && detail.pipelineId !== pipelineId) return;
			setActiveTab("generate");
		};
		window.addEventListener("mcp-open-generate-tab", onOpen);
		return () => window.removeEventListener("mcp-open-generate-tab", onOpen);
	}, [pipelineId]);

	// Mobile Review shortcut (and tours) land on a specific tab.
	useEffect(() => {
		const onOpen = (ev: Event) => {
			const detail = (
				ev as CustomEvent<{
					pipelineId?: string;
					tab?: DrawerTab;
					/** On Publish: which part to open (Upcoming's Settings link opens Publish settings). */
					publishPanel?: "settings" | "ai" | "review" | "past";
				}>
			).detail;
			if (detail?.pipelineId && detail.pipelineId !== pipelineId) return;
			if (detail?.tab) setActiveTab(detail.tab);
			if (detail?.tab === "publish" && detail.publishPanel) setPublishPanel(detail.publishPanel);
		};
		window.addEventListener("open-pipeline-tab", onOpen);
		return () => window.removeEventListener("open-pipeline-tab", onOpen);
	}, [pipelineId]);

	// A request for Publish (the export dialog's Publish button, wider than a
	// phone) opens it at "To review", where the clip just queued waits.
	useEffect(() => {
		if (requestedTab) setActiveTab(requestedTab);
		if (requestedTab === "publish") setPublishPanel("review");
	}, [requestedTab, requestedTabKey]);

	useEffect(() => {
		persistDrawerTab(pipelineId, activeTab);
	}, [pipelineId, activeTab]);

	// ── Generation settings state ───────────────────────────────────
	const genSettings = (pipeline?.generation_settings ??
		{}) as GenerationSettings;

	const [name, setName] = useState(pipeline?.name ?? "");
	const [selectedFiles, setSelectedFiles] = useState<
		Record<string, SelectedFile>
	>(() => normalizeSelectedFilesRecord(genSettings.selectedFiles ?? {}));

	// ── Publishing Profiles (unified: publishing settings + text rules +
	//    clip length; the single source of truth) ──
	const [publishingEntries, setPublishingEntries] = useState<
		PublishingProfileEntry[]
	>(() => buildEntriesFromSettings(genSettings));
	const [socialAccounts, setSocialAccounts] = useState<SocialAccount[]>([]);

	// ── Bulk Generate (a template per ratio + the Merge Data table) ──
	const [bulkGenerate, setBulkGenerate] = useState<BulkGenerateConfig>(() =>
		withPipelineReframe(
			normalizeBulkGenerate(genSettings.bulkGenerate ?? DEFAULT_BULK_GENERATE),
			genSettings,
		),
	);
	const [pipelineAgent, setPipelineAgent] = useState<PipelineAgentSettings>(
		() => normalizePipelineAgent(genSettings.agent),
	);
	// Research's "Steer Clip Ideas" for this pipeline lands in these settings and
	// is saved with them, so a later save never puts the old choice back.
	useEffect(() => {
		const take = (e: Event) => {
			const detail = (e as CustomEvent<SteerSetDetail>).detail;
			if (!detail || detail.pipelineId !== pipelineId) return;
			detail.handled = true;
			setPipelineAgent((prev) => ({ ...prev, steerList: detail.choice }));
		};
		window.addEventListener(CLIP_STEER_SET_EVENT, take);
		return () => window.removeEventListener(CLIP_STEER_SET_EVENT, take);
	}, [pipelineId]);
	// Posting Rules saved in the old Schedule panel, offered under Auto post
	// while this pipeline has no Auto post times.
	const [legacyPostingRules, setLegacyPostingRules] =
		useState<LegacyPostingRules | null>(null);
	const hasAutoPostTimes = pipelineAgent.posting.slots.length > 0;
	useEffect(() => {
		setLegacyPostingRules(null);
		if (hasAutoPostTimes || !pipelineId || isLocalPipelineId(pipelineId)) return;
		let cancelled = false;
		fetch(`/api/posting-rules?pipelineId=${encodeURIComponent(pipelineId)}`, {
			credentials: "include",
		})
			.then((r) => (r.ok ? r.json() : null))
			.then((d: { rules?: LegacyPostingRules; source?: string } | null) => {
				if (cancelled || !d?.rules) return;
				if (d.source !== "legacy_pipeline" && d.source !== "legacy_default") return;
				setLegacyPostingRules(d.rules);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [pipelineId, hasAutoPostTimes]);

	// ── Pipeline-wide Clip Length (single source of truth) ──
	// Gates detection, not export. Not shown on Generate — pipelines are not
	// clipping-only. Initialized from persisted generation settings.
	const [clipLength, setClipLength] = useState<{ min: number; max: number }>(
		() => ({
			min: genSettings.minClipLength ?? DEFAULT_MIN_CLIP_LENGTH,
			max: genSettings.maxClipLength ?? DEFAULT_MAX_CLIP_LENGTH,
		}),
	);
	const handleClipLengthChange = useCallback(
		(key: "min" | "max", value: number | undefined) => {
			setClipLength((prev) => ({
				...prev,
				[key]:
					value ??
					(key === "min" ? DEFAULT_MIN_CLIP_LENGTH : DEFAULT_MAX_CLIP_LENGTH),
			}));
		},
		[],
	);
	const [pipelineAvatars, setPipelineAvatars] =
		useState<PipelineAvatarsSettings>(() =>
			parsePipelineAvatars(genSettings.avatars),
		);
	// The object and voice ids this pipeline uses.
	const [pipelineObjectIds, setPipelineObjectIds] = useState<string[]>(() =>
		parseIdList(genSettings.objectIds),
	);
	const [pipelineSetIds, setPipelineSetIds] = useState<string[]>(() =>
		parseIdList(genSettings.setIds),
	);
	const [pipelineObjects, setPipelineObjects] =
		useState<PipelineObjectsSettings>(() =>
			parsePipelineObjects(genSettings.objects),
		);
	const [pipelineBrandGuide, setPipelineBrandGuide] = useState<BrandGuide>(() =>
		parseBrandGuide(genSettings.brandGuide),
	);
	// Pipeline-only voice extras live in the Voices modal store so the toolbar
	// and this Sources button edit the same set. The drawer still autosaves them.
	const pipelineVoiceIds = useVoicesStore((s) => s.voiceIds);

	const subtitlesByPlatform = useMemo<Record<string, SubtitleSettingsType>>(
		() => ({}),
		[],
	);
	const clipLengthByPlatform = useMemo<
		Record<string, { min?: number; max?: number }>
	>(() => ({}), []);

	// ── Clip Ideas controller (drives the always-mounted ClipIdeasPanel) ──
	const clipControllerRef = useRef<ClipIdeasController | null>(null);
	const [clipState, setClipState] = useState<ClipIdeasControllerState | null>(
		null,
	);

	// Text rules flattened into the shape generation consumes.
	const derivedRequiredRules = useMemo(
		() => deriveRequiredRules(publishingEntries),
		[publishingEntries],
	);

	// Load the pipeline owner's connected social accounts for the profile picker.
	useEffect(() => {
		let cancelled = false;
		fetchSocialAccounts(pipelineId).then((list) => {
			if (!cancelled) setSocialAccounts(list);
		});
		return () => {
			cancelled = true;
		};
	}, [pipelineId]);

	useEffect(() => {
		if (socialAccounts.length === 0) return;
		const accountIds = pipelineAgent.posting.accountIds;
		if (accountIds.length === 0) return;
		setPublishingEntries((prev) =>
			addMissingAccountPostProfiles(prev, socialAccounts, accountIds),
		);
	}, [socialAccounts, pipelineAgent.posting.accountIds]);

	// ── Transcript state (shared between Sources + Generate / Clip Ideas) ─
	const [fileTranscripts, setFileTranscripts] = useState<
		Record<string, FileTranscriptData>
	>({});
	const [fileClipAnalysis, setFileClipAnalysis] = useState<
		Record<string, FileClipAnalysisData>
	>({});
	// Logical multi-part manifests (fileId → ordered parts), hydrated from the
	// transcript rows' parts_json. Not persisted here — the manifest row is the
	// source of truth; this just threads parts into liked clips for generation.
	const [fileParts, setFileParts] = useState<
		Record<string, import("@/lib/bulk-generate/source-parts").SourcePart[]>
	>({});
	const eagerLoadedFileIdsRef = useRef<Set<string>>(new Set());

	const handleTranscriptReady = useCallback(
		(
			fileId: string,
			result: TranscriptResult,
			clipAnalysis?: {
				status: string;
				clips: unknown[];
				chunks_done?: number;
				chunks_total?: number;
			},
		) => {
			setFileTranscripts((prev) => ({
				...prev,
				[fileId]: {
					words: result.words ?? [],
					text: result.text,
					duration_sec: result.duration_sec ?? null,
				},
			}));
			if (
				clipAnalysis &&
				(clipAnalysis.status === "done" || clipAnalysis.status === "partial") &&
				clipAnalysis.clips?.length > 0
			) {
				setFileClipAnalysis((prev) => ({
					...prev,
					[fileId]: clipAnalysis,
				}));
			}
		},
		[],
	);

	// Initialize local editor state from the pipeline. This runs only when the
	// pipeline identity actually changes (or when its data first loads) — NOT on
	// every new `pipeline` object reference. A background refetch of the same
	// pipeline (e.g. right after an autosave PATCH) hands us a fresh object that
	// still carries the pre-edit generation_settings; re-running here on that
	// would clobber in-progress local edits (like a just-added caption track),
	// making them vanish until the user re-toggles.
	// Authoritative settings baseline the debounced autosave spreads from, so a
	// background/out-of-band change (e.g. an MCP write we re-hydrated below) is
	// preserved on the next save instead of being clobbered by the stale
	// `pipeline` prop closure. Seeded on init, refreshed on live re-hydrate.
	const latestGenSettingsRef = useRef<GenerationSettings>(genSettings);
	/** The source selection this tab last read, for `mergeSelectedFiles`. */
	const knownSelectedFilesRef = useRef<Record<string, SelectedFile>>(
		normalizeSelectedFilesRecord(genSettings.selectedFiles ?? {}),
	);

	// Apply the Generate-tab settings slices (the ones the MCP can change and the
	// user watches update). Shared by first-load init and live re-hydration.
	//
	// `live` marks the re-hydration path, where this tab may hold Merge Data edits
	// that have not been saved yet — a half-typed cell is newer than the refetch,
	// so taking the server's rows there would delete a keystroke mid-word.
	const applyGenerateSlices = useCallback(
		(gs: GenerationSettings, live = false) => {
			const absorbed = absorbDeprecatedPreset(
				gs as unknown as Record<string, unknown>,
			).gen as GenerationSettings;
			gs = absorbed;
			const incoming = withPipelineReframe(
				normalizeBulkGenerate(gs.bulkGenerate ?? DEFAULT_BULK_GENERATE),
				gs,
			);
			// Read now, not inside the updater: the updater runs after this call
			// returns, by which point the caller has moved the baseline forward.
			const known = normalizeBulkGenerate(
				latestGenSettingsRef.current?.bulkGenerate ?? DEFAULT_BULK_GENERATE,
			);
			setBulkGenerate((prev) => {
				if (!live) return incoming;
				const loc = normalizeBulkGenerate(prev);
				const groups = (incoming.groups ?? []).map((g) => {
					const local = loc.groups?.find((x) => x.id === g.id);
					const baseline = known.groups?.find((x) => x.id === g.id);
					const unsavedHere =
						JSON.stringify(local?.mergeData ?? null) !==
							JSON.stringify(baseline?.mergeData ?? null) ||
						JSON.stringify(local?.mergeImports ?? null) !==
							JSON.stringify(baseline?.mergeImports ?? null);
					return unsavedHere && local
						? {
								...g,
								mergeData: local.mergeData,
								mergeImports: local.mergeImports,
							}
						: g;
				});
				groups.push(...unsavedLocalGroups(loc.groups ?? [], incoming, known));
				return normalizeBulkGenerate({ ...incoming, groups });
			});
			setClipLength({
				min: gs.minClipLength ?? DEFAULT_MIN_CLIP_LENGTH,
				max: gs.maxClipLength ?? DEFAULT_MAX_CLIP_LENGTH,
			});
			setPipelineAvatars(parsePipelineAvatars(gs.avatars));
			setPipelineObjectIds(parseIdList(gs.objectIds));
			setPipelineSetIds(parseIdList(gs.setIds));
			setPipelineObjects(parsePipelineObjects(gs.objects));
			setPipelineBrandGuide(parseBrandGuide(gs.brandGuide));
			useVoicesStore.getState().hydrateVoiceIds(parseIdList(gs.voiceIds));
			setPublishingEntries(buildEntriesFromSettings(gs));
			setPipelineAgent(normalizePipelineAgent(gs.agent));
		},
		[],
	);

	const initializedPipelineIdRef = useRef<string | null>(null);
	/** The pipeline whose stored settings are being read; saves wait for it. */
	const hydratingPipelineIdRef = useRef<string | null>(null);
	/**
	 * Set while state is being filled from stored settings. Filling is not an
	 * edit: answering it with a save wrote the tab's copy back over the row, so
	 * merely opening a pipeline rewrote it.
	 */
	const hydratingRef = useRef(false);
	const hydrateTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	/** True once any pipeline was filled from loaded data in this drawer. */
	const everHydratedRef = useRef(false);
	const hydrate = useCallback(
		(gs: GenerationSettings, name: string) => {
			hydratingRef.current = true;
			if (hydrateTimerRef.current) clearTimeout(hydrateTimerRef.current);
			hydrateTimerRef.current = setTimeout(() => {
				hydratingRef.current = false;
			}, LIVE_REFRESH_SETTLE_MS);
			latestGenSettingsRef.current = gs;
			setName(name);
			const files = normalizeSelectedFilesRecord(gs.selectedFiles ?? {});
			knownSelectedFilesRef.current = files;
			setSelectedFiles(files);
			useVoicesStore.getState().setPipelineId(pipelineId);
			applyGenerateSlices(gs);
			// The rail filled the store from its list copy, and filling happens
			// once per pipeline; these stored ids are the ones to keep.
			if (!useVoicesStore.getState().isOpen) {
				useVoicesStore.getState().replaceVoiceIds(parseIdList(gs.voiceIds));
			}
		},
		[pipelineId, applyGenerateSlices],
	);
	useEffect(() => {
		if (initializedPipelineIdRef.current === pipelineId) return;
		if (hydratingPipelineIdRef.current === pipelineId) return;
		if (!pipeline) {
			// Data not loaded yet: show an empty drawer, save nothing.
			initializedPipelineIdRef.current = null;
			hydrate({}, "");
			return;
		}
		// Send an edit still waiting on the pipeline just left, to that pipeline,
		// before anything here moves the settings baseline it spreads from.
		flushPendingSave(pipelineId);
		setFileTranscripts({});
		setFileClipAnalysis({});
		setFileParts({});
		eagerLoadedFileIdsRef.current = new Set();
		setActiveTab("sources");
		const first = !everHydratedRef.current;
		everHydratedRef.current = true;
		const listed = (pipeline.generation_settings ?? {}) as GenerationSettings;
		// A first open uses the list the page just loaded. A switch shows the
		// list's copy at once but saves nothing until the stored settings are
		// read, or the drawer would write the list's old copy back over the row.
		hydrate(listed, pipeline.name ?? "");
		if (first) {
			initializedPipelineIdRef.current = pipelineId;
			return;
		}
		initializedPipelineIdRef.current = null;
		hydratingPipelineIdRef.current = pipelineId;
		const target = pipelineId;
		void fetchStoredPipelineConfig(target)
			.catch((err) => {
				console.warn("[PipelineDrawer] Could not read the stored settings:", err);
				return null;
			})
			.then((cfg) => {
				if (hydratingPipelineIdRef.current !== target) return;
				hydratingPipelineIdRef.current = null;
				hydrate(
					(cfg?.generation_settings ?? listed) as GenerationSettings,
					cfg?.name ?? pipeline.name ?? "",
				);
				initializedPipelineIdRef.current = target;
			});
	}, [pipelineId, pipeline, hydrate]);

	/** What clip ideas, generate, avatars, voices and social copy read. */
	const effectiveSelectedFiles = selectedFiles;

	// ── Settings written elsewhere (an agent, another tab, a teammate) ─────
	// Re-read the stored settings and, when they differ from the last read,
	// re-apply the Generate slices so the open tab follows (e.g. aspect ratios
	// and toggles an agent changed) without a reload. The source selection is merged
	// (mergeSelectedFiles), so files added elsewhere show and survive this tab's
	// next save while its own unsaved picks stay; loaded transcripts are kept.
	const liveRefreshRef = useRef(false);
	const saveWaitingRef = useRef(false);
	const lastPolledSettingsRef = useRef<string | null>(null);
	const reloadGenerationSettings = useCallback(async () => {
		if (guest || !pipelineId || isLocalPipelineId(pipelineId)) return;
		try {
			const res = await fetch("/api/pipeline-configs", { credentials: "include" });
			if (!res.ok) return;
			const data = await res.json();
			const cfg = (data.configs ?? []).find(
				(c: { id: string }) => c.id === pipelineId,
			) as { generation_settings?: GenerationSettings } | undefined;
			const gs = cfg?.generation_settings;
			if (!gs) return;
			// An edit made while the read was out is newer than it.
			if (saveWaitingRef.current || hydratingRef.current) return;
			// Nothing was written since the last read (the first compares with
			// the settings the page loaded).
			const read = JSON.stringify(gs);
			const before = lastPolledSettingsRef.current ?? JSON.stringify(latestGenSettingsRef.current ?? null);
			lastPolledSettingsRef.current = read;
			if (before === read) return;
			// What a refresh sets is not an edit, so the autosave must not answer it:
			// answering would write the same settings back after every read.
			liveRefreshRef.current = true;
			setTimeout(() => {
				liveRefreshRef.current = false;
			}, LIVE_REFRESH_SETTLE_MS);
			// Apply before moving the baseline: `applyGenerateSlices` compares this
			// tab's rows against the last settings it *read* to decide whether they
			// are unsaved edits worth keeping.
			applyGenerateSlices(gs, true);
			latestGenSettingsRef.current = gs;
			// Read the baseline now: the updater runs after it has moved.
			const known = knownSelectedFilesRef.current;
			const stored = normalizeSelectedFilesRecord(gs.selectedFiles ?? {});
			knownSelectedFilesRef.current = stored;
			setSelectedFiles((local) => mergeSelectedFiles(local, known, stored));
			// A tick in the open modal is newer than this refetch; applying it
			// would undo the box the user just checked.
			if (!useVoicesStore.getState().isOpen) {
				useVoicesStore.getState().replaceVoiceIds(parseIdList(gs.voiceIds));
			}
		} catch {
			/* non-critical: a reload will pick up the persisted settings */
		}
	}, [guest, pipelineId, applyGenerateSlices]);

	// Another tab, a teammate or an agent may write these settings: re-read
	// them while the page is on screen. Not while an edit here waits to be
	// saved: its save goes first, and the read after it brings in the rest.
	useEffect(() => {
		lastPolledSettingsRef.current = null;
	}, [pipelineId]);
	useVisiblePoll(
		() => {
			if (saveWaitingRef.current || hydratingRef.current) return;
			void reloadGenerationSettings();
		},
		SETTINGS_POLL_MS,
		!guest && !!pipelineId && !isLocalPipelineId(pipelineId),
	);

	// Save / clone / MCP attach a template to this pipeline. Apply locally
	// first so a pending Generate-tab autosave cannot omit the new group.
	useEffect(() => {
		registerAssignSavedTemplateListener((event) => {
			if (event.pipelineId !== pipelineId) return;
			const selected = event.selected !== false;
			const joined = (prev: BulkGenerateConfig | undefined): BulkGenerateConfig => {
				if (event.action === "new-group") return upsertGroup(prev, event.group, selected);
				return selected || !prev ? selectGroup(prev, event.groupId) : prev;
			};
			setBulkGenerate(joined);
			const gs = latestGenSettingsRef.current;
			if (!gs) return;
			latestGenSettingsRef.current = { ...gs, bulkGenerate: joined(gs.bulkGenerate) };
		});
		return () => registerAssignSavedTemplateListener(null);
	}, [pipelineId]);

	// Eagerly load persisted transcripts + clip analysis for files that are
	// already selected (restored from generation settings). Without this, cached
	// clip ideas only appear once the user re-opens the Sources tab and expands
	// the source folder — the only other thing that mounts the per-file
	// transcriber that fetches them.
	useEffect(() => {
		const files = Object.values(effectiveSelectedFiles).filter((f) =>
			isSelectedFootageFile(f),
		);
		if (files.length === 0) return;

		const byProvider = new Map<string, string[]>();
		for (const f of files) {
			if (!f.provider || !f.fileId) continue;
			if (eagerLoadedFileIdsRef.current.has(f.fileId)) continue;
			eagerLoadedFileIdsRef.current.add(f.fileId);
			const list = byProvider.get(f.provider);
			if (list) list.push(f.fileId);
			else byProvider.set(f.provider, [f.fileId]);
		}
		if (byProvider.size === 0) return;

		let cancelled = false;
		// Files on this computer: their transcript and clip ideas live in this browser.
		const localIds = byProvider.get("Local");
		if (localIds) {
			byProvider.delete("Local");
			void import("../services/local-sources").then(async ({ readLocalSource }) => {
				for (const id of localIds) {
					const row = await readLocalSource(id);
					if (cancelled || !row) continue;
					const saved = row.transcript as Partial<TranscriptResult> | null | undefined;
					if (!saved || !Array.isArray(saved.words) || saved.words.length === 0) continue;
					const clips = Array.isArray(row.clipIdeas) ? row.clipIdeas : null;
					handleTranscriptReady(
						id,
						{
							model: saved.model ?? "whisper",
							language: saved.language ?? "en",
							text: saved.text ?? "",
							words: saved.words,
							duration_sec: saved.duration_sec ?? null,
						},
						clips ? { status: "done", clips, chunks_done: 0, chunks_total: 0 } : undefined,
					);
				}
			});
		}
		for (const [provider, ids] of byProvider) {
			for (let i = 0; i < ids.length; i += 100) {
				const chunk = ids.slice(i, i + 100);
				fetch(
					`/api/external-transcripts?provider=${encodeURIComponent(provider)}&fileIds=${encodeURIComponent(chunk.join(","))}`,
					{ credentials: "same-origin" },
				)
					.then((res) => res.json())
					.then((data) => {
						if (cancelled) return;
						const items = (data.items ?? {}) as Record<
							string,
							{
								transcript_status?: string;
								transcript_json?: TranscriptResult;
								clip_analysis_status?: string;
								clip_analysis_json?: unknown[];
								clip_analysis_chunks_done?: number;
								clip_analysis_chunks_total?: number;
								parts_json?: unknown;
							}
						>;
						// Hydrate logical multi-part manifests (independent of transcript
						// status — a source may be split but not yet transcribed).
						for (const id of chunk) {
							const manifest = items[id]?.parts_json;
							const parsed = parseManifest(manifest);
							if (parsed) {
								setFileParts((prev) =>
									prev[id] ? prev : { ...prev, [id]: parsed.parts },
								);
							}
						}
						for (const id of chunk) {
							const item = items[id];
							if (!item?.transcript_json || !transcriptHasWordTimings(item))
								continue;
							const json = item.transcript_json;
							const clipData =
								(item.clip_analysis_status === "done" ||
									item.clip_analysis_status === "partial") &&
								item.clip_analysis_json
									? {
											status: item.clip_analysis_status,
											clips: item.clip_analysis_json,
											chunks_done: item.clip_analysis_chunks_done ?? 0,
											chunks_total: item.clip_analysis_chunks_total ?? 0,
										}
									: undefined;
							handleTranscriptReady(
								id,
								{
									model: json.model ?? "whisper",
									language: json.language ?? "en",
									text: json.text ?? "",
									words: json.words ?? [],
									duration_sec: json.duration_sec ?? null,
								},
								clipData,
							);
						}
					})
					.catch(() => {
						/* non-critical: transcriber will retry when the folder is opened */
					});
			}
		}
		return () => {
			cancelled = true;
		};
	}, [effectiveSelectedFiles, handleTranscriptReady]);

	// ── Debounced save ──────────────────────────────────────────────
	const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	/** The edit waiting in `saveTimerRef`, kept so a switch can still send it. */
	const pendingSaveRef = useRef<{
		pipelineId: string;
		run: () => Promise<void>;
	} | null>(null);
	const isInitialMountRef = useRef(true);
	/**
	 * Run a save that is waiting for another pipeline now. Its payload is built
	 * before its first await, so it reads that pipeline's baseline as long as
	 * this runs before a switch hydrates.
	 */
	function flushPendingSave(currentPipelineId: string) {
		const pending = pendingSaveRef.current;
		if (!pending || pending.pipelineId === currentPipelineId) return;
		pendingSaveRef.current = null;
		saveWaitingRef.current = false;
		if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
		void pending.run();
	}
	const [settingsSaved, setSettingsSaved] = useState(false);

	// Bumped when a generate run finishes, so the Publish review queue
	// picks up the videos that just joined the review queue.
	const [queueRefreshKey, setQueueRefreshKey] = useState(0);

	/**
	 * What to write for `bulkGenerate` — with `mergeData` dropped unless this tab
	 * actually changed it.
	 *
	 * Every autosave sends the whole `bulkGenerate`, and the Merge Data table is
	 * the one part of it that a *different* device may be editing row by row. A
	 * tab that has been open for an hour and then changes a clip length would
	 * otherwise ship its hour-old rows and silently delete everything a
	 * collaborator added. Comparing against the last settings we read from the DB
	 * tells the two cases apart: equal means this tab has nothing to say about the
	 * table, so the server keeps what is stored.
	 */
	const bulkGenerateToSave = useCallback((): BulkGenerateConfig => {
		return omitUnchangedGroupRows(
			bulkGenerate,
			latestGenSettingsRef.current?.bulkGenerate,
		);
	}, [bulkGenerate]);

	useEffect(() => {
		// An edit made on the pipeline just left: send it now, to that pipeline.
		// The cleanup below cleared its timer, and this run's state already
		// belongs to the switch, so it must not be saved under the new id.
		flushPendingSave(pipelineId);
		if (isInitialMountRef.current) {
			isInitialMountRef.current = false;
			return;
		}
		// Don't autosave until this pipeline's state has been initialized from the
		// DB. During the initial null → loaded window (or while a switch reads the
		// stored settings) local state is not this pipeline's; a save here would
		// overwrite the row with it.
		if (initializedPipelineIdRef.current !== pipelineId) return;
		if (hydratingRef.current && !saveWaitingRef.current) return;
		// A refresh with an edit waiting still saves, or that edit's timer would
		// fire with what the tab held before the refresh.
		if (liveRefreshRef.current && !saveWaitingRef.current) return;
		saveWaitingRef.current = true;
		if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
		const run = async () => {
			saveWaitingRef.current = false;
			if (pendingSaveRef.current?.run === run) pendingSaveRef.current = null;
			try {
				// Clip length + captions are pipeline-wide (edited on the Generate tab);
				// per-platform / per-account overrides collapse to a single value. Other
				// legacy fields are still derived from the publishing profiles (the
				// source of truth for publishing settings + text rules).
				await patchPipelineConfig({
						id: pipelineId,
						generationSettings: {
							...withoutPlanLink(latestGenSettingsRef.current),
							selectedFiles,
							minClipLength: clipLength.min,
							maxClipLength: clipLength.max,
							subtitlesByPlatform: {},
							subtitlesByAccount: {},
							clipLengthByPlatform:
								(latestGenSettingsRef.current as GenerationSettings)
									?.clipLengthByPlatform ?? {},
							// Text rules are stored once, in requiredText.rules below.
							publishingProfiles: stripProfileTextRules(publishingEntries),
							defaultPublishingProfiles:
								deriveDefaultProfiles(publishingEntries),
							platformPublishingDefaults:
								derivePlatformDefaults(publishingEntries),
							// Prefer profile-derived rules when present. Otherwise keep the
							// persisted/MCP `requiredText` (pipeline_set_required_text_rules)
							// — deriving from empty profile textRules was wiping MCP writes
							// on every autosave.
							requiredText: {
								rules: (() => {
									const derived = deriveRequiredRules(publishingEntries);
									if (derived.length > 0) return derived;
									const kept = (
										latestGenSettingsRef.current as GenerationSettings
									)?.requiredText?.rules;
									return Array.isArray(kept) ? kept : [];
								})(),
							},
							aiSettings: deriveAiSettings(publishingEntries),
							bulkGenerate: bulkGenerateToSave(),
							// Quality/crop knobs are pipeline-wide: generate + template
							// adapt read bulkGenerate.reframe; clip paths still read
							// top-level reframe. Keep the two in sync without flipping
							// the leftover clip-path enable/ratio flags.
							reframe: (() => {
								const prev = (latestGenSettingsRef.current?.reframe ??
									DEFAULT_REFRAME_SETTINGS) as ReframeSettings;
								const next = bulkGenerate.reframe ?? DEFAULT_REFRAME_SETTINGS;
								return {
									...prev,
									outputQuality: next.outputQuality,
									followSubject: next.followSubject,
									forceZoomedOut: next.forceZoomedOut,
									padding: next.padding,
									textAwareExpansion: next.textAwareExpansion,
									expandedFillMode: next.expandedFillMode,
									trackingSpeed: next.trackingSpeed,
									smoothing: next.smoothing,
									centerBias: next.centerBias,
									jitterThreshold: next.jitterThreshold,
								};
							})(),
							agent: (() => {
								const accountIds =
									accountIdsFromPublishingProfiles(publishingEntries);
								const posting = pipelineAgent.posting;
								return normalizePipelineAgent({
									...pipelineAgent,
									accountIds,
									posting: {
										...posting,
										accountIds,
										enabled: postingEnabledFromAfterVideos(posting.publish),
										slots:
											accountIds.length > 0 && posting.slots.length === 0
												? [
														{
															hour: 9,
															minute: 0,
															claimedAt: new Date().toISOString(),
														},
													]
												: posting.slots,
									},
								});
							})(),
							avatars: pipelineAvatars,
							objectIds: pipelineObjectIds,
							setIds: pipelineSetIds,
							objects: pipelineObjects,
							voiceIds: pipelineVoiceIds,
							brandGuide: pipelineBrandGuide,
						},
					});
				// The stored selection is now this tab's: later merges compare to it
				// (unless the drawer has moved to another pipeline meanwhile).
				if (initializedPipelineIdRef.current === pipelineId) {
					knownSelectedFilesRef.current = selectedFiles;
				}
				setSettingsSaved(true);
				setTimeout(() => setSettingsSaved(false), 2000);
			} catch (err) {
				console.warn("[PipelineDrawer] Failed to save settings:", err);
			}
		};
		pendingSaveRef.current = { pipelineId, run };
		saveTimerRef.current = setTimeout(() => void run(), 800);
		return () => {
			if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
		};
	}, [
		selectedFiles,
		publishingEntries,
		bulkGenerate,
		bulkGenerateToSave,
		pipelineAgent,
		clipLength,
		pipelineAvatars,
		pipelineObjectIds,
		pipelineSetIds,
		pipelineObjects,
		pipelineVoiceIds,
		pipelineBrandGuide,
		pipelineId,
	]);

	// ── A tool in this page writes this pipeline's stored row ───────
	// Only a pipeline kept in this browser: an account's is re-read on a poll
	// (reloadGenerationSettings). A guest's pipeline tools call these around
	// their write (services/local-pipeline-drawer-sync.ts): the edit waiting
	// here is saved first, and the row is read again afterwards, so this
	// drawer shows the change and its next save does not undo it. A tool that
	// deletes the pipeline closes the drawer, as its own delete button does.
	const closeRef = useRef(onClose);
	closeRef.current = onClose;
	useEffect(() => {
		if (!pipelineId || !isLocalPipelineId(pipelineId)) return;
		return registerOpenPipelineDrawer({
			pipelineId,
			close: () => {
				// Nothing waiting here is for a pipeline that exists.
				pendingSaveRef.current = null;
				if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
				closeRef.current();
			},
			saveNow: async () => {
				const pending = pendingSaveRef.current;
				if (!pending || pending.pipelineId !== pipelineId) return;
				pendingSaveRef.current = null;
				if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
				await pending.run();
			},
			reread: async () => {
				// A switch to this pipeline may still be reading the row: let it
				// finish, then read again, since its read may be the older one.
				const started = Date.now();
				while (initializedPipelineIdRef.current !== pipelineId && Date.now() - started < 2000) {
					await new Promise((r) => setTimeout(r, 50));
				}
				if (initializedPipelineIdRef.current !== pipelineId) return;
				const cfg = await fetchStoredPipelineConfig(pipelineId);
				if (!cfg?.generation_settings || initializedPipelineIdRef.current !== pipelineId) return;
				hydrate(cfg.generation_settings, cfg.name ?? "");
				// Let the state above commit, so a run started next reads it.
				await new Promise((r) => setTimeout(r, 100));
			},
		});
	}, [pipelineId, hydrate]);

	// ── Debounced name save ─────────────────────────────────────────
	const nameSaveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	useEffect(() => {
		const trimmed = name.trim();
		// Skip when unchanged, empty, or on first mount for this pipeline
		if (!trimmed || trimmed === (pipeline?.name ?? "")) return;
		if (nameSaveTimerRef.current) clearTimeout(nameSaveTimerRef.current);
		nameSaveTimerRef.current = setTimeout(async () => {
			onRename?.(pipelineId, trimmed);
			try {
				await patchPipelineConfig({ id: pipelineId, name: trimmed });
			} catch (err) {
				console.warn("[PipelineDrawer] Failed to save name:", err);
			}
		}, 600);
		return () => {
			if (nameSaveTimerRef.current) clearTimeout(nameSaveTimerRef.current);
		};
	}, [name, pipelineId, pipeline?.name, onRename]);

	// ── Build ClipIdeasPanel sourceFiles ─────────────────────────────
	const selectedFilesList = useMemo(
		() => Object.values(effectiveSelectedFiles),
		[effectiveSelectedFiles],
	);
	const footageFiles = useMemo(
		() => selectedFilesList.filter((f) => isSelectedFootageFile(f)),
		[selectedFilesList],
	);
	// Merge Data's From Sources lists the spreadsheets among these.
	const mergeSourceFiles = useMemo(
		() =>
			selectedFilesList.map((f) => ({
				fileId: f.fileId,
				provider: f.provider,
				name: f.name || f.fileId,
				url: f.url,
				contentType: f.contentType,
			})),
		[selectedFilesList],
	);
	const documentCount = useMemo(
		() =>
			selectedFilesList.filter((f) =>
				isDocumentSource({
					fileId: f.fileId,
					name: f.name ?? f.fileId,
					contentType: f.contentType,
				}),
			).length,
		[selectedFilesList],
	);
	const documentFiles = useMemo(
		() =>
			selectedFilesList.filter((f) =>
				isDocumentSource({
					fileId: f.fileId,
					name: f.name ?? f.fileId,
					contentType: f.contentType,
				}),
			),
		[selectedFilesList],
	);
	const photoCount = useMemo(
		() =>
			selectedFilesList.filter((f) =>
				isImageSource({
					fileId: f.fileId,
					name: f.name ?? f.fileId,
					contentType: f.contentType,
				}),
			).length,
		[selectedFilesList],
	);

	// Live Sources list for the Voices modal, so a just-checked file is a
	// one-click clone pick the same way it was when the picker sat inline.
	useEffect(() => {
		useVoicesStore.getState().setSourceFiles(
			selectedFilesList
				.filter((file) => Boolean(file.url))
				.map((file) => ({
					url: file.url,
					name: file.name || "Source",
					contentType: file.contentType,
				})),
		);
	}, [selectedFilesList]);

	useEffect(() => {
		usePipelineBrandGuideStore
			.getState()
			.setEffective(
				pipelineId,
				parseBrandGuide(pipelineBrandGuide),
			);
	}, [pipelineId, pipelineBrandGuide]);

	const clipSourceFiles: SourceFileForClipping[] = useMemo(() => {
		return footageFiles.map((sf) => {
			const transcript = fileTranscripts[sf.fileId];
			const cachedAnalysis = fileClipAnalysis[sf.fileId];
			return {
				id: sf.fileId,
				name: sf.name,
				provider: sf.provider,
				words: transcript?.words,
				transcriptText: transcript?.text,
				isTranscribed: !!transcript,
				durationSec: transcript?.duration_sec,
				sourceUrl: sf.url,
				cachedClips: cachedAnalysis?.clips as LLMDetectedSegment[] | undefined,
				cachedClipStatus: cachedAnalysis?.status,
				cachedClipChunksDone: cachedAnalysis?.chunks_done,
				cachedClipChunksTotal: cachedAnalysis?.chunks_total,
			};
		});
	}, [footageFiles, fileTranscripts, fileClipAnalysis]);

	// Liked clips flattened across the pipeline's selected source files (with
	// per-file provenance preserved) for the Generate tab's liked-clips input.
	const likedClips = useMemo<LikedClip[]>(() => {
		const clipsByFileId: Record<string, unknown[] | undefined> = {};
		for (const [fileId, data] of Object.entries(fileClipAnalysis)) {
			clipsByFileId[fileId] = data?.clips;
		}
		return collectLikedClips(
			footageFiles.map((f) => ({
				fileId: f.fileId,
				provider: f.provider,
				name: f.name,
				url: f.url,
				contentType: f.contentType,
				sourceId: f.sourceId,
				parts: f.parts ?? fileParts[f.fileId],
			})),
			clipsByFileId,
		);
	}, [footageFiles, fileClipAnalysis, fileParts]);

	// Keep cached clip analysis in sync when the always-mounted ClipIdeasPanel
	// persists an edit (like/unlike, text edit, dismiss, social meta, analysis).
	// The panel reports a per-source-file map matching exactly what it wrote to
	// the DB, so we merge each file's clips into our cache — refreshing
	// `likedClips` (Generate tab) immediately in-session, with correct per-file
	// attribution, instead of only after a reopen/refetch.
	const handleClipsPersisted = useCallback(
		(clipsByFileId: Record<string, unknown[]>) => {
			setFileClipAnalysis((prev) => {
				const next = { ...prev };
				for (const [fileId, clips] of Object.entries(clipsByFileId)) {
					next[fileId] = {
						status: "done",
						clips,
						chunks_done: prev[fileId]?.chunks_done ?? 0,
						chunks_total: prev[fileId]?.chunks_total ?? 0,
					};
				}
				return next;
			});
		},
		[],
	);

	const handleIdeasGenerated = useCallback(
		(clipsByFileId: Record<string, unknown[]>) => {
			const files = Object.values(effectiveSelectedFiles);
			const ideas = Object.entries(clipsByFileId).flatMap(([fileId, clips]) => {
				const file = files.find((f) => f.fileId === fileId);
				if (!Array.isArray(clips)) return [];
				return clips.map((raw) => {
					const c = (raw ?? {}) as Record<string, unknown>;
					return {
						fileId,
						provider: file?.provider,
						sourceName: file?.name,
						sourceUrl: file?.url,
						sourceId: file?.sourceId,
						startSec: Number(c.start_sec) || 0,
						endSec: Number(c.end_sec) || 0,
						title: typeof c.title === "string" ? c.title : undefined,
						text: typeof c.text === "string" ? c.text : undefined,
						isFullVideo: c.isFullVideo === true,
					};
				});
			});
			if (ideas.length === 0) return;
			setBulkGenerate((prev) => addIdeaTemplateGroups(prev, ideas));
			// A pipeline in this browser is written by the autosave above.
			if (isLocalPipelineId(pipelineId)) return;
			void fetch("/api/pipeline-apply-clip-ideas", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ pipelineId, ideas }),
			}).catch((err) =>
				console.warn("[Generate] apply clip ideas failed:", err),
			);
		},
		[effectiveSelectedFiles, pipelineId],
	);

	// Count of transcribed files (for tab badge)
	const transcribedCount = useMemo(
		() => selectedFilesList.filter((f) => !!fileTranscripts[f.fileId]).length,
		[selectedFilesList, fileTranscripts],
	);

	// ── Header stat counts (sources / pending review / scheduled) ──────
	// Pending review = items awaiting approval; scheduled = pinned to a slot
	// or actively posting. Mirrors the Content Pipelines card header.
	const { items: reviewingItems } = usePipelineQueue(
		!guest,
		"reviewing",
		pipelineId,
	);
	const { items: scheduleItems } = usePipelineQueue(
		!guest,
		"approved,scheduled,posting",
		pipelineId,
	);
	const pendingCount = reviewingItems.length;
	const scheduledCount = useMemo(
		() =>
			scheduleItems.filter(
				(i) => i.status === "scheduled" || i.status === "posting",
			).length,
		[scheduleItems],
	);

	// ── Header controls: name is above; share + delete live here so they are
	//    visible regardless of the active tab. ──
	const [showShare, setShowShare] = useState(false);
	const [confirmingDelete, setConfirmingDelete] = useState(false);
	const [deleting, setDeleting] = useState(false);
	// Share + delete are owner-only actions; collaborators (shared_role set)
	// don't manage sharing or destroy the pipeline.
	const isOwner = !pipeline?.shared_role;

	const handleDelete = async () => {
		if (!onDelete || deleting) return;
		setDeleting(true);
		try {
			await onDelete(pipelineId);
		} finally {
			setDeleting(false);
			setConfirmingDelete(false);
		}
	};

	// Duplicate: the copy is made switched off (lib/pipeline/duplicate.ts). The
	// note is kept by pipeline id so it shows on the copy once it opens.
	const [duplicating, setDuplicating] = useState(false);
	// "Download a copy": the whole pipeline as a zip (services/pipeline-transfer.ts).
	const [downloadStep, setDownloadStep] = useState<string | null>(null);
	const handleDownload = useCallback(async () => {
		if (downloadStep) return;
		setDownloadStep(tDrawer("download.starting"));
		try {
			const { downloadPipeline } = await import("../services/pipeline-transfer");
			const { notes } = await downloadPipeline(
				isLocalPipelineId(pipelineId) ? { device: pipelineId } : { account: pipelineId },
				{ step: setDownloadStep },
			);
			const { toast } = await import("../stores/notification-store");
			if (notes.length) toast.warning(tDrawer("download.withGaps"), notes.join(" "));
			else toast.success(tDrawer("download.done"), tDrawer("download.doneBody"));
		} catch (err) {
			const { toast } = await import("../stores/notification-store");
			toast.error(tDrawer("download.failed"), err instanceof Error ? err.message : String(err));
		} finally {
			setDownloadStep(null);
		}
	}, [downloadStep, pipelineId, tDrawer]);
	const [duplicateNote, setDuplicateNote] = useState<{
		forId: string;
		text: string;
	} | null>(null);
	const handleDuplicate = async () => {
		if (duplicating || isLocalPipelineId(pipelineId)) return;
		setDuplicating(true);
		setDuplicateNote(null);
		try {
			const res = await fetch("/api/pipeline-configs/duplicate", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ pipelineId }),
			});
			const body = (await res.json().catch(() => null)) as {
				error?: string;
				config?: { id?: string };
				notes?: string[];
			} | null;
			const newId = body?.config?.id;
			if (!res.ok || !newId) {
				setDuplicateNote({
					forId: pipelineId,
					text: body?.error || tDrawer("duplicate.failed"),
				});
				return;
			}
			setDuplicateNote({
				forId: newId,
				text: [
					tDrawer("duplicate.copyIsOff"),
					...(body?.notes ?? []),
				].join(" "),
			});
			onDuplicated?.(newId);
		} catch {
			setDuplicateNote({
				forId: pipelineId,
				text: tDrawer("duplicate.failed"),
			});
		} finally {
			setDuplicating(false);
		}
	};

	// Inline Clip Ideas results expand/collapse (Generate tab).
	const [clipsExpanded, setClipsExpanded] = useState(false);

	return (
		<div
			data-tour="pipeline-drawer"
			className="w-ui-320 shrink-0 bg-background-secondary border-r border-border flex flex-col h-full min-h-0 relative overflow-hidden animate-in slide-in-from-left duration-200"
		>
			{isLocalPipelineId(pipelineId) && (
				<LocalPipelineHandoff pipelineId={pipelineId} onMoved={onDuplicated} />
			)}
			{/* ── Header (name + share/delete: always visible) ────────── */}
			<div className="px-3 py-3 space-y-2 border-b border-border shrink-0">
				<div className="flex items-center gap-2">
					<input
						id="pipeline-name-input"
						type="text"
						value={name}
						onChange={(e) => setName(e.target.value)}
						placeholder={tDrawer("namePlaceholder")}
						className="flex-1 min-w-0 px-2 py-1 rounded-md bg-background-tertiary border border-border text-1 font-semibold text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-2 focus:ring-primary/40 focus:border-primary/60 transition-all"
					/>
					{settingsSaved && (
						<span className="flex items-center gap-1 text-10px text-primary font-medium shrink-0">
							<Check size={10} /> {tDrawer("saved")}
						</span>
					)}
					{onCollapse && (
						<button
							type="button"
							onClick={onCollapse}
							title={tDrawer("collapse")}
							className="p-1 rounded hover:bg-background-tertiary text-text-muted hover:text-text-primary transition-colors shrink-0"
						>
							<ChevronLeft size={14} />
						</button>
					)}
					<button
						type="button"
						data-tour="pipeline-drawer-close"
						onClick={onClose}
						title={tDrawer("close")}
						className="p-1 rounded hover:bg-background-tertiary text-text-muted hover:text-text-primary transition-colors shrink-0"
					>
						<X size={14} />
					</button>
				</div>

				{/* A plan link is a page on our server, which the Claude artifact cannot reach. */}
				{isClaudeArtifact() ? null : (
					<PlanLinkSettings
						key={pipelineId}
						pipelineId={pipelineId}
						settings={pipeline?.generation_settings}
						onPlanSaved={onPlanSaved}
					/>
				)}

				{/* Wraps between stats, never inside one ("9 Pending / Review"). */}
				<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-10px text-text-muted">
					<span className="flex items-center gap-1 whitespace-nowrap">
						<Box size={11} /> {tDrawer("stats.sources", { count: selectedFilesList.length })}
						{transcribedCount > 0 && (
							<span className="text-primary">
								{" "}
								· {tDrawer("stats.transcribed", { count: transcribedCount })}
							</span>
						)}
					</span>
					<button
						type="button"
						onClick={() => setActiveTab("publish")}
						className="flex items-center gap-1 whitespace-nowrap hover:text-text-secondary transition-colors disabled:pointer-events-none"
						title={tDrawer("stats.openReviewQueue")}
					>
						<CheckCircle2 size={11} className="text-amber-11" />{" "}
						{tDrawer("stats.pendingReview", { count: pendingCount })}
					</button>
					<span className="flex items-center gap-1 whitespace-nowrap">
						<CalendarIcon size={11} className="text-emerald-11" />{" "}
						{tDrawer("stats.scheduled", { count: scheduledCount })}
					</span>
				</div>

				{/* Sharing + Delete (owner only) */}
				{isOwner ? (
					<div className="flex items-center gap-2">
						{/* Sharing needs our server, which the Claude artifact cannot reach: the download button beside it makes a copy to pass on. */}
						{!isClaudeArtifact() && <button
							type="button"
							onClick={() => setShowShare(true)}
							className="flex-1 flex items-center justify-center gap-1.5 px-2.5 py-1.5 rounded-md bg-background-tertiary border border-border text-1 font-medium text-text-primary hover:bg-background-elevated hover:border-primary/40 transition-all"
						>
							<UserPlus size={13} />
							{tDrawer("share")}
						</button>}
						{!confirmingDelete ? (
							<button
								type="button"
								data-tour="pipeline-download"
								onClick={() => void handleDownload()}
								disabled={!!downloadStep}
								title={downloadStep ? `${downloadStep}…` : tDrawer("download.title")}
								aria-label={tDrawer("download.ariaLabel")}
								className="flex items-center justify-center p-1.5 rounded-md bg-background-tertiary border border-border text-text-muted hover:text-text-primary hover:border-primary/40 disabled:opacity-60 transition-all"
							>
								{downloadStep ? <Loader2 size={14} className="animate-spin" /> : <Download size={14} />}
							</button>
						) : null}
						{!isLocalPipelineId(pipelineId) && !confirmingDelete ? (
							<button
								type="button"
								onClick={handleDuplicate}
								disabled={duplicating}
								title={tDrawer("duplicate.title")}
								aria-label={tDrawer("duplicate.ariaLabel")}
								className="flex items-center justify-center p-1.5 rounded-md bg-background-tertiary border border-border text-text-muted hover:text-text-primary hover:border-primary/40 disabled:opacity-60 transition-all"
							>
								{duplicating ? (
									<Loader2 size={14} className="animate-spin" />
								) : (
									<Copy size={14} />
								)}
							</button>
						) : null}
						{confirmingDelete ? (
							<div className="flex items-center gap-1.5">
								<button
									type="button"
									onClick={handleDelete}
									disabled={deleting}
									className="flex items-center gap-1 px-2.5 py-1.5 rounded-md bg-red-9 text-1 font-medium text-white hover:bg-red-10 disabled:opacity-60 transition-all"
								>
									{deleting ? (
										<Loader2 size={13} className="animate-spin" />
									) : (
										<Trash2 size={13} />
									)}
									{tDrawer("delete")}
								</button>
								<button
									type="button"
									onClick={() => setConfirmingDelete(false)}
									disabled={deleting}
									className="px-2.5 py-1.5 rounded-md bg-background-tertiary border border-border text-1 font-medium text-text-secondary hover:text-text-primary transition-all"
								>
									{tDrawer("cancel")}
								</button>
							</div>
						) : (
							<button
								type="button"
								onClick={() => setConfirmingDelete(true)}
								title={tDrawer("deletePipeline")}
								className="flex items-center justify-center p-1.5 rounded-md bg-background-tertiary border border-border text-text-muted hover:text-red-11 hover:border-red-8/40 transition-all"
							>
								<Trash2 size={14} />
							</button>
						)}
					</div>
				) : (
					<div className="flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-background-tertiary border border-border">
						<Share2 size={12} className="text-text-muted" />
						<span className="text-11px text-text-muted">
							{tDrawer.rich("sharedWithYouAs", {
								role: pipeline?.shared_role ?? "",
								r: (chunks) => (
									<span className="capitalize text-text-secondary">{chunks}</span>
								),
							})}
						</span>
					</div>
				)}

				{duplicateNote?.forId === pipelineId ? (
					<p className="text-11px text-text-muted" role="status">
						{duplicateNote.text}
					</p>
				) : null}

				{showShare && (
					<PipelineShareModal
						pipelineId={pipelineId}
						pipelineName={name}
						onClose={() => setShowShare(false)}
					/>
				)}
			</div>

			{/* ── Tab Bar ─────────────────────────────────────────────── */}
			<div className="flex border-b border-border shrink-0">
				{TABS.map((tab) => {
					const Icon = tab.icon;
					const isActive = activeTab === tab.id;
					return (
						<button
							key={tab.id}
							type="button"
							data-tour={`pipeline-tab-${tab.id}`}
							onClick={() => setActiveTab(tab.id)}
							className={`
                flex-1 flex items-center justify-center gap-1.5 py-2.5 text-1 font-medium
                transition-all relative
                ${
									isActive
										? "text-text-primary"
										: "text-text-muted hover:text-text-secondary"
								}
              `}
						>
							<Icon size={14} />
							{tDrawer(`tabs.${tab.id}`)}
							{isActive && (
								<div className="absolute bottom-0 left-2 right-2 h-0.5 bg-primary rounded-t-full shadow-[0_-2px_8px_color-mix(in_srgb,var(--brand)_50%,transparent)]" />
							)}
						</button>
					);
				})}
			</div>

			{/* ── Tab Content (all panels stay mounted; visibility via CSS so the
          Clip Ideas controller/model state survives tab switches) ────────── */}
			<div className="flex-1 overflow-hidden">
				{/* Sources tab: file browser */}
				<div
					className={
						activeTab === "sources"
							? "h-full overflow-y-auto scrollbar-thin p-3 space-y-3"
							: "hidden"
					}
				>
					{/* Sources */}
					<div className="space-y-2">
						<h4 className="text-11px font-semibold text-text-primary uppercase tracking-wider">
							{tDrawer("tabs.sources")}
						</h4>
						<div className="rounded-lg border border-border bg-background-tertiary overflow-hidden max-h-[28rem] overflow-y-auto">
							<PipelineSourcesTab
								pipelineId={pipelineId}
								selectedFiles={selectedFiles}
								onSelectedFilesChange={setSelectedFiles}
								fileTranscripts={fileTranscripts}
								onTranscriptReady={handleTranscriptReady}
								restrictToSelection={!isOwner}
							/>
						</div>
					</div>

					<PipelineBrandGuideSection
						pipelineGuide={pipelineBrandGuide}
						onPipelineGuideChange={setPipelineBrandGuide}
						sourceFiles={selectedFilesList
							.filter((f) => f.url)
							.map((f) => ({
								url: f.url,
								name: f.name || "Source",
								contentType: f.contentType,
							}))}
					/>
					<GenerateImageButton />
					{/* AI video lives in the editor's Generate Video modal now, so
                  this is a way in rather than a second copy of the builder.
                  Two editors over one storyline is how the two drift apart. */}
					<GenerateVideoButton />
					{/* Voices live in the editor's Voices modal now, so this is a
                  way in rather than a second copy of the picker. */}
					<VoicesButton />
					<MediaRecordPanel pipelineId={pipelineId} />
					<PipelineAvatarsSection
						settings={pipelineAvatars}
						onChange={setPipelineAvatars}
						sourceFiles={footageFiles}
						restrictToSelection={!isOwner}
					/>
					{/* A guest's sets and objects (and so the Claude artifact's) are kept in the browser (services/local-library.ts). */}
					<PipelineSetsSection
						sourceFiles={footageFiles}
						setIds={pipelineSetIds}
						onSetIdsChange={setPipelineSetIds}
						restrictToSelection={!isOwner}
					/>
					<PipelineObjectsSection
						sourceFiles={footageFiles}
						objectIds={pipelineObjectIds}
						onObjectIdsChange={setPipelineObjectIds}
						settings={pipelineObjects}
						onChange={setPipelineObjects}
						restrictToSelection={!isOwner}
					/>
				</div>

				{/* Generate tab: Templates (groups) first, then Auto generation + AI Model + output quality + Generate Ideas Now */}
				<div
					className={
						activeTab === "generate"
							? "h-full overflow-x-hidden overflow-y-auto scrollbar-thin p-3 space-y-3"
							: "hidden"
					}
				>
					<BulkGenerateSection
						config={bulkGenerate}
						onChange={setBulkGenerate}
						pipelineId={pipelineId}
						pipelineName={name}
						likedClips={likedClips}
						onClipLengthChange={handleClipLengthChange}
						onGenerated={() => setQueueRefreshKey((k) => k + 1)}
						publish={pipelineAgent.posting.publish}
						narrateSlides={pipelineAgent.narrateSlides === true}
						karaoke={pipelineAgent.karaoke}
						musicBed={pipelineAgent.musicBed}
						sourceFiles={mergeSourceFiles}
					/>
					{/* Below Templates: Auto generation + AI Model + output quality + Generate Ideas Now. The
              panel stays mounted so model state survives tab switches. */}
					<ClipIdeasGenerateSection
						avatarIds={pipelineAvatars.avatarIds}
						state={clipState}
						controllerRef={clipControllerRef}
						expanded={clipsExpanded}
						onToggleExpanded={() => setClipsExpanded((v) => !v)}
						agent={pipelineAgent}
						onAgentChange={setPipelineAgent}
						pipelineId={pipelineId}
						footageFiles={footageFiles}
						documentCount={documentCount}
						documentFiles={documentFiles}
						photoCount={photoCount}
						reframe={bulkGenerate.reframe ?? DEFAULT_REFRAME_SETTINGS}
						onReframeChange={(updater) =>
							setBulkGenerate((prev) => ({
								...prev,
								reframe: updater(prev.reframe ?? DEFAULT_REFRAME_SETTINGS),
							}))
						}
						apiExport={bulkGenerate.apiExport}
						onApiExportChange={(next) =>
							setBulkGenerate((prev) => ({
								...prev,
								apiExport: next,
							}))
						}
						clipLength={clipLength}
						onClipLengthChange={handleClipLengthChange}
						bulkGenerate={bulkGenerate}
						onBulkGenerateChange={setBulkGenerate}
					/>
					{clipsExpanded && footageFiles.length === 0 && (
						<div className="flex flex-col items-center justify-center py-8 text-center">
							<Scissors size={28} className="text-text-muted mb-2 opacity-50" />
							<p className="text-11px text-text-secondary font-medium mb-1">
								{tDrawer("noClipSources.title")}
							</p>
							<p className="text-10px text-text-muted leading-relaxed">
								{tDrawer("noClipSources.hint")}
							</p>
						</div>
					)}
					<div
						className={
							clipsExpanded && footageFiles.length > 0
								? "-mx-3 border-t border-border"
								: "hidden"
						}
					>
						<ClipIdeasPanel
							sourceFiles={clipSourceFiles}
							pipelineId={pipelineId}
							sourceVideoUrl={footageFiles[0]?.url}
							sourceVideoName={footageFiles[0]?.name}
							subtitleSettings={DEFAULT_SUBTITLE_SETTINGS}
							subtitlesByPlatform={subtitlesByPlatform}
							minClipLength={clipLength.min}
							maxClipLength={clipLength.max}
							clipLengthByPlatform={clipLengthByPlatform}
							requiredTextRules={derivedRequiredRules}
							controllerRef={clipControllerRef}
							onControllerStateChange={setClipState}
							onClipsPersisted={handleClipsPersisted}
							onIdeasGenerated={handleIdeasGenerated}
							ideasPerRun={pipelineAgent.ideasPerRun}
							brandIdeasPerRun={pipelineAgent.brandIdeasPerRun}
							resultsOnly
							likeMode
							hideSocialMeta
							onOpenReview={onOpenReview}
						/>
					</div>
				</div>

				{/* Publish tab: accordion — open panel fills; others park at the edges */}
				<div
					className={
						activeTab === "publish"
							? "h-full overflow-hidden flex flex-col"
							: "hidden"
					}
				>
					<button
						type="button"
						data-tour="publish-panel-settings"
						aria-expanded={publishPanel === "settings"}
						onClick={() =>
							setPublishPanel((cur) =>
								cur === "settings" ? "review" : "settings",
							)
						}
						className="shrink-0 flex items-center justify-between gap-2 px-3 py-2 border-b border-border text-left hover:bg-background-tertiary/60 transition-colors"
					>
						<span className="flex items-center gap-1.5 text-11px font-semibold uppercase tracking-wider text-text-secondary">
							<ChevronRight
								size={13}
								className={`transition-transform ${publishPanel === "settings" ? "rotate-90" : ""}`}
							/>
							{tPublish("publishSettings")}
						</span>
						<span className="text-9px text-text-muted truncate">
							<PublishingAccountsHeader
								entries={publishingEntries}
								leaveInReview={pipelineAgent.posting.publish === "review"}
							/>
						</span>
					</button>
					{publishPanel === "settings" && (
						<div className="flex-1 min-h-0 overflow-y-auto scrollbar-thin p-3 space-y-3 border-b border-border">
							<PipelinePostingSection
								agent={pipelineAgent}
								onChange={setPipelineAgent}
								autoPostAccountCount={
									accountIdsFromPublishingProfiles(publishingEntries).length
								}
								legacyRules={legacyPostingRules}
							/>
							<PublishingProfilesSection
								entries={publishingEntries}
								onChange={setPublishingEntries}
								socialAccounts={socialAccounts}
							/>
							<PipelineUniquenessSection
								value={pipelineAvatars.uniqueness}
								onChange={(uniqueness) =>
									setPipelineAvatars((prev) => ({ ...prev, uniqueness }))
								}
							/>
						</div>
					)}

					<button
						type="button"
						data-tour="publish-panel-ai"
						aria-expanded={publishPanel === "ai"}
						onClick={() =>
							setPublishPanel((cur) => (cur === "ai" ? "review" : "ai"))
						}
						className="shrink-0 flex items-center justify-between gap-2 px-3 py-2 border-b border-border text-left hover:bg-background-tertiary/60 transition-colors"
					>
						<span className="flex items-center gap-1.5 text-11px font-semibold uppercase tracking-wider text-text-secondary">
							<ChevronRight
								size={13}
								className={`transition-transform ${publishPanel === "ai" ? "rotate-90" : ""}`}
							/>
							<Sparkles size={12} className="text-primary" />
							{tPublish("aiSettings")}
						</span>
						{copyGenerating ? (
							<span className="text-9px font-medium text-accent-11">
								{tPublish("generating")}
							</span>
						) : copyLlmStatus === "ready" ? (
							<span className="flex items-center gap-1 text-9px font-medium text-emerald-11">
								<span className="w-1.5 h-1.5 rounded-full bg-emerald-9" />
								{tPublish("ready")}
							</span>
						) : copyLlmStatus === "loading" ? (
							<span className="text-9px font-medium text-accent-11">
								{tPublish("loading")}
							</span>
						) : (
							<span className="text-9px text-text-muted">{tPublish("notLoaded")}</span>
						)}
					</button>
					{publishPanel === "ai" && (
						<div className="flex-1 min-h-0 overflow-y-auto scrollbar-thin border-b border-border">
							<div
								ref={setAiCopyHost}
								className="p-2 space-y-1.5 min-h-[4rem]"
							/>
						</div>
					)}

					<button
						type="button"
						data-tour="publish-panel-review"
						aria-expanded={publishPanel === "review"}
						onClick={() => setPublishPanel("review")}
						className="shrink-0 flex items-center justify-between gap-2 px-3 py-2 border-b border-border text-left hover:bg-background-tertiary/60 transition-colors"
					>
						<span className="flex items-center gap-1.5 text-11px font-semibold uppercase tracking-wider text-text-secondary">
							<ChevronRight
								size={13}
								className={`transition-transform ${publishPanel === "review" ? "rotate-90" : ""}`}
							/>
							<ListVideo size={12} />
							{tPublish("toReview")}
							{reviewQueueCount > 0 && (
								<span className="text-text-muted normal-case tracking-normal font-medium">
									({reviewQueueCount})
								</span>
							)}
						</span>
					</button>
					<div
						className={
							publishPanel === "review"
								? "flex-1 min-h-0 overflow-hidden flex flex-col"
								: "hidden"
						}
					>
						{/* A guest's videos, and a device-only pipeline's, are posts kept
						    in this browser: shown here instead of the account's queue. */}
						{reviewNote ? (
							<LocalPostsPanel pipelineId={pipelineId} guest={reviewNote === "signup"} />
						) : null}
						{/* Kept mounted under the note: it also fills the AI copy
						    section above. */}
						<div className={reviewNote ? "hidden" : "contents"}>
							{/* Videos made on this device (the desktop app's bundled
							    editor, or this browser as a guest): sent from here
							    into this pipeline's queue. Renders nothing when none. */}
							{!reviewNote && pipelineId ? (
								<div className="px-3 pt-2 shrink-0 max-h-[40%] overflow-y-auto">
									<LocalPostsPanel pipelineId="*" guest={false} sendToPipelineId={pipelineId} compact />
								</div>
							) : null}
							{/* An image, text-only or outside video post, made here
							    and reviewed with the rest (lib/posting/post-kind.ts). */}
							{!reviewNote && pipelineId ? (
								<NewPostForm pipelineId={pipelineId} onCreated={() => setQueueRefreshKey((k) => k + 1)} />
							) : null}
							{/* This pipeline's queue: without preferSelected the rail
							    showed the open template's pipeline instead, so a clip
							    queued here from the export was not in the list. */}
							<ReviewQueueRail
								variant="embedded"
								preferSelected
								activeId={reviewActiveId}
								onSelect={(item) => onOpenReview?.(item)}
								pipelineId={pipelineId}
								reloadToken={reviewReloadToken + queueRefreshKey}
								socialCopy={{
									pipelineId,
									aiSettings: resolveGenerationAiSettings(publishingEntries),
									requiredTextRules:
										deriveRequiredRulesForGeneration(publishingEntries),
									targetPlatforms: resolveTargetPlatforms(publishingEntries),
								}}
								autoPostingEnabled={
									pipelineAgent.posting.enabled &&
									pipelineAgent.posting.publish !== "review"
								}
								onCopyGenerated={() => setQueueRefreshKey((k) => k + 1)}
								extractSocialCopy
								socialCopyHost={aiCopyHost}
								hideTitle
								onLlmStatusChange={setCopyLlmStatus}
								onGeneratingChange={setCopyGenerating}
								onQueueCountChange={setReviewQueueCount}
							/>
						</div>
					</div>

					{/* Past posts: replaces the
					    Schedule panel's Posted list. A guest's or device-only
					    pipeline's posts are not in the account, so it is left out. */}
					{!reviewNote && pipelineId ? (
						<>
							<button
								type="button"
								data-tour="past-posts"
								onClick={() => setPublishPanel(publishPanel === "past" ? "review" : "past")}
								className="shrink-0 flex items-center justify-between gap-2 px-3 py-2 border-t border-b border-border text-left hover:bg-background-tertiary/60 transition-colors"
							>
								<span className="flex items-center gap-1.5 text-11px font-semibold uppercase tracking-wider text-text-secondary">
									<ChevronRight
										size={13}
										className={`transition-transform ${publishPanel === "past" ? "rotate-90" : ""}`}
									/>
									<History size={12} />
									{tPublish("pastPosts")}
								</span>
							</button>
							{publishPanel === "past" ? (
								<div className="flex-1 min-h-0 overflow-y-auto">
									<PastPostsList pipelineId={pipelineId} />
								</div>
							) : null}
						</>
					) : null}
				</div>
			</div>
		</div>
	);
};

/* ------------------------------------------------------------------ */
/*  Publishing Profiles section (unified settings + text rules)        */
/* ------------------------------------------------------------------ */

/** Per-platform publishing setting controls (Type / Privacy / …). */
const PlatformPublishingControls: React.FC<{
	platform: string;
	settings: Record<string, unknown>;
	onUpdate: (key: string, value: unknown) => void;
}> = ({ platform, settings, onUpdate }) => {
	const t = useTranslations("pipelinePublish.drawer.profiles");
	const selectCls =
		"bg-background-tertiary border border-border rounded text-10px px-1.5 py-0.5 text-text-primary";
	if (platform === "youtube") {
		return (
			<>
				<div className="flex items-center justify-between text-10px">
					<span className="text-text-muted">{t("type")}</span>
					<select
						className={selectCls}
						value={(settings.type as string) || "video"}
						onChange={(e) => onUpdate("type", e.target.value)}
					>
						<option value="video">{t("standardVideo")}</option>
						<option value="short">{t("youtubeShort")}</option>
					</select>
				</div>
				<div className="flex items-center justify-between text-10px">
					<span className="text-text-muted">{t("privacy")}</span>
					<select
						className={selectCls}
						value={(settings.privacyLevel as string) || "public"}
						onChange={(e) => onUpdate("privacyLevel", e.target.value)}
					>
						<option value="public">{t("public")}</option>
						<option value="unlisted">{t("unlisted")}</option>
						<option value="private">{t("private")}</option>
					</select>
				</div>
			</>
		);
	}
	if (platform === "instagram") {
		return (
			<>
				<div className="flex items-center justify-between text-10px">
					<span className="text-text-muted">{t("type")}</span>
					<select
						className={selectCls}
						value={(settings.type as string) || "reel"}
						onChange={(e) => onUpdate("type", e.target.value)}
					>
						<option value="reel">{t("reel")}</option>
						<option value="post">{t("feedPost")}</option>
						<option value="story">{t("story")}</option>
					</select>
				</div>
				<label className="flex items-center justify-between text-10px">
					<span className="text-text-muted">{t("showOnFeed")}</span>
					<input
						type="checkbox"
						className="rounded accent-primary"
						checked={settings.showOnFeed !== false}
						onChange={(e) => onUpdate("showOnFeed", e.target.checked)}
					/>
				</label>
			</>
		);
	}
	if (platform === "facebook") {
		return (
			<div className="flex items-center justify-between text-10px">
				<span className="text-text-muted">{t("type")}</span>
				<select
					className={selectCls}
					value={(settings.type as string) || "reel"}
					onChange={(e) => onUpdate("type", e.target.value)}
				>
					<option value="reel">{t("reel")}</option>
					<option value="post">{t("feedPost")}</option>
				</select>
			</div>
		);
	}
	if (platform === "tiktok") {
		return (
			<div className="flex items-center justify-between text-10px">
				<span className="text-text-muted">{t("privacy")}</span>
				<select
					className={selectCls}
					value={(settings.privacyLevel as string) || "PUBLIC_TO_EVERYONE"}
					onChange={(e) => onUpdate("privacyLevel", e.target.value)}
				>
					<option value="PUBLIC_TO_EVERYONE">{t("public")}</option>
					<option value="MUTUAL_FOLLOW_FRIENDS">{t("friends")}</option>
					<option value="SELF_ONLY">{t("private")}</option>
				</select>
			</div>
		);
	}
	if (platform === "linkedin") {
		return (
			<label className="flex items-center justify-between text-10px">
				<span className="text-text-muted">{t("postAsPdf")}</span>
				<input
					type="checkbox"
					className="rounded accent-primary"
					checked={settings.postAsPdf === true}
					onChange={(e) => onUpdate("postAsPdf", e.target.checked)}
				/>
			</label>
		);
	}
	return (
		<p className="text-9px text-text-muted">
			{t("noExtraOptions")}
		</p>
	);
};

/** Inline form to add a text requirement to a profile. */
const TextRuleForm: React.FC<{
	onAdd: (rule: ProfileTextRule) => void;
	onCancel: () => void;
}> = ({ onAdd, onCancel }) => {
	const t = useTranslations("pipelinePublish.drawer.profiles");
	const [field, setField] = useState<ProfileTextRule["field"]>("description");
	const [mode, setMode] = useState<ProfileTextRule["mode"]>("merge");
	const [position, setPosition] =
		useState<ProfileTextRule["position"]>("append");
	const [text, setText] = useState("");

	const selectCls =
		"w-full text-10px border border-border rounded px-1.5 py-1 bg-background-tertiary text-text-primary";

	const submit = () => {
		if (!text.trim()) return;
		onAdd({
			id: randomId("tr"),
			field,
			mode,
			position: mode === "replace" ? "append" : position,
			text: text.trim(),
		});
	};

	return (
		<div className="rounded-md border border-border bg-background-tertiary p-2 space-y-2">
			<div>
				<span className="text-9px font-medium text-text-muted mb-1 block">
					{t("mode")}
				</span>
				<div className="flex gap-1">
					{(["merge", "replace"] as const).map((m) => (
						<button
							key={m}
							type="button"
							onClick={() => setMode(m)}
							className={`flex-1 py-1 rounded text-9px font-semibold border transition-all ${
								mode === m
									? "bg-primary text-primary-foreground border-primary"
									: "bg-background-secondary text-text-secondary border-border hover:border-primary/50"
							}`}
						>
							{m === "merge" ? t("mergeWithAi") : t("exactSkipAi")}
						</button>
					))}
				</div>
			</div>
			<div
				className={`grid gap-2 ${mode === "merge" ? "grid-cols-2" : "grid-cols-1"}`}
			>
				<div>
					<span className="text-9px font-medium text-text-muted mb-1 block">
						{t("field")}
					</span>
					<select
						className={selectCls}
						value={field}
						onChange={(e) =>
							setField(e.target.value as ProfileTextRule["field"])
						}
					>
						{TEXT_FIELD_OPTIONS.map((o) => (
							<option key={o.value} value={o.value}>
								{t(`fields.${o.value}`)}
							</option>
						))}
					</select>
				</div>
				{mode === "merge" && (
					<div>
						<span className="text-9px font-medium text-text-muted mb-1 block">
							{t("position")}
						</span>
						<select
							className={selectCls}
							value={position}
							onChange={(e) =>
								setPosition(e.target.value as ProfileTextRule["position"])
							}
						>
							{TEXT_POSITION_OPTIONS.map((o) => (
								<option key={o.value} value={o.value}>
									{t(`positions.${o.value}`)}
								</option>
							))}
						</select>
					</div>
				)}
			</div>
			<textarea
				value={text}
				onChange={(e) => setText(e.target.value)}
				placeholder={t("textPlaceholder")}
				rows={2}
				className="w-full text-10px border border-border rounded px-1.5 py-1 bg-background-secondary text-text-primary resize-none focus:outline-none focus:ring-1 focus:ring-primary/40"
			/>
			<div className="flex justify-end gap-2">
				<button
					type="button"
					onClick={onCancel}
					className="text-10px text-text-muted hover:text-text-primary px-2 py-1 rounded border border-border transition-colors"
				>
					{t("cancel")}
				</button>
				<button
					type="button"
					onClick={submit}
					disabled={!text.trim()}
					className="text-10px text-primary-foreground bg-primary hover:bg-primary/90 disabled:opacity-40 px-2.5 py-1 rounded transition-colors font-medium"
				>
					{t("addRule")}
				</button>
			</div>
		</div>
	);
};

/**
 * Boolean AI-copy control. For the "all" scope it renders a simple on/off
 * toggle (defaulting from the pipeline-wide default). For platform/account
 * scopes it renders a 3-state Inherit / On / Off selector so "unset" (inherit
 * from the parent scope) stays representable.
 */
const AiBooleanControl: React.FC<{
	label: string;
	isAll: boolean;
	value: boolean | undefined;
	defaultValue: boolean;
	onChange: (v: boolean | undefined) => void;
}> = ({ label, isAll, value, defaultValue, onChange }) => {
	const t = useTranslations("pipelinePublish.drawer.profiles");
	if (isAll) {
		const checked = value ?? defaultValue;
		return (
			<label className="flex items-center justify-between cursor-pointer">
				<span className="text-10px text-text-secondary">{label}</span>
				<button
					type="button"
					onClick={() => onChange(!checked)}
					className={`relative w-8 h-[18px] rounded-full transition-colors ${
						checked ? "bg-primary" : "bg-border"
					}`}
				>
					<span
						className={`absolute top-[2px] left-[2px] w-[14px] h-[14px] rounded-full bg-white shadow transition-transform ${
							checked ? "translate-x-[14px]" : ""
						}`}
					/>
				</button>
			</label>
		);
	}

	const options: { key: string; label: string; val: boolean | undefined }[] = [
		{ key: "inherit", label: t("inherit"), val: undefined },
		{ key: "on", label: t("on"), val: true },
		{ key: "off", label: t("off"), val: false },
	];
	return (
		<div className="flex items-center justify-between gap-2">
			<span className="text-10px text-text-secondary">{label}</span>
			<div className="flex gap-1">
				{options.map((o) => (
					<button
						key={o.key}
						type="button"
						onClick={() => onChange(o.val)}
						className={`px-2 py-0.5 rounded text-9px font-semibold border transition-all ${
							value === o.val
								? "bg-primary text-primary-foreground border-primary shadow-sm"
								: "bg-background-secondary text-text-secondary border-border hover:border-primary/50"
						}`}
					>
						{o.label}
					</button>
				))}
			</div>
		</div>
	);
};

/** Compact labeled switch used for Copy vs Auto post on an account card. */
const AccountFlagToggle: React.FC<{
	label: string;
	checked: boolean;
	title?: string;
	onChange: (next: boolean) => void;
}> = ({ label, checked, title, onChange }) => (
	<label
		className="flex items-center justify-end gap-1.5 cursor-pointer"
		title={title}
	>
		<span className="text-8px font-semibold uppercase tracking-wider text-text-muted">
			{label}
		</span>
		<button
			type="button"
			role="switch"
			aria-checked={checked}
			aria-label={label}
			onClick={() => onChange(!checked)}
			className={`relative w-7 h-4 rounded-full transition-colors ${
				checked ? "bg-primary" : "bg-border"
			}`}
		>
			<span
				className={`absolute top-0.5 left-0.5 h-3 w-3 rounded-full bg-white shadow-sm transition-transform ${
					checked ? "translate-x-3" : ""
				}`}
			/>
		</button>
	</label>
);

/** A single unified profile card: scope header + publishing settings + text rules. */
const PublishingEntryCard: React.FC<{
	entry: PublishingProfileEntry;
	onRemove: () => void;
	onUpdateSetting: (key: string, value: unknown) => void;
	onUpdateAiCopy: <K extends keyof ProfileAiCopy>(
		key: K,
		value: ProfileAiCopy[K],
	) => void;
	onAddTextRule: (rule: ProfileTextRule) => void;
	onRemoveTextRule: (ruleId: string) => void;
	onTogglePost: (post: boolean) => void;
	onToggleGenerate: (generate: boolean) => void;
}> = ({
	entry,
	onRemove,
	onUpdateSetting,
	onUpdateAiCopy,
	onAddTextRule,
	onRemoveTextRule,
	onTogglePost,
	onToggleGenerate,
}) => {
	const t = useTranslations("pipelinePublish.drawer.profiles");
	const [showRuleForm, setShowRuleForm] = useState(false);
	const [aiExpanded, setAiExpanded] = useState(false);
	const aiFieldId = useId();

	const isAll = entry.scope === "all";
	const platform = entry.platform;
	const title = isAll
		? t("allPlatforms")
		: entry.scope === "account"
			? entry.accountName || t("account")
			: PLATFORM_LABELS[platform ?? ""] || platform;
	const subtitle = isAll
		? t("everyPlatform")
		: entry.scope === "account"
			? PLATFORM_LABELS[platform ?? ""] || platform
			: t("platformDefault");
	const avatarColor = isAll
		? "var(--gray-10)"
		: platformBrand(platform).color;
	const avatarChar = isAll ? "∗" : (title || "?")[0]?.toUpperCase();

	// AI copy: for the "all" scope, fall back to pipeline-wide defaults;
	// for platform/account scopes, unset fields inherit from the parent scope.
	const ai = entry.aiCopy ?? {};
	const aiTone: AITone | undefined =
		ai.tone ?? (isAll ? DEFAULT_AI_COPY.tone : undefined);
	const aiLength: AILength | undefined =
		ai.length ?? (isAll ? DEFAULT_AI_COPY.length : undefined);
	const aiSummary = `${aiTone ? t(`tones.${aiTone}`) : t("inherit")} · ${aiLength ? t(`lengths.${aiLength}`) : t("inherit")}`;
	const toneBtnCls = (selected: boolean) =>
		`px-1.5 py-1.5 rounded-md text-10px font-semibold border transition-all ${
			selected
				? "bg-primary text-primary-foreground border-primary shadow-sm"
				: "bg-background-secondary text-text-secondary border-border hover:border-primary/50"
		}`;

	const isAccount = entry.scope === "account";
	const posting = isAccount && entry.post === true;
	const generatingCopy = isAccount && entry.generate !== false;

	return (
		<div
			className={`border rounded-lg p-2.5 bg-background-secondary ${
				posting ? "border-primary/50" : "border-border"
			}`}
		>
			<div className="flex items-center gap-2 mb-2">
				<span
					className="w-5 h-5 rounded-full flex items-center justify-center text-white text-10px font-bold shrink-0"
					style={{ background: avatarColor }}
				>
					{avatarChar}
				</span>
				<div className="flex-1 min-w-0">
					<p className="text-11px font-medium text-text-primary truncate">
						{title}
					</p>
					<p className="text-9px text-text-muted capitalize">{subtitle}</p>
				</div>
				{isAll && (
					<span
						className="text-8px font-semibold text-text-muted uppercase tracking-wider shrink-0"
						title={t("rulesAllTitle")}
					>
						{t("rules")}
					</span>
				)}
				{entry.scope === "platform" && (
					<span
						className="text-8px font-semibold text-text-muted uppercase tracking-wider shrink-0"
						title={t("rulesPlatformTitle")}
					>
						{t("rules")}
					</span>
				)}
				{isAccount && (
					<div className="flex flex-col gap-1 shrink-0">
						<AccountFlagToggle
							label={t("copy")}
							checked={generatingCopy}
							title={t("copyTitle")}
							onChange={onToggleGenerate}
						/>
						<AccountFlagToggle
							label={t("autoPost")}
							checked={posting}
							title={t("autoPostTitle")}
							onChange={onTogglePost}
						/>
					</div>
				)}
				{!isAll && (
					<button
						type="button"
						onClick={onRemove}
						className="p-0.5 text-text-muted hover:text-red-11 transition-colors"
						title={t("remove")}
					>
						<X size={13} />
					</button>
				)}
			</div>

			{/* Publishing settings (account + platform scope) */}
			{!isAll && platform && (
				<div className="space-y-1.5 ml-7 mb-2">
					<p className="text-9px font-semibold text-text-muted uppercase tracking-wider">
						{t("publishing")}
					</p>
					<PlatformPublishingControls
						platform={platform}
						settings={entry.settings ?? {}}
						onUpdate={onUpdateSetting}
					/>
				</div>
			)}

			{/* Text requirements (all scopes) */}
			<div className="space-y-1.5 ml-7">
				<p className="text-9px font-semibold text-text-muted uppercase tracking-wider">
					{t("textRequirements")}
				</p>
				{entry.textRules.map((rule) => (
					<div
						key={rule.id}
						className="flex items-start gap-2 p-1.5 rounded bg-background-tertiary border border-border"
					>
						<div className="flex-1 min-w-0 space-y-0.5">
							<div className="flex items-center gap-1 flex-wrap text-9px">
								<span className="text-text-secondary capitalize">
									{t(`fields.${rule.field}`)}
								</span>
								<span className="text-text-muted">·</span>
								{rule.mode === "replace" ? (
									<span className="text-red-11 font-medium">{t("exact")}</span>
								) : (
									<span className="text-text-muted">
										{rule.position === "prepend" ? t("positions.prepend") : t("positions.append")}
									</span>
								)}
							</div>
							<p className="text-text-secondary truncate font-mono text-9px">
								{rule.text}
							</p>
						</div>
						<button
							type="button"
							onClick={() => onRemoveTextRule(rule.id)}
							className="p-0.5 text-text-muted hover:text-red-11 transition-colors shrink-0"
							title={t("removeRule")}
						>
							<X size={11} />
						</button>
					</div>
				))}
				{showRuleForm ? (
					<TextRuleForm
						onAdd={(rule) => {
							onAddTextRule(rule);
							setShowRuleForm(false);
						}}
						onCancel={() => setShowRuleForm(false)}
					/>
				) : (
					<button
						type="button"
						onClick={() => setShowRuleForm(true)}
						className="w-full flex items-center justify-center gap-1 py-1 rounded border border-dashed border-border text-text-muted hover:border-primary/50 hover:text-primary transition-colors text-9px font-medium"
					>
						<Plus size={11} /> {t("addTextRule")}
					</button>
				)}
			</div>

			{/* AI copy (all scopes) — grouped beneath Text Requirements */}
			<div className="ml-7 mt-2">
				<div className="rounded-md border border-border bg-background-tertiary">
					<div className="flex items-center gap-2 p-2">
						<Sparkles size={12} className="text-primary shrink-0" />
						<button
							type="button"
							onClick={() => setAiExpanded(!aiExpanded)}
							className="text-10px font-semibold text-text-primary flex items-center gap-1 hover:text-primary transition-colors"
						>
							{t("aiCopy")}
							<ChevronRight
								size={11}
								className={`transition-transform ${aiExpanded ? "rotate-90" : ""}`}
							/>
						</button>
						<span className="ml-auto text-9px font-medium text-primary bg-primary/10 px-1.5 py-0.5 rounded-full capitalize">
							{aiSummary}
						</span>
					</div>

					{aiExpanded && (
						<div className="px-2 pb-2 space-y-2.5 border-t border-border pt-2">
							{/* Tone */}
							<div>
								<span id={`${aiFieldId}-tone`} className="text-9px font-medium text-text-muted mb-1 block">
									{t("tone")}
								</span>
								<div role="group" aria-labelledby={`${aiFieldId}-tone`} className="grid grid-cols-4 gap-1">
									{!isAll && (
										<button
											type="button"
											onClick={() => onUpdateAiCopy("tone", undefined)}
											className={toneBtnCls(ai.tone === undefined)}
										>
											{t("inherit")}
										</button>
									)}
									{AI_TONE_OPTIONS.map((opt) => (
										<button
											key={opt.value}
											type="button"
											onClick={() => onUpdateAiCopy("tone", opt.value)}
											className={toneBtnCls(ai.tone === opt.value)}
										>
											{opt.emoji} {t(`tones.${opt.value}`)}
										</button>
									))}
								</div>
							</div>

							{/* Text Length */}
							<div>
								<span id={`${aiFieldId}-length`} className="text-9px font-medium text-text-muted mb-1 block">
									{t("textLength")}
								</span>
								<div role="group" aria-labelledby={`${aiFieldId}-length`} className="flex gap-1">
									{!isAll && (
										<button
											type="button"
											onClick={() => onUpdateAiCopy("length", undefined)}
											className={`flex-1 py-1.5 rounded-md text-10px font-semibold border transition-all ${
												ai.length === undefined
													? "bg-primary text-primary-foreground border-primary shadow-sm"
													: "bg-background-secondary text-text-secondary border-border hover:border-primary/50"
											}`}
										>
											{t("inherit")}
										</button>
									)}
									{AI_LENGTH_OPTIONS.map((opt) => (
										<button
											key={opt.value}
											type="button"
											onClick={() => onUpdateAiCopy("length", opt.value)}
											className={`flex-1 py-1.5 rounded-md text-10px font-semibold border transition-all ${
												ai.length === opt.value
													? "bg-primary text-primary-foreground border-primary shadow-sm"
													: "bg-background-secondary text-text-secondary border-border hover:border-primary/50"
											}`}
										>
											{t(`lengths.${opt.value}`)}
										</button>
									))}
								</div>
							</div>

							{/* Language */}
							<div>
								<label htmlFor={`${aiFieldId}-language`} className="text-9px font-medium text-text-muted mb-1 block">
									{t("language")}
								</label>
								<select
									id={`${aiFieldId}-language`}
									value={ai.language ?? ""}
									onChange={(e) => onUpdateAiCopy("language", e.target.value || undefined)}
									className="w-full h-7 rounded-md border border-border bg-background-secondary px-2 text-10px text-text-primary"
								>
									<option value="">{isAll ? t("sameAsVideo") : t("inherit")}</option>
									{OUTPUT_LANGUAGES.map((lang) => (
										<option key={lang.code} value={lang.code}>
											{lang.name}
										</option>
									))}
								</select>
							</div>

							{/* Character Range */}
							<div>
								<span id={`${aiFieldId}-chars`} className="text-9px font-medium text-text-muted mb-1 block">
									{t("characterRange")}
								</span>
								<div role="group" aria-labelledby={`${aiFieldId}-chars`} className="flex gap-2 items-center">
									<input
										type="number"
										placeholder={t("min")}
										value={ai.minChars ?? ""}
										onChange={(e) =>
											onUpdateAiCopy(
												"minChars",
												e.target.value ? parseInt(e.target.value) : undefined,
											)
										}
										className="flex-1 min-w-0 px-2 py-1 text-10px border border-border rounded-md bg-background-secondary text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-1 focus:ring-primary/40"
									/>
									<span className="text-10px text-text-muted shrink-0">
										–
									</span>
									<input
										type="number"
										placeholder={t("max")}
										value={ai.maxChars ?? ""}
										onChange={(e) =>
											onUpdateAiCopy(
												"maxChars",
												e.target.value ? parseInt(e.target.value) : undefined,
											)
										}
										className="flex-1 min-w-0 px-2 py-1 text-10px border border-border rounded-md bg-background-secondary text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-1 focus:ring-primary/40"
									/>
								</div>
							</div>

							{/* Hashtags per Post */}
							<div>
								{isAll ? (
									<>
										<label htmlFor={`${aiFieldId}-hashtags`} className="text-9px font-medium text-text-muted mb-1 block">
											{t("hashtagsPerPostColon")}{" "}
											<span className="text-primary font-bold">
												{ai.hashtagCount ?? DEFAULT_AI_COPY.hashtagCount}
											</span>
										</label>
										<input
											id={`${aiFieldId}-hashtags`}
											type="range"
											min={0}
											max={30}
											value={ai.hashtagCount ?? DEFAULT_AI_COPY.hashtagCount}
											onChange={(e) =>
												onUpdateAiCopy("hashtagCount", parseInt(e.target.value))
											}
											className="w-full h-1 accent-primary"
										/>
										<div className="flex justify-between text-8px text-text-muted mt-0.5">
											<span>0</span>
											<span>15</span>
											<span>30</span>
										</div>
									</>
								) : (
									<div className="flex items-center justify-between">
										<label htmlFor={`${aiFieldId}-hashtags`} className="text-9px font-medium text-text-muted">
											{t("hashtagsPerPost")}
										</label>
										<input
											id={`${aiFieldId}-hashtags`}
											type="number"
											min={0}
											max={30}
											placeholder={t("inherit")}
											value={ai.hashtagCount ?? ""}
											onChange={(e) =>
												onUpdateAiCopy(
													"hashtagCount",
													e.target.value ? parseInt(e.target.value) : undefined,
												)
											}
											className="w-20 px-2 py-1 text-10px border border-border rounded-md bg-background-secondary text-text-primary placeholder:text-text-muted focus:outline-none focus:ring-1 focus:ring-primary/40"
										/>
									</div>
								)}
							</div>

							{/* Include emojis */}
							<AiBooleanControl
								label={t("includeEmojis")}
								isAll={isAll}
								value={ai.includeEmojis}
								defaultValue={DEFAULT_AI_COPY.includeEmojis}
								onChange={(v) => onUpdateAiCopy("includeEmojis", v)}
							/>

							{/* Include CTA */}
							<AiBooleanControl
								label={t("includeCta")}
								isAll={isAll}
								value={ai.includeCTA}
								defaultValue={DEFAULT_AI_COPY.includeCTA}
								onChange={(v) => onUpdateAiCopy("includeCTA", v)}
							/>
						</div>
					)}
				</div>
			</div>
		</div>
	);
};

const PublishingProfilesSection: React.FC<{
	entries: PublishingProfileEntry[];
	onChange: React.Dispatch<React.SetStateAction<PublishingProfileEntry[]>>;
	socialAccounts: SocialAccount[];
}> = ({ entries, onChange, socialAccounts }) => {
	const t = useTranslations("pipelinePublish.drawer.profiles");
	const [expanded, setExpanded] = useState(true);
	const [showDropdown, setShowDropdown] = useState(false);
	const [search, setSearch] = useState("");
	const dropdownRef = useRef<HTMLDivElement>(null);

	useEffect(() => {
		if (!showDropdown) {
			setSearch("");
			return;
		}
		const handler = (e: MouseEvent) => {
			if (
				dropdownRef.current &&
				!dropdownRef.current.contains(e.target as Node)
			) {
				setShowDropdown(false);
			}
		};
		document.addEventListener("mousedown", handler);
		return () => document.removeEventListener("mousedown", handler);
	}, [showDropdown]);

	const updateEntry = (
		id: string,
		updater: (e: PublishingProfileEntry) => PublishingProfileEntry,
	) => onChange((prev) => prev.map((e) => (e.id === id ? updater(e) : e)));
	const removeEntry = (id: string) =>
		onChange((prev) => prev.filter((e) => e.id !== id));
	const addEntry = (entry: PublishingProfileEntry) =>
		onChange((prev) => [...prev, entry]);

	const availableAccounts = socialAccounts.filter(
		(a) => !entries.some((e) => e.scope === "account" && e.accountId === a.id),
	);
	const availablePlatforms = PLATFORM_OPTIONS.filter(
		(p) =>
			!entries.some((e) => e.scope === "platform" && e.platform === p.value),
	);
	const hasAllScope = entries.some((e) => e.scope === "all");

	const query = search.trim().toLowerCase();
	const showAllOption =
		!hasAllScope &&
		("all platforms".includes(query) ||
			t("allPlatforms").toLowerCase().includes(query) ||
			query === "");
	const filteredPlatforms = availablePlatforms.filter((p) =>
		p.label.toLowerCase().includes(query),
	);
	const filteredAccounts = availableAccounts.filter(
		(a) =>
			a.name.toLowerCase().includes(query) ||
			a.platform.replace("_", " ").toLowerCase().includes(query),
	);
	const noMatches =
		!showAllOption &&
		filteredPlatforms.length === 0 &&
		filteredAccounts.length === 0;

	const addAccount = (account: SocialAccount) => {
		addEntry({
			id: randomId("pp"),
			scope: "account",
			accountId: account.id,
			accountName: account.name,
			platform: account.platform,
			settings: { ...(PLATFORM_DEFAULT_SETTINGS[account.platform] ?? {}) },
			textRules: [],
			post: false,
			generate: true,
		});
		setShowDropdown(false);
	};
	const addPlatform = (platform: string) => {
		addEntry({
			id: randomId("pp"),
			scope: "platform",
			platform,
			settings: { ...(PLATFORM_DEFAULT_SETTINGS[platform] ?? {}) },
			textRules: [],
		});
		setShowDropdown(false);
	};
	const addAll = () => {
		addEntry({ id: randomId("pp"), scope: "all", settings: {}, textRules: [] });
		setShowDropdown(false);
	};

	return (
		<div className="space-y-2">
			<div
				className={`rounded-lg border transition-colors bg-background-tertiary ${
					entries.length > 0 ? "border-primary/60" : "border-border"
				}`}
			>
				<div className="flex items-start gap-2.5 p-2.5">
					<Share2 size={14} className="text-primary mt-0.5 shrink-0" />
					<div className="flex-1 min-w-0">
						<div className="flex justify-between items-center">
							<button
								type="button"
								onClick={() => setExpanded(!expanded)}
								className="text-11px font-medium text-text-primary flex items-center gap-1 hover:text-primary transition-colors"
							>
								{t("title")}
								<ChevronRight
									size={12}
									className={`transition-transform ${expanded ? "rotate-90" : ""}`}
								/>
							</button>
							{entries.length > 0 && (
								<span className="text-9px font-medium text-primary bg-primary/10 px-1.5 py-0.5 rounded-full">
									<PublishingAccountsHeader entries={entries} leaveInReview={false} />
									{" · "}
									{t("profileCount", { count: entries.length })}
								</span>
							)}
						</div>
						<p className="text-9px text-text-muted mt-0.5 leading-relaxed">
							{t("hint")}
						</p>
					</div>
				</div>

				{expanded && (
					<div className="px-2.5 pb-2.5 space-y-2 border-t border-border pt-2.5">
						{entries.map((entry) => (
							<PublishingEntryCard
								key={entry.id}
								entry={entry}
								onRemove={() => removeEntry(entry.id)}
								onTogglePost={(post) =>
									updateEntry(entry.id, (e) => ({ ...e, post }))
								}
								onToggleGenerate={(generate) =>
									updateEntry(entry.id, (e) => ({ ...e, generate }))
								}
								onUpdateSetting={(key, value) =>
									updateEntry(entry.id, (e) => ({
										...e,
										settings: { ...e.settings, [key]: value },
									}))
								}
								onUpdateAiCopy={(key, value) =>
									updateEntry(entry.id, (e) => ({
										...e,
										aiCopy: { ...e.aiCopy, [key]: value },
									}))
								}
								onAddTextRule={(rule) =>
									updateEntry(entry.id, (e) => ({
										...e,
										textRules: [...e.textRules, rule],
									}))
								}
								onRemoveTextRule={(ruleId) =>
									updateEntry(entry.id, (e) => ({
										...e,
										textRules: e.textRules.filter((r) => r.id !== ruleId),
									}))
								}
							/>
						))}

						{/* Add profile button */}
						<div className="relative" ref={dropdownRef}>
							<button
								type="button"
								onClick={() => setShowDropdown(!showDropdown)}
								className="w-full flex items-center justify-center gap-1.5 py-2 rounded-lg border-2 border-dashed border-border text-text-muted hover:border-primary/60 hover:text-primary transition-colors text-11px font-medium"
							>
								<Plus size={13} />
								{t("addProfile")}
							</button>
							{showDropdown && (
								<div className="absolute bottom-full left-0 right-0 mb-1 bg-background-secondary rounded-lg border border-border shadow-xl z-50 max-h-64 overflow-y-auto">
									{/* Search box */}
									<div className="sticky top-0 bg-background-secondary border-b border-border p-2">
										<div className="relative">
											<Search
												size={12}
												className="absolute left-2 top-1/2 -translate-y-1/2 text-text-muted pointer-events-none"
											/>
											<input
												type="text"
												autoFocus
												value={search}
												onChange={(e) => setSearch(e.target.value)}
												placeholder={t("searchPlaceholder")}
												className="w-full pl-7 pr-2 py-1.5 text-11px rounded-md bg-background-tertiary border border-border text-text-primary placeholder:text-text-muted focus:border-primary/60 outline-none"
											/>
										</div>
									</div>

									{/* All Platforms */}
									{showAllOption && (
										<button
											type="button"
											onClick={addAll}
											className="w-full flex items-center gap-2.5 px-3 py-2 hover:bg-background-tertiary transition-colors text-left"
										>
											<span className="w-5 h-5 rounded-full flex items-center justify-center text-white text-10px font-bold shrink-0 bg-gray-8">
												∗
											</span>
											<p className="text-11px font-medium text-text-primary truncate">
												{t("allPlatforms")}
											</p>
										</button>
									)}

									{/* Platforms */}
									{filteredPlatforms.length > 0 && (
										<p className="text-9px font-semibold text-text-muted uppercase tracking-wider px-3 pt-2 pb-1">
											{t("platforms")}
										</p>
									)}
									{filteredPlatforms.map((p) => (
										<button
											key={p.value}
											type="button"
											onClick={() => addPlatform(p.value)}
											className="w-full flex items-center gap-2.5 px-3 py-2 hover:bg-background-tertiary transition-colors text-left"
										>
											<span
												className="w-5 h-5 rounded-full flex items-center justify-center text-white text-10px font-bold shrink-0"
												style={{
													background: platformBrand(p.value).color,
												}}
											>
												{p.label[0]?.toUpperCase()}
											</span>
											<p className="text-11px font-medium text-text-primary truncate">
												{p.label}
											</p>
										</button>
									))}

									{/* Profiles (connected accounts) */}
									{filteredAccounts.length > 0 && (
										<p className="text-9px font-semibold text-text-muted uppercase tracking-wider px-3 pt-2 pb-1">
											{t("profiles")}
										</p>
									)}
									{filteredAccounts.map((account) => (
										<button
											key={account.id}
											type="button"
											onClick={() => addAccount(account)}
											className="w-full flex items-center gap-2.5 px-3 py-2 hover:bg-background-tertiary transition-colors text-left"
										>
											<span
												className="w-5 h-5 rounded-full flex items-center justify-center text-white text-10px font-bold shrink-0"
												style={{
													background:
														platformBrand(account.platform).color,
												}}
											>
												{account.name[0]?.toUpperCase()}
											</span>
											<div className="flex-1 min-w-0">
												<p className="text-11px font-medium text-text-primary truncate">
													{account.name}
												</p>
												<p className="text-9px text-text-muted capitalize">
													{account.platform.replace("_", " ")}
												</p>
											</div>
										</button>
									))}

									{noMatches && (
										<p className="text-10px text-text-muted text-center py-3">
											{query
												? t("noMatches")
												: socialAccounts.length === 0
													? t("noConnectedAccounts")
													: t("everythingAdded")}
										</p>
									)}
								</div>
							)}
						</div>
					</div>
				)}
			</div>
		</div>
	);
};

/* ------------------------------------------------------------------ */
/*  Auto generation + AI Model + output quality + Generate Ideas Now */
/* ------------------------------------------------------------------ */

const ClipIdeasGenerateSection: React.FC<{
	avatarIds?: string[];
	state: ClipIdeasControllerState | null;
	controllerRef: React.MutableRefObject<ClipIdeasController | null>;
	/** Whether the inline Clip Ideas results section is expanded. */
	expanded: boolean;
	/** Toggle the inline Clip Ideas results section. */
	onToggleExpanded: () => void;
	agent: PipelineAgentSettings;
	onAgentChange: (next: PipelineAgentSettings) => void;
	pipelineId: string;
	footageFiles: Array<{
		fileId: string;
		provider?: string;
		name?: string;
		url?: string;
		contentType?: string;
	}>;
	documentCount: number;
	/** The selected documents themselves, read in this browser when Generate Ideas Now runs here. */
	documentFiles: Array<{
		fileId: string;
		provider?: string;
		name?: string;
		url?: string;
		contentType?: string;
	}>;
	photoCount: number;
	reframe: ReframeSettings;
	onReframeChange: (
		updater: (prev: ReframeSettings) => ReframeSettings,
	) => void;
	apiExport?: ApiExportConfig;
	onApiExportChange: (next: ApiExportConfig) => void;
	clipLength: { min: number; max: number };
	onClipLengthChange: (key: "min" | "max", value: number | undefined) => void;
	bulkGenerate: BulkGenerateConfig;
	onBulkGenerateChange: (next: BulkGenerateConfig) => void;
}> = ({
	avatarIds,
	state,
	controllerRef,
	expanded,
	onToggleExpanded,
	agent,
	onAgentChange,
	pipelineId,
	footageFiles,
	documentCount,
	documentFiles,
	photoCount,
	reframe,
	onReframeChange,
	apiExport,
	onApiExportChange,
	clipLength,
	onClipLengthChange,
	bulkGenerate,
	onBulkGenerateChange,
}) => {
	const tc = useTranslations("pipelineGenerate.clipIdeas");
	const status = state?.llmStatus ?? "unloaded";
	const isReady = status === "ready";
	const isLoading = status === "loading";
	const analyzableCount = state?.analyzableCount ?? 0;
	const [rssFeedCount, setRssFeedCount] = useState(0);
	const [ideasBusy, setIdeasBusy] = useState(false);
	const [calendarOpen, setCalendarOpen] = useState(false);
	const [ideasError, setIdeasError] = useState<string | undefined>();
	const [graphLabel, setGraphLabel] = useState<string | null>(null);
	const plannerSourceCount = documentCount + rssFeedCount + photoCount;
	const looksOn =
		agent.avatarLooks?.enabled === true &&
		agent.avatarLooks.imagesPerRun + agent.avatarLooks.videosPerRun > 0 &&
		(avatarIds?.length ?? 0) > 0;
	const canAnalyze =
		footageFiles.length > 0 || plannerSourceCount > 0 || looksOn;
	const analyzing = (state?.analyzing ?? false) || ideasBusy;
	const previewLines = conversionPreviewParts({
		documentCount,
		photoCount,
		footageCount: footageFiles.length,
		rssFeedCount,
		brandIdeasPerRun: agent.brandIdeasPerRun,
		avatarLooksCount: looksOn
			? agent.avatarLooks!.imagesPerRun + agent.avatarLooks!.videosPerRun
			: 0,
	}).map((part) => tc(`preview.${part.id}` as never, part.values as never));

	// A guest, or a pipeline saved on this device, has no server to plan from:
	// Generate Ideas Now runs here, with the model loaded above. Documents get
	// ideas written by the model; transcribed footage goes to the clip-ideas
	// panel's own in-browser pass.
	const guest = useUIStore((s) => s.sessionMode === "guest");
	const runsHere = guest || isLocalPipelineId(pipelineId);
	const canRunHere = footageFiles.length > 0 || documentFiles.length > 0;
	const [hereIdeas, setHereIdeas] = useState<LocalDocIdea[]>([]);
	const [hereStatus, setHereStatus] = useState<string | null>(null);
	const [copiedIdea, setCopiedIdea] = useState<number | null>(null);
	useEffect(() => {
		if (!runsHere) return;
		let cancelled = false;
		void import("../services/local-doc-ideas").then((m) => {
			if (!cancelled) setHereIdeas(m.loadLocalDocIdeas(pipelineId));
		});
		return () => {
			cancelled = true;
		};
	}, [runsHere, pipelineId]);

	/** Load the model when needed; throws with the words to show when it cannot. */
	const ensureModelHere = async () => {
		const { BrowserLLMEngine } = await import("@/lib/llm/engine");
		if (BrowserLLMEngine.getInstance().status === "ready") return;
		setHereStatus(tc("loadingModel"));
		try {
			await ctrl()?.loadModel();
		} catch (err) {
			throw new Error(err instanceof Error && err.message ? err.message : tc("modelNotLoaded"));
		}
		if (BrowserLLMEngine.getInstance().status !== "ready") throw new Error(tc("loadModelFirst"));
	};

	/** Generate Ideas Now's document half: the model writes ideas from the pipeline's documents. */
	const writeDocIdeasHere = async () => {
		const svc = await import("../services/local-doc-ideas");
		const settings = docIdeaSettingsFromPipeline({
			agent: {
				...agent,
				brandIdeasPerRun: Math.max(1, agent.brandIdeasPerRun || 5),
				// An AI storyline needs outside AI backends: the Claude artifact makes slideshows only.
				...(isClaudeArtifact() ? { documentTreatment: "slideshow" as const } : {}),
			},
			clipLength,
		});
		const result = await svc.runLocalDocIdeas({
			pipelineId,
			docs: documentFiles,
			settings,
			onProgress: setHereStatus,
		});
		setHereIdeas(result.all);
		return result;
	};

	const handleGenerateHere = async () => {
		if (!canRunHere || ideasBusy) return;
		setIdeasBusy(true);
		setIdeasError(undefined);
		setGraphLabel(null);
		try {
			try {
				await ensureModelHere();
			} catch (err) {
				setIdeasError(err instanceof Error ? err.message : tc("modelNotLoaded"));
				return;
			}
			if (documentFiles.length > 0) {
				const result = await writeDocIdeasHere();
				const n = result.ideas.length;
				const fromText = result.ideas.filter((i) => i.from === "outline").length;
				const parts: string[] = [];
				if (n === 0) {
					parts.push(
						result.skippedUsed > 0
							? tc("here.allSectionsUsed")
							: tc("here.noIdeas"),
					);
				} else {
					parts.push(tc("here.newIdeas", { count: n }));
					if (fromText > 0) {
						parts.push(
							fromText === n
								? tc("here.fromTextAll", { count: fromText })
								: tc("here.fromText", { count: fromText }),
						);
					}
					if (result.skippedUsed > 0) parts.push(tc("here.sectionsSkipped", { count: result.skippedUsed }));
				}
				setGraphLabel(parts.join(" "));
			}
			if (footageFiles.length > 0) {
				if ((state?.analyzableCount ?? 0) === 0) {
					setIdeasError(tc("transcribeFirst"));
				} else {
					ctrl()?.generate();
					if (!expanded) onToggleExpanded();
				}
			}
		} catch (e) {
			setIdeasError(e instanceof Error ? e.message : tc("generateFailed"));
		} finally {
			setHereStatus(null);
			setIdeasBusy(false);
		}
	};

	const pendingIdeas = hereIdeas.filter((i) => !i.templateGroupId).length;
	const handleMakeVideos = async () => {
		if (ideasBusy || pendingIdeas === 0) return;
		setIdeasBusy(true);
		setIdeasError(undefined);
		try {
			const svc = await import("../services/local-doc-ideas");
			const made = await svc.ideasToTemplateGroups({
				pipelineId,
				ideas: hereIdeas,
				config: bulkGenerate,
				onProgress: setHereStatus,
			});
			onBulkGenerateChange(made.config);
			setHereIdeas(made.ideas);
			const n = made.groups.length;
			const storyline = made.ideas.some((i) => i.templateGroupId && i.treatment === "storyline");
			setGraphLabel(
				[
					tc("here.addedGroups", { count: n, ratios: made.ratios.join(", ") }),
					guest ? tc("here.pressGenerateGuest") : tc("here.pressGenerate"),
					storyline ? tc("here.storylineAsSlideshow") : null,
				]
					.filter(Boolean)
					.join(" "),
			);
		} catch (e) {
			setIdeasError(e instanceof Error ? e.message : tc("makeTemplatesFailed"));
		} finally {
			setHereStatus(null);
			setIdeasBusy(false);
		}
	};

	// The Claude artifact's tab-open Auto schedule (services/artifact-auto-schedule.ts)
	// runs Generate Ideas Now and Make videos through this panel, then Generate.
	const autoRunRef = useRef<() => Promise<AutoIdeasOutcome>>(async () => ({ groupIds: [], ideas: 0 }));
	const bulkGenerateRef = useRef(bulkGenerate);
	bulkGenerateRef.current = bulkGenerate;
	const clipStateRef = useRef(state);
	clipStateRef.current = state;
	/** Wait until the saved config holds every group id, then a moment more for Generate to read it. */
	const waitForGroups = async (groupIds: string[]) => {
		const deadline = Date.now() + 5_000;
		while (Date.now() < deadline) {
			const have = new Set((bulkGenerateRef.current.groups ?? []).map((g) => g.id));
			if (groupIds.every((id) => have.has(id))) break;
			await new Promise((r) => setTimeout(r, 50));
		}
		await new Promise((r) => setTimeout(r, 150));
	};
	autoRunRef.current = async () => {
		const videosReady = footageFiles.length > 0 && (clipStateRef.current?.analyzableCount ?? 0) > 0;
		if (documentFiles.length === 0 && !videosReady) return { groupIds: [], ideas: 0, noDocs: true };
		setIdeasBusy(true);
		setIdeasError(undefined);
		setGraphLabel(null);
		try {
			await ensureModelHere();
			const groupIds: string[] = [];
			let ideas = 0;
			if (documentFiles.length > 0) {
				const result = await writeDocIdeasHere();
				if (result.ideas.length > 0) {
					const svc = await import("../services/local-doc-ideas");
					const made = await svc.ideasToTemplateGroups({
						pipelineId,
						ideas: result.all,
						config: bulkGenerateRef.current,
						onProgress: setHereStatus,
					});
					onBulkGenerateChange(made.config);
					setHereIdeas(made.ideas);
					const ids = made.groups.map((g) => g.id);
					await waitForGroups(ids);
					groupIds.push(...ids);
					ideas += result.ideas.length;
				}
			}
			// Transcribed videos: the clip-ideas panel picks moments that have no video yet,
			// and each one it writes becomes a clip group (handleIdeasGenerated).
			const generateClips = ctrl()?.generateAsync;
			if (videosReady && generateClips) {
				const [{ ideaTemplateGroupId, isIdeaTemplateGroupId }, sched] = await Promise.all([
					import("@/lib/bulk-generate/idea-template-groups"),
					import("../services/artifact-auto-schedule"),
				]);
				const fileIds = footageFiles.map((f) => f.fileId);
				const prefixFor = (fileId: string) => ideaTemplateGroupId(fileId, 0, 0).slice(0, -4);
				const before = (bulkGenerateRef.current.groups ?? []).map((g) => g.id);
				const used = sched.clipRangesFromGroupIds(before, fileIds, prefixFor);
				setHereStatus(tc("here.videosLine", { count: footageFiles.length }));
				await generateClips({ avoidRanges: used });
				// The panel hands its ideas up through a state update: give it a moment to land.
				const had = new Set(before);
				const deadline = Date.now() + 3_000;
				let fresh: string[] = [];
				for (;;) {
					fresh = (bulkGenerateRef.current.groups ?? [])
						.map((g) => g.id)
						.filter((id) => !had.has(id) && isIdeaTemplateGroupId(id));
					if (fresh.length > 0 || Date.now() >= deadline) break;
					await new Promise((r) => setTimeout(r, 100));
				}
				await new Promise((r) => setTimeout(r, 300));
				fresh = (bulkGenerateRef.current.groups ?? [])
					.map((g) => g.id)
					.filter((id) => !had.has(id) && isIdeaTemplateGroupId(id));
				// A moment the model picked again, a little shifted, is not new.
				const keep = sched.newClipGroupIds(fresh, used, fileIds, prefixFor);
				// A clip group comes with empty sizes (on an account the server composes them). Here each
				// empty size gets a full-frame video bound to CLIP_SRC, which Generate trims to the moment.
				if (keep.length > 0) {
					const { newLocalTemplateId, writeLocalTemplate } = await import("../services/local-projects");
					const cfg = bulkGenerateRef.current;
					const groups = await Promise.all(
						(cfg.groups ?? []).map(async (g) => {
							if (!keep.includes(g.id)) return g;
							const slots = { ...(g.templatesByRatio ?? {}) };
							for (const [ratio, id] of Object.entries(slots)) {
								if (id?.trim()) continue;
								const tid = newLocalTemplateId();
								await writeLocalTemplate({ id: tid, name: `${g.name} — ${ratio}`, edit: sched.clipWrapEdit(ratio), background: true });
								slots[ratio] = tid;
							}
							return { ...g, templatesByRatio: slots };
						}),
					);
					onBulkGenerateChange({ ...cfg, groups });
					const deadline2 = Date.now() + 5_000;
					while (Date.now() < deadline2) {
						const now = new Map((bulkGenerateRef.current.groups ?? []).map((g) => [g.id, g]));
						if (keep.every((id) => Object.values(now.get(id)?.templatesByRatio ?? {}).some((t) => !!t?.trim()))) break;
						await new Promise((r) => setTimeout(r, 50));
					}
					await new Promise((r) => setTimeout(r, 150));
				}
				groupIds.push(...keep);
				ideas += keep.length;
			}
			// Only groups with a template go to Generate: given none, generate_run renders the selected group.
			const withTemplate = new Set(
				(bulkGenerateRef.current.groups ?? [])
					.filter((g) => Object.values(g.templatesByRatio ?? {}).some((t) => !!t?.trim()))
					.map((g) => g.id),
			);
			return { groupIds: groupIds.filter((id) => withTemplate.has(id)), ideas };
		} catch (err) {
			setIdeasError(err instanceof Error ? err.message : tc("generateFailed"));
			throw err;
		} finally {
			setHereStatus(null);
			setIdeasBusy(false);
		}
	};
	useEffect(() => {
		if (!isClaudeArtifact() || !runsHere) return;
		let off: (() => void) | null = null;
		let cancelled = false;
		void import("../services/artifact-auto-schedule").then((m) => {
			if (!cancelled) off = m.registerAutoIdeasRunner(pipelineId, () => autoRunRef.current());
		});
		return () => {
			cancelled = true;
			off?.();
		};
	}, [runsHere, pipelineId]);

	const copyIdea = async (index: number) => {
		const idea = hereIdeas[index];
		if (!idea) return;
		try {
			await navigator.clipboard.writeText(docIdeaText(idea));
			setCopiedIdea(index);
			window.setTimeout(() => setCopiedIdea((c) => (c === index ? null : c)), 1500);
		} catch {
			/* clipboard blocked: nothing to do */
		}
	};

	const handleGenerateIdeasNow = async () => {
		if (runsHere) {
			await handleGenerateHere();
			return;
		}
		if (!canAnalyze || ideasBusy) return;
		setIdeasBusy(true);
		setIdeasError(undefined);
		try {
			const res = await fetch("/api/pipeline-generate-ideas", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ pipelineId }),
			});
			const body = (await res.json().catch(() => ({}))) as {
				ok?: boolean;
				error?: string;
				groupCount?: number;
				jobIds?: string[];
			};
			if (!res.ok || body.ok === false) {
				setIdeasError(body.error || tc("generateFailedStatus", { status: res.status }));
				return;
			}
			setGraphLabel(
				body.jobIds?.length
					? tc("outlinedWithJobs", {
							groups: body.groupCount ?? 0,
							jobs: body.jobIds.length,
						})
					: tc("outlined", { groups: body.groupCount ?? 0 }),
			);
			const jobIds = body.jobIds ?? [];
			if (jobIds.length === 0) return;
			const deadline = Date.now() + 120_000;
			while (Date.now() < deadline) {
				await new Promise((r) => setTimeout(r, 2500));
				const cfgRes = await fetch("/api/pipeline-configs", {
					credentials: "include",
				});
				if (!cfgRes.ok) break;
				const cfgBody = (await cfgRes.json()) as {
					configs?: Array<{
						id: string;
						generation_settings?: {
							agent?: {
								workGraph?: {
									phase?: string;
									kinds?: string[];
									jobIds?: string[];
								};
							};
						};
					}>;
				};
				const cfg = cfgBody.configs?.find((c) => c.id === pipelineId);
				const graph = cfg?.generation_settings?.agent?.workGraph;
				const labelId = workGraphStatusId(graph);
				if (labelId) setGraphLabel(tc(`workGraph.${labelId}`));
				const live = graph?.jobIds ?? [];
				if (!graph || live.length === 0) break;
			}
		} catch (e) {
			setIdeasError(e instanceof Error ? e.message : tc("generateFailed"));
		} finally {
			setIdeasBusy(false);
		}
	};

	useEffect(() => {
		let cancelled = false;
		void fetch(
			`/api/pipeline-rss-feeds?pipelineId=${encodeURIComponent(pipelineId)}`,
			{ credentials: "include" },
		)
			.then((res) => (res.ok ? res.json() : { feeds: [] }))
			.then((body: { feeds?: unknown[] }) => {
				if (!cancelled) setRssFeedCount((body.feeds ?? []).length);
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [pipelineId]);

	const clipCount = state?.clipCount ?? 0;
	const ctrl = () => controllerRef.current;

	const statusLabel = isReady
		? tc("status.ready")
		: isLoading
			? tc("status.loading")
			: status === "error"
				? tc("status.error")
				: tc("status.notLoaded");
	const statusCls = isReady
		? "text-primary bg-primary/10"
		: isLoading
			? "text-accent-11 bg-accent-9/10"
			: status === "error"
				? "text-red-11 bg-red-9/10"
				: "text-text-muted bg-background-secondary";

	return (
		<div
			data-tour="clip-ideas-generate"
			className="rounded-lg border border-border bg-background-tertiary p-2.5 space-y-2"
		>
			{/* The Claude artifact keeps its own schedule while the tab is open; avatar looks need outside AI. */}
			{isClaudeArtifact() ? (
				<ArtifactAutoSchedule
					pipelineId={pipelineId}
					hasSources={documentFiles.length > 0 || (footageFiles.length > 0 && (state?.analyzableCount ?? 0) > 0)}
				/>
			) : (
				<PipelineAgentSection
					embedded
					agent={agent}
					onChange={onAgentChange}
					avatarIds={avatarIds}
				/>
			)}
			<AgentClipIdeasMix agent={agent} onChange={onAgentChange} />
			<AgentClaimStrength agent={agent} onChange={onAgentChange} />

			<div className="border-t border-border pt-2">
				<ReframeControls
					reframe={reframe}
					onChange={onReframeChange}
					hideTargetRatios
					embedded
					defaultExpanded={false}
				/>
			</div>

			{/* The Claude artifact turns documents into slideshows only, so there is nothing to choose. */}
			{isClaudeArtifact() ? null : (
				<div className="border-t border-border pt-2 space-y-2">
					<AgentDocumentTreatment agent={agent} onChange={onAgentChange} />
				</div>
			)}

			<div className="border-t border-border pt-2 space-y-2">
				<AgentNarrateSlides agent={agent} onChange={onAgentChange} />
				<AgentKaraokeCaptions agent={agent} onChange={onAgentChange} />
			</div>

			<div className="border-t border-border pt-2">
				<ClipLengthControls
					clipLength={clipLength}
					onClipLengthChange={onClipLengthChange}
					embedded
					defaultExpanded={false}
				/>
			</div>

			<div className="border-t border-border pt-2 space-y-2">
				<AgentCallToAction
					agent={agent}
					onChange={onAgentChange}
					plainLabels
				/>
			</div>

			<div className="border-t border-border pt-2">
				<DefaultWrapControls
					config={bulkGenerate}
					onChange={onBulkGenerateChange}
					embedded
					defaultExpanded={false}
				/>
			</div>

			{/* An endpoint is on the internet, which the Claude artifact cannot reach. */}
			{isClaudeArtifact() ? null : (
			<div className="border-t border-border pt-2">
				<ApiExportControls
					value={apiExport ?? emptyApiExport()}
					onChange={onApiExportChange}
					embedded
					defaultExpanded={false}
				/>
			</div>
			)}

			{/* In the Claude artifact Claude writes the ideas: no model to load in the tab, no fleet. */}
			{isClaudeArtifact() ? (
				<p className="border-t border-border pt-2 text-11px text-text-secondary flex items-start gap-1.5">
					<Sparkles size={12} className="text-primary mt-0.5 shrink-0" /> {tc("claudeWritesIdeas")}
				</p>
			) : (
			<div className="border-t border-border pt-2 space-y-2">
				<div className="flex items-center justify-between">
					<span className="text-11px font-medium text-text-secondary flex items-center gap-1.5">
						<Sparkles size={12} className="text-primary" /> {tc("aiModel")}
					</span>
					<span
						className={`text-10px px-1.5 py-0.5 rounded font-medium ${statusCls}`}
					>
						{statusLabel}
					</span>
				</div>

				<BrowserAiModelPicker
					scope="clipping"
					variant="compact"
					tone="editor"
					disabled={isLoading}
					onLoad={() => ctrl()?.loadModel()}
					onChangeModel={() => ctrl()?.unloadModel()}
					progress={isLoading ? (state?.loadProgress ?? null) : null}
					footnote={tc("modelFootnote")}
				/>
			</div>
			)}

			<div className="border-t border-border pt-2 space-y-2">
				{analyzing ? (
					<div className="space-y-1">
						<div className="w-full h-1.5 bg-border rounded-full overflow-hidden">
							<div
								className="h-full bg-primary rounded-full transition-all duration-500"
								style={{
									width: `${
										state && state.analysisProgress.total > 0
											? (
													state.analysisProgress.done /
														state.analysisProgress.total
												) * 100
											: 8
									}%`,
								}}
							/>
						</div>
						<p className="text-9px text-primary text-center">
							{hereStatus ??
								tc("analyzing", {
									done: state?.analysisProgress.done ?? 0,
									total: state?.analysisProgress.total ?? 0,
								})}
						</p>
					</div>
				) : (
					<>
						{!runsHere && previewLines.length > 0 && (
							<p className="text-10px text-text-muted text-center leading-relaxed">
								{previewLines.join(" · ")}
							</p>
						)}
						{runsHere && canRunHere && (
							<p className="text-10px text-text-muted text-center leading-relaxed">
								{[
									documentFiles.length > 0
										? tc("here.documentsLine", {
												count: documentFiles.length,
												max: Math.min(MAX_LOCAL_DOC_IDEAS, Math.max(1, agent.brandIdeasPerRun || 5)),
											})
										: null,
									footageFiles.length > 0
										? tc("here.videosLine", { count: footageFiles.length })
										: null,
								]
									.filter(Boolean)
									.join(" · ")}
							</p>
						)}
						<ClipSteerPicker
							value={agent.steerList}
							onChange={(next) => onAgentChange({ ...agent, steerList: next })}
						/>
						{graphLabel && (
							<p className="text-10px text-primary text-center">
								{graphLabel}
							</p>
						)}
						{ideasError && (
							<p className="text-10px text-red-11 text-center">
								{ideasError}
							</p>
						)}
						{!ideasBusy && state?.notice && (
							<p className="text-10px text-amber-11 text-center">
								{state.notice}
							</p>
						)}
						<button
							type="button"
							disabled={runsHere ? !canRunHere : !canAnalyze}
							onClick={() => void handleGenerateIdeasNow()}
							className={`w-full py-2 rounded-lg text-1 font-semibold transition-colors ${
								(runsHere ? !canRunHere : !canAnalyze)
									? "bg-background-secondary text-text-muted border border-border cursor-not-allowed"
									: "bg-primary text-primary-foreground hover:bg-primary/90"
							}`}
						>
							{clipCount > 0
								? tc("regenerateNow")
								: tc("generateNow")}
						</button>
						{!runsHere ? (
							<RunLater
								className="flex justify-center"
								disabled={!canAnalyze}
								schedule={async (at) => {
									await scheduleToolCallLater(
										"pipeline_plan_from_sources",
										{ pipelineId, applyOnly: true },
										at,
									);
								}}
							/>
						) : null}
						{runsHere && canRunHere && (
							<p className="text-10px text-text-muted text-center leading-relaxed">
								{tc(isClaudeArtifact() ? "here.runsHereArtifact" : "here.runsHereHelp")}
							</p>
						)}
						{runsHere && hereIdeas.length > 0 && (
							<div className="space-y-1.5" data-testid="local-doc-ideas">
								{pendingIdeas > 0 && (
									<button
										type="button"
										onClick={() => void handleMakeVideos()}
										disabled={ideasBusy}
										className="w-full py-1.5 rounded-lg text-11px font-semibold border border-primary/50 text-primary hover:bg-primary/10 disabled:opacity-50"
									>
										{tc("here.makeVideos", { count: pendingIdeas })}
									</button>
								)}
								<div className="flex items-center justify-between">
									<span className="text-10px font-semibold text-text-secondary">
										{tc("here.ideasCount", { count: hereIdeas.length })}
									</span>
									<button
										type="button"
										className="text-10px text-text-muted hover:text-text-secondary"
										onClick={() => {
											setHereIdeas([]);
											setGraphLabel(null);
											void import("../services/local-doc-ideas").then((m) =>
												m.clearLocalDocIdeas(pipelineId),
											);
										}}
									>
										{tc("here.clear")}
									</button>
								</div>
								{hereIdeas.map((idea, i) => (
									<div
										key={`${idea.source}-${i}`}
										className="rounded border border-border bg-background-secondary p-2 space-y-1"
									>
										<div className="flex items-start justify-between gap-2">
											<p className="text-11px font-semibold text-text-primary leading-snug">
												{idea.title}
											</p>
											{idea.templateGroupId && (
												<span className="shrink-0 text-9px px-1 py-0.5 rounded bg-primary/10 text-primary">
													{tc("here.inTemplates")}
												</span>
											)}
											<button
												type="button"
												onClick={() => void copyIdea(i)}
												className="shrink-0 text-10px px-1.5 py-0.5 rounded border border-border text-text-muted hover:text-text-secondary"
											>
												{copiedIdea === i ? tc("here.copied") : tc("here.copy")}
											</button>
										</div>
										<p className="text-10px text-text-secondary leading-relaxed">
											{idea.hook}
										</p>
										{idea.points.length > 0 && (
											<ul className="list-disc pl-4 text-10px text-text-muted leading-relaxed">
												{idea.points.map((pt, j) => (
													<li key={j}>{pt}</li>
												))}
											</ul>
										)}
										{idea.caption && (
											<p className="text-10px italic text-text-muted leading-relaxed">
												{idea.caption}
											</p>
										)}
										<p className="text-9px text-text-muted">
											{[
												idea.from === "outline" ? tc("here.fromTheText") : tc("here.ai"),
												idea.sectionTitle && idea.sectionTitle !== idea.source
													? `${idea.source} › ${idea.sectionTitle}`
													: idea.source,
												idea.durationSec ? `~${idea.durationSec}s` : null,
												idea.treatment === "storyline"
													? tc("here.aiStoryline")
													: idea.treatment
														? tc("here.slideshow")
														: null,
											]
												.filter(Boolean)
												.join(" · ")}
										</p>
									</div>
								))}
							</div>
						)}
						{!runsHere && canAnalyze && (
							<p className="text-10px text-text-muted text-center leading-relaxed">
								{tc("oneOffHelp")}
							</p>
						)}
					</>
				)}
				{!analyzing && runsHere && !canRunHere && (
					<p className="text-10px text-text-muted text-center leading-relaxed">
						{tc("here.selectFirst")}
					</p>
				)}
				{!analyzing && !runsHere && !canAnalyze && (
					<p className="text-10px text-text-muted text-center leading-relaxed">
						{looksOn
							? tc("looksOn")
							: tc("selectSourcesFirst")}
					</p>
				)}

				{looksOn && avatarIds?.[0] ? (
					<button
						type="button"
						onClick={() => setCalendarOpen(true)}
						className="w-full text-11px py-1.5 rounded border border-border"
					>
						{tc("lookCalendar")}
					</button>
				) : null}
				{calendarOpen && avatarIds?.[0] ? (
					<AvatarLookCalendar
						pipelineId={pipelineId}
						avatarId={avatarIds[0]}
						onClose={() => setCalendarOpen(false)}
					/>
				) : null}
				{clipCount > 0 && (
					<div className="flex items-center justify-between pt-1 border-t border-border">
						<span className="text-10px text-text-secondary">
							{tc("ideasReady", { count: clipCount })}
						</span>
						<button
							type="button"
							onClick={onToggleExpanded}
							className="text-10px font-medium text-primary hover:underline flex items-center gap-0.5"
						>
							{expanded ? tc("hideClipIdeas") : tc("viewClipIdeas")}
							<ChevronRight
								size={11}
								className={`transition-transform ${expanded ? "rotate-90" : ""}`}
							/>
						</button>
					</div>
				)}
			</div>
		</div>
	);
};

export default PipelineDetailDrawer;
