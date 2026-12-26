"use client";

import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { RECIPE_FAMILIES, recipeById, STYLE_RECIPES } from "@/lib/ai-director/style-recipes";
import { ChevronDown, ChevronRight, X } from "lucide-react";
import type React from "react";
import { useEffect, useId, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import {
	mergeSlotClaims,
	normalizePipelineAgent,
	postingEnabledFromAfterVideos,
	slotsFarEnough,
} from "@/lib/pipeline/agent/settings";
import type {
	PipelineAgentCtaKind,
	PipelineAgentPublish,
	PipelineAgentSchedule,
	PipelineAgentSettings,
	PipelineAgentSlot,
} from "@/lib/pipeline/agent/types";
import { DEFAULT_IDEAS_PER_RUN } from "@/lib/pipeline/agent/types";
import {
	CLAIM_STRENGTH_LABELS,
	normalizeClaimStrength,
} from "@/lib/pipeline/agent/claim-strength";
import { COMMON_TIMEZONES } from "@/lib/posting/schedule-utils";
import {
	DEFAULT_SUBTITLE_SETTINGS,
	type SubtitleSettings,
} from "@/lib/caption/subtitle-builder";
import { LOCAL_AFFILIATE_LINKS_CHANGED_EVENT } from "@/lib/affiliate-links/local-links";
import {
	accountIdsForSocialCopy,
	accountIdsFromPublishingProfiles,
	type PublishingPostTarget,
} from "@/lib/pipeline/agent/posting-accounts";
import { listLocalAffiliateLinks } from "../services/local-affiliate-links";
import { useUIStore } from "../stores/ui-store";
import { SubtitleControls } from "./SubtitleControls";

/** CTA kinds in menu order; labels under agent.cta.kinds.* ("" is none). */
const CTA_KIND_OPTIONS: Array<"" | PipelineAgentCtaKind> = [
	"",
	"visit_website",
	"comment",
	"like",
	"share",
	"buy",
	"subscribe",
	"join",
	"follow",
	"save",
	"custom",
];

const URL_CTA_KINDS = new Set(["visit_website", "buy", "subscribe", "join"]);

const HOURS = Array.from({ length: 24 }, (_, h) => h);

/** Short day names Sunday..Saturday in the viewer's language (2026-01-04 was a Sunday). */
function dayNames(locale: string): string[] {
	const fmt = new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" });
	return Array.from({ length: 7 }, (_, i) => fmt.format(new Date(Date.UTC(2026, 0, 4 + i))));
}

function formatHour(h: number, locale: string): string {
	return new Date(2000, 0, 1, h).toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
}

function timezoneOptions(
	current: string,
): Array<{ value: string; label: string }> {
	if (COMMON_TIMEZONES.some((tz) => tz.value === current))
		return COMMON_TIMEZONES;
	return [{ value: current, label: current }, ...COMMON_TIMEZONES];
}

/**
 * A switch. Standalone it is its own label (`label` is read out). Given an
 * `id`, it sits inside a row's `<label htmlFor={id}>`, which names it and
 * takes the clicks, so it renders no label of its own (labels cannot nest).
 */
function Toggle({
	checked,
	label,
	onChange,
	id,
}: {
	checked: boolean;
	label: string;
	onChange: (next: boolean) => void;
	id?: string;
}): React.ReactElement {
	const track = (
		<div className="w-7 h-4 bg-border rounded-full peer peer-checked:bg-primary transition-colors after:content-[''] after:absolute after:top-0.5 after:left-0.5 after:bg-white after:rounded-full after:h-3 after:w-3 after:transition-transform peer-checked:after:translate-x-3 after:shadow-sm" />
	);
	if (id) {
		return (
			<span className="relative inline-flex items-center cursor-pointer shrink-0">
				<input
					id={id}
					type="checkbox"
					className="sr-only peer"
					checked={checked}
					onChange={(e) => onChange(e.target.checked)}
				/>
				{track}
			</span>
		);
	}
	return (
		<label className="relative inline-flex items-center cursor-pointer shrink-0">
			<input
				type="checkbox"
				className="sr-only peer"
				checked={checked}
				onChange={(e) => onChange(e.target.checked)}
			/>
			<span className="sr-only">{label}</span>
			{track}
		</label>
	);
}

function AgentScheduleFields({
	schedule,
	slotError,
	onSlots,
	onTimezone,
	onActiveDays,
	plainLabels = false,
}: {
	schedule: PipelineAgentSchedule;
	slotError: string | null;
	onSlots: (next: PipelineAgentSlot[]) => void;
	onTimezone: (timezone: string) => void;
	onActiveDays: (days: number[]) => void;
	/** Sentence-case Generate card labels. Leave off for Publish. */
	plainLabels?: boolean;
}): React.ReactElement {
	const t = useTranslations("pipelinePublish.agent");
	const locale = useLocale();
	const timeSlotsId = useId();
	const activeDaysId = useId();
	const labelClass = plainLabels
		? "text-11px font-medium text-text-secondary mb-1 block"
		: "text-10px font-semibold text-text-secondary uppercase tracking-wider mb-1 block";
	return (
		<>
			<div>
				<span id={timeSlotsId} className={labelClass}>{t("schedule.timeSlots")}</span>
				<div className="space-y-1.5">
					{schedule.slots.map((slot, i) => (
						<div
							key={`${slot.hour}:${slot.claimedAt}`}
							className="flex gap-2 items-center"
						>
							<select
								aria-labelledby={timeSlotsId}
								value={slot.hour}
								onChange={(e) => {
									const hour = Number(e.target.value);
									onSlots(
										schedule.slots.map((s, j) =>
											j === i ? { ...s, hour, minute: 0 } : s,
										),
									);
								}}
								className="flex-1 rounded border border-border bg-background-secondary px-1.5 py-1 text-11px text-text-primary"
							>
								{HOURS.map((h) => (
									<option key={h} value={h}>
										{formatHour(h, locale)}
									</option>
								))}
							</select>
							{schedule.slots.length > 1 && (
								<button
									type="button"
									onClick={() =>
										onSlots(schedule.slots.filter((_, j) => j !== i))
									}
									className="text-red-11 hover:text-red-11 p-1"
									aria-label={t("schedule.removeSlot")}
								>
									<X className="w-3.5 h-3.5" />
								</button>
							)}
						</div>
					))}
					<button
						type="button"
						onClick={() => {
							const used = new Set(schedule.slots.map((s) => s.hour));
							const last = schedule.slots[schedule.slots.length - 1]?.hour ?? 8;
							let hour = (last + 1) % 24;
							for (let n = 0; n < 24 && used.has(hour); n++) {
								hour = (hour + 1) % 24;
							}
							onSlots([
								...schedule.slots,
								{
									hour,
									minute: 0,
									claimedAt: new Date().toISOString(),
								},
							]);
						}}
						className="text-10px text-primary hover:underline"
					>
						{t("schedule.addSlot")}
					</button>
					{slotError && <p className="text-9px text-red-11">{slotError}</p>}
				</div>
			</div>

			<label
				className={`block ${plainLabels ? "text-11px font-medium text-text-secondary" : "text-10px font-semibold text-text-secondary uppercase tracking-wider"}`}
			>
				{t("schedule.timezone")}
				<select
					value={schedule.timezone}
					onChange={(e) => onTimezone(e.target.value)}
					className="mt-1 w-full rounded border border-border bg-background-secondary px-1.5 py-1 text-11px font-normal text-text-primary"
				>
					{timezoneOptions(schedule.timezone).map((tz) => (
						<option key={tz.value} value={tz.value}>
							{tz.label}
						</option>
					))}
				</select>
			</label>

			<div>
				<span id={activeDaysId} className={labelClass}>{t("schedule.activeDays")}</span>
				<div role="group" aria-labelledby={activeDaysId} className="flex gap-1 flex-wrap">
					{dayNames(locale).map((name, i) => {
						const on = schedule.activeDays.includes(i);
						return (
							<button
								key={name}
								type="button"
								onClick={() => {
									const next = on
										? schedule.activeDays.filter((d) => d !== i)
										: [...schedule.activeDays, i].sort((a, b) => a - b);
									onActiveDays(next.length ? next : [i]);
								}}
								className={`px-1.5 py-0.5 text-9px font-medium rounded border ${
									on
										? "border-primary bg-primary/15 text-text-primary"
										: "border-border text-text-muted"
								}`}
							>
								{name}
							</button>
						);
					})}
				</div>
			</div>
		</>
	);
}

function applySlots(
	prev: PipelineAgentSlot[],
	next: PipelineAgentSlot[],
	setError: (msg: string | null) => void,
	tooCloseMessage: string,
): PipelineAgentSlot[] | null {
	if (!slotsFarEnough(next)) {
		setError(tooCloseMessage);
		return null;
	}
	setError(null);
	return mergeSlotClaims(
		prev,
		next.map((s) => ({ hour: s.hour, minute: s.minute })),
	);
}

function patchAgent(
	agent: PipelineAgentSettings,
	onChange: (next: PipelineAgentSettings) => void,
	partial: Record<string, unknown>,
): void {
	onChange(normalizePipelineAgent({ ...agent, ...partial }));
}

export function AgentDocumentTreatment({
	agent,
	onChange,
	defaultExpanded = false,
}: {
	agent: PipelineAgentSettings;
	onChange: (next: PipelineAgentSettings) => void;
	defaultExpanded?: boolean;
}): React.ReactElement {
	const t = useTranslations("pipelinePublish.agent");
	const [expanded, setExpanded] = useState(defaultExpanded);
	const treatment =
		agent.documentTreatment === "storyline" ? "storyline" : "slideshow";
	return (
		<div className="space-y-2">
			<button
				type="button"
				onClick={() => setExpanded(!expanded)}
				className="w-full text-11px font-medium text-text-primary flex items-center gap-1 hover:text-primary transition-colors"
			>
				{t("documents.title")}
				<span className="ml-auto text-10px text-text-muted font-normal">
					{treatment === "storyline" ? t("documents.storyline") : t("documents.slideshow")}
				</span>
				<ChevronDown
					size={12}
					className={`transition-transform ${expanded ? "rotate-180" : ""}`}
				/>
			</button>
			{expanded && (
				<div className="space-y-1.5">
					<select
						value={treatment}
						onChange={(e) =>
							patchAgent(agent, onChange, { documentTreatment: e.target.value })
						}
						className="w-full rounded border border-border bg-background-secondary px-1.5 py-1 text-11px text-text-primary"
					>
						<option value="slideshow">{t("documents.slideshow")}</option>
						<option value="storyline">{t("documents.storyline")}</option>
					</select>
					<p className="text-9px text-text-muted leading-relaxed">
						{t("documents.help")}
					</p>
				</div>
			)}
		</div>
	);
}

export function AgentClipIdeasMix({
	agent,
	onChange,
}: {
	agent: PipelineAgentSettings;
	onChange: (next: PipelineAgentSettings) => void;
}): React.ReactElement {
	const t = useTranslations("pipelinePublish.agent");
	const ideasPerRun = agent.brandIdeasPerRun > 0 ? agent.brandIdeasPerRun : DEFAULT_IDEAS_PER_RUN;
	return (
		<div className="space-y-2">
			<label className="flex items-center justify-between gap-2">
				<span className="text-11px font-medium text-text-secondary">
					{t("mix.ideasPerRun")}
				</span>
				<input
					type="number"
					min={0}
					max={20}
					value={ideasPerRun}
					onChange={(e) => {
						const n = Number.parseInt(e.target.value, 10);
						if (!Number.isFinite(n)) return;
						patchAgent(agent, onChange, { brandIdeasPerRun: n, ideasPerRun: n });
					}}
					className="w-16 rounded border border-border bg-background-secondary px-1.5 py-1 text-11px text-text-primary text-right tabular-nums"
				/>
			</label>
			<p className="text-10px text-text-muted leading-relaxed">
				{t(isClaudeArtifact() ? "mix.helpArtifact" : "mix.helpBrand")}
			</p>
			{/* Generated photos need outside AI, which the Claude artifact cannot reach. */}
			{isClaudeArtifact() ? null : <AgentPhotoTimeOfDay agent={agent} onChange={onChange} />}
		</div>
	);
}

/** Parts of the day; labels under agent.photoTime.options.*. */
const PHOTO_TIME_OPTIONS = [
	["sunrise"],
	["morning"],
	["midday"],
	["afternoon"],
	["evening"],
	["sunset"],
	["night"],
] as const;

function AgentPhotoTimeOfDay({
	agent,
	onChange,
}: {
	agent: PipelineAgentSettings;
	onChange: (next: PipelineAgentSettings) => void;
}): React.ReactElement {
	const t = useTranslations("pipelinePublish.agent");
	const light = agent.photoTimeOfDay ?? {
		enabled: false,
		source: "generated" as const,
		value: "morning" as const,
	};
	const patch = (partial: Partial<typeof light>) => {
		patchAgent(agent, onChange, { photoTimeOfDay: { ...light, ...partial } });
	};
	return (
		<div className="space-y-1.5 border-t border-border pt-2">
			<label className="flex items-center gap-2 text-11px text-text-secondary">
				<input
					type="checkbox"
					checked={light.enabled}
					onChange={(e) => patch({ enabled: e.target.checked })}
				/>
				{t("photoTime.title")}
			</label>
			{light.enabled ? (
				<>
					<label className="block text-11px text-text-secondary">
						{t("photoTime.light")}
						<select
							value={light.source}
							onChange={(e) =>
								patch({
									source: e.target.value === "set" ? "set" : "generated",
								})
							}
							className="mt-1 w-full text-1 px-2 py-1 rounded border border-border bg-background-secondary"
						>
							<option value="generated">{t("photoTime.whenGenerated")}</option>
							<option value="set">{t("photoTime.setTime")}</option>
						</select>
					</label>
					{light.source === "set" ? (
						<label className="block text-11px text-text-secondary">
							{t("photoTime.partOfDay")}
							<select
								value={light.value}
								onChange={(e) => {
									const value = PHOTO_TIME_OPTIONS.find(
										([id]) => id === e.target.value,
									)?.[0];
									if (value) patch({ value });
								}}
								className="mt-1 w-full text-1 px-2 py-1 rounded border border-border bg-background-secondary"
							>
								{PHOTO_TIME_OPTIONS.map(([id]) => (
									<option key={id} value={id}>
										{t(`photoTime.options.${id}`)}
									</option>
								))}
							</select>
						</label>
					) : null}
					<p className="text-9px text-text-muted leading-relaxed">
						{light.source === "set"
							? t("photoTime.helpSet")
							: t("photoTime.helpGenerated")}
					</p>
				</>
			) : null}
		</div>
	);
}

/**
 * Claim strength 1–5 (lib/pipeline/agent/claim-strength.ts): how strongly
 * clip titles, hooks and social copy put things. 3 is the standard prompt.
 */
export function AgentClaimStrength({
	agent,
	onChange,
}: {
	agent: PipelineAgentSettings;
	onChange: (next: PipelineAgentSettings) => void;
}): React.ReactElement {
	const t = useTranslations("pipelinePublish.agent");
	const level = normalizeClaimStrength(agent.claimStrength);
	return (
		<div className="space-y-1">
			<label className="flex items-center justify-between gap-2">
				<span className="text-11px font-medium text-text-primary">
					{t("claim.title")}
				</span>
				<select
					value={level}
					onChange={(e) =>
						patchAgent(agent, onChange, {
							claimStrength: normalizeClaimStrength(e.target.value),
						})
					}
					className="rounded border border-border bg-background-secondary px-1.5 py-1 text-11px text-text-primary"
				>
					{([1, 2, 3, 4, 5] as const).map((n) => (
						<option key={n} value={n}>
							{n} · {t.has(`claim.levels.${n}`) ? t(`claim.levels.${n}` as never) : CLAIM_STRENGTH_LABELS[n]}
						</option>
					))}
				</select>
			</label>
			<p className="text-9px text-text-muted leading-relaxed">
				{t("claim.help")}
			</p>
		</div>
	);
}

/** Which video style the Director uses on this pipeline. */
export function AgentVideoStyle({
	agent,
	onChange,
}: {
	agent: PipelineAgentSettings;
	onChange: (next: PipelineAgentSettings) => void;
}): React.ReactElement {
	const t = useTranslations("pipelinePublish.agent");
	const saved = agent.savedStyles ?? [];
	const current = agent.style && agent.style !== "auto" ? agent.style : "";
	const chosen = recipeById(current, saved);
	return (
		<div className="space-y-1">
			<label className="flex items-center justify-between gap-2">
				<span className="text-11px font-medium text-text-primary">{t("style.title")}</span>
				<select
					value={chosen ? chosen.id : ""}
					onChange={(e) => patchAgent(agent, onChange, { style: e.target.value })}
					className="max-w-[60%] rounded border border-border bg-background-secondary px-1.5 py-1 text-11px text-text-primary"
				>
					<option value="">{t("style.directorChooses")}</option>
					{saved.length > 0 && (
						<optgroup label={t("style.saved")}>
							{saved.map((r) => (
								<option key={r.id} value={r.id}>
									{r.name}
								</option>
							))}
						</optgroup>
					)}
					{RECIPE_FAMILIES.map((family) => (
						<optgroup key={family} label={t(`style.families.${family}`)}>
							{STYLE_RECIPES.filter((r) => r.family === family).map((r) => (
								<option key={r.id} value={r.id}>
									{r.name}
								</option>
							))}
						</optgroup>
					))}
				</select>
			</label>
			<p className="text-9px text-text-muted leading-relaxed">
				{chosen
					? t("style.chosenSummary", {
							summary: chosen.summary,
							slots: chosen.slots.map((s) => s.role).join(", "),
						})
					: t("style.help")}
			</p>
			{chosen?.invented && saved.some((r) => r.id === chosen.id) && (
				<button
					type="button"
					onClick={() =>
						patchAgent(agent, onChange, {
							savedStyles: saved.filter((r) => r.id !== chosen.id),
							style: "auto",
						})
					}
					className="text-10px text-text-muted underline hover:text-text-primary"
				>
					{t("style.remove", { name: chosen.name })}
				</button>
			)}
		</div>
	);
}


export function AgentJoinedClipIdeas({
	agent,
	onChange,
}: {
	agent: PipelineAgentSettings;
	onChange: (next: PipelineAgentSettings) => void;
}): React.ReactElement {
	const t = useTranslations("pipelinePublish.agent");
	const joinedId = useId();
	const cardsId = useId();
	return (
		<div className="space-y-1">
			<label htmlFor={joinedId} className="flex items-center justify-between gap-2">
				<span className="text-11px text-text-secondary">{t("joined.title")}</span>
				<Toggle
					id={joinedId}
					checked={agent.joinedClipIdeas === true}
					label={t("joined.title")}
					onChange={(joinedClipIdeas) =>
						patchAgent(agent, onChange, { joinedClipIdeas })
					}
				/>
			</label>
			<p className="text-10px text-text-muted">
				{t("joined.help")}
			</p>
			<label htmlFor={cardsId} className="flex items-center justify-between gap-2 pt-1">
				<span className="text-11px text-text-secondary">{t("cards.title")}</span>
				<Toggle
					id={cardsId}
					checked={agent.cardIdeas === true}
					label={t("cards.title")}
					onChange={(cardIdeas) => patchAgent(agent, onChange, { cardIdeas })}
				/>
			</label>
			<p className="text-10px text-text-muted">
				{t("cards.help")}
			</p>
		</div>
	);
}

export function AgentNarrateSlides({
	agent,
	onChange,
}: {
	agent: PipelineAgentSettings;
	onChange: (next: PipelineAgentSettings) => void;
}): React.ReactElement {
	const t = useTranslations("pipelinePublish.agent");
	const narrateId = useId();
	return (
		<label htmlFor={narrateId} className="flex items-center justify-between gap-2">
			<span className="text-11px text-text-secondary">{t("narrateSlides")}</span>
			<Toggle
				id={narrateId}
				checked={agent.narrateSlides === true}
				label={t("narrateSlides")}
				onChange={(narrateSlides) =>
					patchAgent(agent, onChange, { narrateSlides })
				}
			/>
		</label>
	);
}

export function AgentKaraokeCaptions({
	agent,
	onChange,
}: {
	agent: PipelineAgentSettings;
	onChange: (next: PipelineAgentSettings) => void;
}): React.ReactElement {
	const t = useTranslations("pipelinePublish.agent");
	const karaokeId = useId();
	const karaoke: SubtitleSettings = {
		...DEFAULT_SUBTITLE_SETTINGS,
		...agent.karaoke,
		enabled: agent.karaokeCaptions === true,
	};
	const patchKaraoke = (patch: Partial<SubtitleSettings>) => {
		const next = { ...karaoke, ...patch };
		patchAgent(agent, onChange, {
			karaokeCaptions: next.enabled,
			karaoke: next,
		});
	};
	return (
		<div className="space-y-2">
			<label htmlFor={karaokeId} className="flex items-center justify-between gap-2">
				<span className="text-11px text-text-secondary">
					{t("karaoke.title")}
				</span>
				<Toggle
					id={karaokeId}
					checked={karaoke.enabled}
					label={t("karaoke.title")}
					onChange={(enabled) => patchKaraoke({ enabled })}
				/>
			</label>
			<p className="text-10px text-text-muted leading-relaxed">
				{t("karaoke.help")}
			</p>
			{karaoke.enabled ? (
				<div className="rounded border border-border bg-background-secondary/60 p-2">
					<SubtitleControls settings={karaoke} onPatch={patchKaraoke} />
				</div>
			) : null}
		</div>
	);
}

type AffiliateChoiceLabels = { affiliateLink: string; landingPage: (n: number) => string; signup: string };

const ENGLISH_AFFILIATE_LABELS: AffiliateChoiceLabels = {
	affiliateLink: "Affiliate link",
	landingPage: (n) => `Landing page ${n}`,
	signup: "Affiliate sign-up link",
};

function affiliateChoices(
	link: {
		url: string;
		signup_url?: string | null;
		pages?: Array<{ id: string; label: string; url: string }>;
	},
	labels: AffiliateChoiceLabels = ENGLISH_AFFILIATE_LABELS,
): Array<{ id: string; label: string; url: string }> {
	const pages =
		link.pages && link.pages.length > 0
			? link.pages
			: [{ id: "primary", label: labels.affiliateLink, url: link.url }];
	const choices = pages.map((page, index) => ({
		id: page.id || (index === 0 ? "primary" : page.url),
		label:
			page.label ||
			(index === 0 ? labels.affiliateLink : labels.landingPage(index + 1)),
		url: page.url,
	}));
	if (link.signup_url) {
		choices.push({
			id: "signup",
			label: labels.signup,
			url: link.signup_url,
		});
	}
	return choices;
}

function firstAffiliateChoice(link: {
	url: string;
	signup_url?: string | null;
	pages?: Array<{ id: string; label: string; url: string }>;
}): { id: string; label: string; url: string } | undefined {
	const choices = affiliateChoices(link);
	if (choices.length < 2)
		return {
			id: choices[0]?.id ?? "primary",
			label: "Affiliate link",
			url: link.url,
		};
	return choices.find((choice) => choice.id !== "signup") ?? choices[0];
}

export function AgentCallToAction({
	agent,
	onChange,
	plainLabels = false,
}: {
	agent: PipelineAgentSettings;
	onChange: (next: PipelineAgentSettings) => void;
	plainLabels?: boolean;
}): React.ReactElement {
	const t = useTranslations("pipelinePublish.agent");
	const affiliateLabels: AffiliateChoiceLabels = {
		affiliateLink: t("cta.affiliateLink"),
		landingPage: (n) => t("cta.landingPage", { n }),
		signup: t("cta.affiliateSignup"),
	};
	const [ctaOpen, setCtaOpen] = useState(!!agent.cta?.kind);
	const [shortLinks, setShortLinks] = useState<
		Array<{ id: string; publicUrl: string; hostname: string; slug: string }>
	>([]);
	const [affiliateLinks, setAffiliateLinks] = useState<
		Array<{
			id: string;
			name: string;
			url: string;
			signup_url?: string | null;
			pages?: Array<{ id: string; label: string; url: string }>;
		}>
	>([]);
	const guest = useUIStore((s) => s.sessionMode === "guest");
	useEffect(() => {
		let cancelled = false;
		if (guest) {
			// A guest's affiliate links are kept in this browser (Monetization →
			// Affiliate); short links need an account, so nothing is fetched.
			setShortLinks([]);
			const readLocal = () => {
				void listLocalAffiliateLinks().then((rows) => {
					if (!cancelled) setAffiliateLinks(rows);
				});
			};
			readLocal();
			window.addEventListener(LOCAL_AFFILIATE_LINKS_CHANGED_EVENT, readLocal);
			return () => {
				cancelled = true;
				window.removeEventListener(LOCAL_AFFILIATE_LINKS_CHANGED_EVENT, readLocal);
			};
		}
		void fetch("/api/fredirect/links", { credentials: "include" })
			.then((res) => res.json())
			.then(
				(json: {
					links?: Array<{
						id: string;
						publicUrl: string;
						hostname: string;
						slug: string;
					}>;
				}) => {
					if (!cancelled) setShortLinks(json.links ?? []);
				},
			)
			.catch(() => {
				if (!cancelled) setShortLinks([]);
			});
		if (guest) {
			setAffiliateLinks([]);
			return () => {
				cancelled = true;
			};
		}
		void fetch("/api/affiliate-links", { credentials: "include" })
			.then((res) => res.json())
			.then((json: { links?: typeof affiliateLinks }) => {
				if (!cancelled) setAffiliateLinks(json.links ?? []);
			})
			.catch(() => {
				if (!cancelled) setAffiliateLinks([]);
			});
		return () => {
			cancelled = true;
		};
	}, [guest]);
	return (
		<>
			<button
				type="button"
				onClick={() => setCtaOpen((v) => !v)}
				className={
					plainLabels
						? "flex items-center gap-1 text-11px font-medium text-text-secondary"
						: "flex items-center gap-1 text-10px font-semibold uppercase tracking-wider text-text-secondary"
				}
			>
				<ChevronRight
					size={12}
					className={`transition-transform ${ctaOpen ? "rotate-90" : ""}`}
				/>
				{t("cta.title")}
			</button>
			{ctaOpen && (
				<div className="space-y-1.5 rounded border border-border bg-background-secondary/60 p-2">
					<select
						value={agent.cta?.kind ?? ""}
						onChange={(e) =>
							patchAgent(agent, onChange, {
								cta: {
									...agent.cta,
									kind: (e.target.value || undefined) as
										| PipelineAgentCtaKind
										| undefined,
								},
							})
						}
						className="w-full rounded border border-border bg-background-secondary px-1.5 py-1 text-11px text-text-primary"
					>
						{CTA_KIND_OPTIONS.map((kind) => (
							<option key={kind || "none"} value={kind}>
								{t(`cta.kinds.${kind || "none"}`)}
							</option>
						))}
					</select>
					{agent.cta?.kind && URL_CTA_KINDS.has(agent.cta.kind) && (
						<>
							{shortLinks.length > 0 ? (
								<select
									value={agent.cta.shortLinkId ?? ""}
									onChange={(e) => {
										const id = e.target.value;
										const link = shortLinks.find((item) => item.id === id);
										patchAgent(agent, onChange, {
											cta: {
												...agent.cta,
												shortLinkId: id || undefined,
												affiliateLinkId: undefined,
												affiliateTargetId: undefined,
												url: link?.publicUrl ?? agent.cta?.url,
											},
										});
									}}
									className="w-full rounded border border-border bg-background-secondary px-1.5 py-1 text-11px text-text-primary"
								>
									<option value="">{t("cta.shortLink")}</option>
									{shortLinks.map((link) => (
										<option key={link.id} value={link.id}>
											{link.publicUrl.replace(/^https:\/\//, "")}
										</option>
									))}
								</select>
							) : null}
							{affiliateLinks.length > 0 ? (
								<select
									value={agent.cta.affiliateLinkId ?? ""}
									onChange={(e) => {
										const id = e.target.value;
										const link = affiliateLinks.find((item) => item.id === id);
										const choice = link
											? firstAffiliateChoice(link)
											: undefined;
										patchAgent(agent, onChange, {
											cta: {
												...agent.cta,
												shortLinkId: undefined,
												affiliateLinkId: id || undefined,
												affiliateTargetId: choice?.id,
												url: choice?.url ?? (link ? link.url : agent.cta?.url),
											},
										});
									}}
									className="w-full rounded border border-border bg-background-secondary px-1.5 py-1 text-11px text-text-primary"
								>
									<option value="">{t("cta.customUrl")}</option>
									{affiliateLinks.map((link) => (
										<option key={link.id} value={link.id}>
											{link.name}
										</option>
									))}
								</select>
							) : null}
							{(() => {
								const link = affiliateLinks.find(
									(item) => item.id === agent.cta?.affiliateLinkId,
								);
								const choices = link ? affiliateChoices(link, affiliateLabels) : [];
								if (!link || choices.length < 2) return null;
								return (
									<select
										value={
											choices.some(
												(item) => item.id === agent.cta?.affiliateTargetId,
											)
												? agent.cta?.affiliateTargetId
												: choices[0]?.id || ""
										}
										onChange={(e) => {
											const choice = choices.find(
												(item) => item.id === e.target.value,
											);
											patchAgent(agent, onChange, {
												cta: {
													...agent.cta,
													shortLinkId: undefined,
													affiliateTargetId: choice?.id,
													url: choice?.url ?? agent.cta?.url,
												},
											});
										}}
										className="w-full rounded border border-border bg-background-secondary px-1.5 py-1 text-11px text-text-primary"
									>
										{choices.map((choice) => (
											<option key={choice.id} value={choice.id}>
												{choice.label}
											</option>
										))}
									</select>
								);
							})()}
							<input
								type="url"
								placeholder={t("cta.urlPlaceholder")}
								value={agent.cta.url ?? ""}
								onChange={(e) =>
									patchAgent(agent, onChange, {
										cta: {
											...agent.cta,
											url: e.target.value,
											shortLinkId: undefined,
											affiliateLinkId: undefined,
											affiliateTargetId: undefined,
										},
									})
								}
								className="w-full rounded border border-border bg-background-secondary px-1.5 py-1 text-11px text-text-primary"
							/>
						</>
					)}
					{agent.cta?.kind === "comment" && (
						<input
							type="text"
							placeholder={t("cta.commentWordPlaceholder")}
							value={agent.cta.commentWord ?? ""}
							onChange={(e) =>
								patchAgent(agent, onChange, {
									cta: { ...agent.cta, commentWord: e.target.value },
								})
							}
							className="w-full rounded border border-border bg-background-secondary px-1.5 py-1 text-11px text-text-primary"
						/>
					)}
					{agent.cta?.kind && (
						<input
							type="text"
							placeholder={t("cta.messagePlaceholder")}
							value={agent.cta.message ?? ""}
							onChange={(e) =>
								patchAgent(agent, onChange, {
									cta: { ...agent.cta, message: e.target.value },
								})
							}
							className="w-full rounded border border-border bg-background-secondary px-1.5 py-1 text-11px text-text-primary"
						/>
					)}
				</div>
			)}
		</>
	);
}

function AgentAvatarLooks({
	agent,
	onChange,
}: {
	agent: PipelineAgentSettings;
	onChange: (next: PipelineAgentSettings) => void;
}): React.ReactElement {
	const t = useTranslations("pipelinePublish.agent");
	const [expanded, setExpanded] = useState(false);
	const looks = agent.avatarLooks ?? {
		enabled: false,
		imagesPerRun: 0,
		videosPerRun: 0,
		videoMode: "i2v" as const,
		talkingPoints: "",
		varyClothes: false,
	};
	const patchLooks = (partial: Partial<typeof looks>) => {
		onChange(
			normalizePipelineAgent({
				...agent,
				avatarLooks: { ...looks, ...partial },
			}),
		);
	};
	return (
		<div className="space-y-2">
			<button
				type="button"
				onClick={() => setExpanded(!expanded)}
				className="w-full text-11px font-medium text-text-primary flex items-center gap-1 hover:text-primary transition-colors"
			>
				{t("looks.title")}
				<span className="ml-auto text-10px text-text-muted font-normal">
					{looks.enabled ? t("on") : t("off")}
				</span>
				<ChevronDown
					size={12}
					className={`transition-transform ${expanded ? "rotate-180" : ""}`}
				/>
			</button>
			{expanded && (
				<div className="space-y-1.5">
					<label className="flex items-center gap-2 text-11px text-text-secondary">
						<input
							type="checkbox"
							checked={looks.enabled}
							onChange={(e) => patchLooks({ enabled: e.target.checked })}
						/>
						{t("looks.daily")}
					</label>
					{looks.enabled ? (
						<>
							<label className="block text-11px text-text-secondary">
								{t("looks.imagesPerRun")}
								<input
									type="number"
									min={0}
									max={10}
									value={looks.imagesPerRun}
									onChange={(e) =>
										patchLooks({ imagesPerRun: Number(e.target.value) })
									}
									className="mt-1 w-full text-1 px-2 py-1 rounded border border-border bg-background-secondary"
								/>
							</label>
							<label className="block text-11px text-text-secondary">
								{t("looks.videosPerRun")}
								<input
									type="number"
									min={0}
									max={10}
									value={looks.videosPerRun}
									onChange={(e) =>
										patchLooks({ videosPerRun: Number(e.target.value) })
									}
									className="mt-1 w-full text-1 px-2 py-1 rounded border border-border bg-background-secondary"
								/>
							</label>
							<label className="flex items-center gap-2 text-11px text-text-secondary">
								<input
									type="checkbox"
									checked={looks.varyClothes === true}
									onChange={(e) =>
										patchLooks({ varyClothes: e.target.checked })
									}
								/>
								{t("looks.varyClothes")}
							</label>
							<p className="text-9px text-text-muted leading-relaxed">
								{t("looks.varyClothesHelp")}
							</p>
							<label className="block text-11px text-text-secondary">
								{t("looks.motion")}
								<select
									value={looks.videoMode}
									onChange={(e) =>
										patchLooks({
											videoMode:
												e.target.value === "talking" ? "talking" : "i2v",
										})
									}
									className="mt-1 w-full text-1 px-2 py-1 rounded border border-border bg-background-secondary"
								>
									<option value="i2v">{t("looks.imageToVideo")}</option>
									<option value="talking">{t("looks.lipSync")}</option>
								</select>
							</label>
							<label className="block text-11px text-text-secondary">
								{t("looks.talkingPoints")}
								<textarea
									value={looks.talkingPoints}
									onChange={(e) =>
										patchLooks({ talkingPoints: e.target.value })
									}
									rows={2}
									placeholder={t("looks.talkingPointsPlaceholder")}
									className="mt-1 w-full text-1 px-2 py-1 rounded border border-border bg-background-secondary"
								/>
							</label>
							<p className="text-9px text-text-muted leading-relaxed">
								{t("looks.help")}
							</p>
						</>
					) : null}
				</div>
			)}
		</div>
	);
}

/** Says a schedule was paused (from the bottom bar's Upcoming) and offers to resume it. */
function PausedNote({ text, resume, onResume }: { text: string; resume: string; onResume: () => void }) {
	return (
		<div
			data-paused-note
			className="flex items-center justify-between gap-2 rounded border border-border bg-background-secondary px-2 py-1.5"
		>
			<p className="text-10px text-text-secondary leading-relaxed">{text}</p>
			<button
				type="button"
				onClick={onResume}
				className="shrink-0 text-10px font-semibold px-2 py-1 rounded-md border border-border hover:bg-background"
			>
				{resume}
			</button>
		</div>
	);
}

/**
 * The Claude artifact's Auto generation: no server wakes it, so it runs on a
 * clock this tab keeps (services/artifact-auto-schedule.ts), every few hours
 * while the tab is open. Documents become slideshow videos in Publish.
 */
export function ArtifactAutoSchedule({
	pipelineId,
	hasSources,
}: {
	pipelineId: string;
	hasSources: boolean;
}): React.ReactElement {
	const t = useTranslations("pipelinePublish.agent.tabAuto");
	const tAgent = useTranslations("pipelinePublish.agent");
	const locale = useLocale();
	const everyId = useId();
	type Mod = typeof import("../services/artifact-auto-schedule");
	const [mod, setMod] = useState<Mod | null>(null);
	const [, bump] = useState(0);
	useEffect(() => {
		let off: (() => void) | null = null;
		let cancelled = false;
		void import("../services/artifact-auto-schedule").then((m) => {
			if (cancelled) return;
			setMod(m);
			off = m.subscribeAutoSchedule(() => bump((n) => n + 1));
		});
		// The "next run" time moves on with the clock.
		const timer = window.setInterval(() => bump((n) => n + 1), 30_000);
		return () => {
			cancelled = true;
			off?.();
			window.clearInterval(timer);
		};
	}, []);
	const schedule = mod?.loadAutoSchedule(pipelineId) ?? { enabled: false, everyHours: 6 };
	const runningHere = mod?.autoRunningPipeline() === pipelineId;
	const next = mod?.nextAutoRunAt(schedule) ?? null;
	const timeOf = (ms: number) =>
		new Date(ms).toLocaleString(locale, { weekday: "short", hour: "numeric", minute: "2-digit" });
	const resultText = (r: NonNullable<typeof schedule.lastResult>): string => {
		switch (r.kind) {
			case "videos":
				return t("result.videos", { ideas: r.ideas, videos: r.videos });
			case "noIdeas":
				return t("result.noIdeas");
			case "noDocs":
				return t("result.noDocs");
			default:
				return t("result.failed", { error: r.error });
		}
	};
	return (
		<div data-tour="auto-generation" className="space-y-2">
			<div className="flex items-center justify-between gap-2">
				<span className="text-11px font-medium text-text-secondary">{t("title")}</span>
				<Toggle
					checked={schedule.enabled}
					label={schedule.enabled ? tAgent("on") : tAgent("off")}
					onChange={(enabled) => mod?.saveAutoSchedule(pipelineId, { enabled })}
				/>
			</div>
			<p className="text-10px text-text-muted leading-relaxed">{t("help")}</p>
			{schedule.enabled ? (
				<>
					<label htmlFor={everyId} className="flex items-center justify-between gap-2">
						<span className="text-11px font-medium text-text-primary">{t("every")}</span>
						<select
							id={everyId}
							value={schedule.everyHours}
							onChange={(e) => mod?.saveAutoSchedule(pipelineId, { everyHours: Number(e.target.value) })}
							className="rounded border border-border bg-background-secondary px-1.5 py-1 text-11px text-text-primary"
						>
							{(mod?.AUTO_EVERY_HOURS ?? [1, 2, 3, 6, 12, 24]).map((h) => (
								<option key={h} value={h}>
									{t("hours", { count: h })}
								</option>
							))}
						</select>
					</label>
					{!hasSources ? (
						<p className="text-10px text-accent-11 leading-relaxed">{t("needsDocs")}</p>
					) : null}
					<p className="text-10px text-text-muted leading-relaxed" aria-live="polite">
						{runningHere
							? t("running")
							: next !== null
								? t("next", { time: timeOf(Math.max(next, Date.now())) })
								: null}
					</p>
					{schedule.lastResult && schedule.lastRunAt ? (
						<p className="text-10px text-text-muted leading-relaxed">
							{t("last", { time: timeOf(schedule.lastRunAt), result: resultText(schedule.lastResult) })}
						</p>
					) : null}
				</>
			) : null}
		</div>
	);
}

export function PipelineAgentSection({
	agent,
	onChange,
	embedded = false,
	showCraft,
	avatarIds,
}: {
	agent: PipelineAgentSettings;
	onChange: (next: PipelineAgentSettings) => void;
	/** Skip the outer card when nested inside another Generate settings card. */
	embedded?: boolean;
	/** Keep Narrate / CTA here. The Generate card places them lower. */
	showCraft?: boolean;
	avatarIds?: string[];
}): React.ReactElement {
	const t = useTranslations("pipelinePublish.agent");
	const [slotError, setSlotError] = useState<string | null>(null);
	const craftHere = showCraft ?? !embedded;
	const fieldLabel = embedded
		? "text-11px font-medium text-text-secondary"
		: "text-10px font-semibold text-text-secondary uppercase tracking-wider";
	const helpClass = embedded
		? "text-10px text-text-muted leading-relaxed"
		: "text-9px text-text-muted leading-relaxed";
	const showLead = agent.posting.publish !== "review";

	const patch = (partial: Record<string, unknown>) => {
		onChange(normalizePipelineAgent({ ...agent, ...partial }));
	};

	const setSlots = (next: PipelineAgentSlot[]) => {
		const merged = applySlots(agent.slots, next, setSlotError, t("schedule.tooClose"));
		if (merged) patch({ slots: merged });
	};

	return (
		<div
			className={
				embedded
					? "space-y-2"
					: "rounded-lg border border-border bg-background-tertiary p-2.5 space-y-2"
			}
		>
			<div data-tour="auto-generation" className="flex items-center justify-between gap-2">
				<span className={fieldLabel}>{t("autoGeneration.title")}</span>
				<Toggle
					checked={agent.enabled}
					label={agent.enabled ? t("on") : t("off")}
					onChange={(enabled) =>
						patch({
							enabled,
							slots:
								enabled && agent.slots.length === 0
									? mergeSlotClaims(agent.slots, ["09:00"])
									: agent.slots,
						})
					}
				/>
			</div>
			<p className={helpClass}>{t("autoGeneration.help")}</p>
			{agent.pausedWakes?.generate ? (
				<PausedNote
					text={t("paused.generate")}
					resume={t("paused.resume")}
					onResume={() => patch({ pausedWakes: { ...agent.pausedWakes, generate: false } })}
				/>
			) : null}
			<AgentScheduleFields
				schedule={agent}
				slotError={slotError}
				onSlots={setSlots}
				onTimezone={(timezone) => patch({ timezone })}
				onActiveDays={(activeDays) => patch({ activeDays })}
				plainLabels={embedded}
			/>

			{(avatarIds?.length ?? 0) > 0 ? (
				<AgentAvatarLooks agent={agent} onChange={onChange} />
			) : null}

			{craftHere && (
				<>
					<AgentDocumentTreatment agent={agent} onChange={onChange} />
					<AgentNarrateSlides agent={agent} onChange={onChange} />
					<AgentKaraokeCaptions agent={agent} onChange={onChange} />
					<AgentCallToAction
						agent={agent}
						onChange={onChange}
					/>
				</>
			)}

			{showLead && (
				<label className="flex items-center justify-between gap-2">
					<span className="text-11px text-text-secondary">
						{t("autoGeneration.lead")}
					</span>
					<input
						type="number"
						min={15}
						max={720}
						value={agent.generateLeadMinutes ?? 60}
						onChange={(e) => {
							const n = Number.parseInt(e.target.value, 10);
							if (!Number.isFinite(n)) return;
							patch({ generateLeadMinutes: n });
						}}
						className="w-16 rounded border border-border bg-background-secondary px-1.5 py-1 text-11px text-text-primary text-right tabular-nums"
					/>
				</label>
			)}
			{showLead && (
				<p className={helpClass}>
					{t("autoGeneration.leadHelp")}
					{agent.narrateSlides || agent.documentTreatment === "storyline"
						? ` ${t("autoGeneration.leadHelpNarration")}`
						: ""}
				</p>
			)}
			{!embedded && (
				<AgentClipIdeasMix agent={agent} onChange={onChange} />
			)}
			{!embedded && <AgentClaimStrength agent={agent} onChange={onChange} />}
			{!embedded && <AgentJoinedClipIdeas agent={agent} onChange={onChange} />}
			{!embedded && <AgentVideoStyle agent={agent} onChange={onChange} />}
		</div>
	);
}

/** The old Schedule panel's Posting Rules, offered while Auto post has no times. */
export interface LegacyPostingRules {
	time_slots: string[];
	timezone: string;
	active_days: number[];
}

export function PipelinePostingSection({
	agent,
	onChange,
	autoPostAccountCount,
	legacyRules,
}: {
	agent: PipelineAgentSettings;
	onChange: (next: PipelineAgentSettings) => void;
	/** Destinations with Auto post on. Warn-only when After videos is auto. */
	autoPostAccountCount?: number;
	/**
	 * Posting Rules saved in the old Schedule panel. Approving still uses them
	 * until Auto post has times (lib/posting/schedule.ts).
	 */
	legacyRules?: LegacyPostingRules | null;
}): React.ReactElement {
	const t = useTranslations("pipelinePublish.agent");
	const [slotError, setSlotError] = useState<string | null>(null);

	const posting = agent.posting;

	const patchPosting = (partial: Record<string, unknown>) => {
		const nextPosting = { ...posting, ...partial };
		if (partial.publish !== undefined) {
			nextPosting.enabled = postingEnabledFromAfterVideos(
				nextPosting.publish as PipelineAgentPublish,
			);
		}
		onChange(
			normalizePipelineAgent({
				...agent,
				posting: nextPosting,
				publish: nextPosting.publish,
				autoApprove: nextPosting.autoApprove,
				accountIds: nextPosting.accountIds,
				delayDays: nextPosting.delayDays,
				delayHours: nextPosting.delayHours,
			}),
		);
	};

	const setSlots = (next: PipelineAgentSlot[]) => {
		const merged = applySlots(posting.slots, next, setSlotError, t("schedule.tooClose"));
		if (merged) patchPosting({ slots: merged });
	};

	return (
		<div className="rounded-lg border border-border bg-background-tertiary p-2.5 space-y-2">
			<div>
				<span
					data-tour="auto-post"
					className="text-10px font-semibold text-text-secondary uppercase tracking-wider"
				>
					{t("posting.title")}
				</span>
				<p className="text-9px text-text-muted mt-0.5 leading-relaxed">
					{t("posting.intro")}
				</p>
			</div>
			{agent.pausedWakes?.post ? (
				<PausedNote
					text={t("paused.post")}
					resume={t("paused.resume")}
					onResume={() =>
						onChange(normalizePipelineAgent({ ...agent, pausedWakes: { ...agent.pausedWakes, post: false } }))
					}
				/>
			) : null}
			{posting.slots.length === 0 && legacyRules && legacyRules.time_slots.length > 0 ? (
				<div className="rounded border border-border bg-background-secondary p-2 space-y-1.5">
					<p className="text-10px text-text-secondary leading-relaxed">
						{t("posting.legacy", {
							times: legacyRules.time_slots.join(", "),
							timezone: legacyRules.timezone,
						})}
					</p>
					<button
						type="button"
						onClick={() => {
							const hours = [
								...new Set(legacyRules.time_slots.map((slot) => `${slot.slice(0, 2)}:00`)),
							];
							const slots = mergeSlotClaims([], hours);
							if (!slotsFarEnough(slots)) {
								setSlotError(t("posting.legacyTooClose"));
								return;
							}
							setSlotError(null);
							patchPosting({
								slots,
								timezone: legacyRules.timezone,
								activeDays: legacyRules.active_days,
							});
						}}
						className="rounded border border-border px-2 py-0.5 text-10px font-medium text-text-primary hover:bg-background-tertiary"
					>
						{t("posting.useTimes")}
					</button>
				</div>
			) : null}
			<AgentScheduleFields
				schedule={posting}
				slotError={slotError}
				onSlots={setSlots}
				onTimezone={(timezone) => patchPosting({ timezone })}
				onActiveDays={(activeDays) => patchPosting({ activeDays })}
			/>

			<label className="block text-10px text-text-secondary">
				{t("posting.afterVideos")}
				<select
					value={posting.publish}
					onChange={(e) => {
						const publish = e.target.value as PipelineAgentPublish;
						patchPosting({
							publish,
							autoApprove: publish !== "review",
						});
					}}
					className="mt-0.5 w-full rounded border border-border bg-background-secondary px-1.5 py-1 text-11px text-text-primary disabled:opacity-50"
				>
					<option value="review">{t("posting.publish.review")}</option>
					<option value="next_slot">{t("posting.publish.nextSlot")}</option>
					<option value="post_now">{t("posting.publish.postNow")}</option>
					<option value="scheduled_for">{t("posting.publish.afterDelay")}</option>
				</select>
			</label>
			<p className="text-9px text-text-muted leading-relaxed">
				{t("posting.wakeHelp")}
			</p>
			{posting.publish !== "review" &&
				(autoPostAccountCount ?? posting.accountIds.length) === 0 && (
					<p className="text-9px text-amber-11 leading-relaxed">
						{t("posting.noAccounts")}
					</p>
				)}
			{posting.publish === "next_slot" && posting.slots.length === 0 && !legacyRules?.time_slots.length && (
				<p className="text-9px text-amber-11 leading-relaxed">{t("posting.noTimes")}</p>
			)}
			{posting.publish === "scheduled_for" && (
				<div className="grid grid-cols-2 gap-2">
					<label className="block text-10px text-text-secondary">
						{t("posting.days")}
						<input
							type="number"
							min={0}
							max={90}
							value={posting.delayDays}
							onChange={(e) =>
								patchPosting({ delayDays: Number(e.target.value) || 0 })
							}
							className="mt-0.5 w-full rounded border border-border bg-background-secondary px-1.5 py-1 text-11px text-text-primary"
						/>
					</label>
					<label className="block text-10px text-text-secondary">
						{t("posting.hours")}
						<input
							type="number"
							min={0}
							max={23}
							value={posting.delayHours}
							onChange={(e) =>
								patchPosting({ delayHours: Number(e.target.value) || 0 })
							}
							className="mt-0.5 w-full rounded border border-border bg-background-secondary px-1.5 py-1 text-11px text-text-primary"
						/>
					</label>
				</div>
			)}
		</div>
	);
}

/**
 * The collapsed Publish settings header ("2 accounts copy · 1 auto-post") in the
 * viewer's language. publishingAccountsHeader (lib/pipeline/agent/posting-accounts.ts)
 * keeps the English for the MCP tools; this counts the same way.
 */
export function PublishingAccountsHeader({
	entries,
	leaveInReview,
}: {
	entries: PublishingPostTarget[];
	leaveInReview: boolean;
}): React.ReactElement {
	const t = useTranslations("pipelinePublish.agent.accountsHeader");
	const copy = accountIdsForSocialCopy(entries).length;
	const post = accountIdsFromPublishingProfiles(entries).length;
	return <>{leaveInReview ? t("leaveInReview", { copy }) : t("autoPost", { copy, post })}</>;
}
