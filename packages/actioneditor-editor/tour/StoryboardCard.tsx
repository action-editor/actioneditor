"use client";

/**
 * The storyboard card: the plan as rows the user edits before anything is
 * built. Format picker, title, lines, the spoken script when the voice
 * explains, a media chip, move and remove. Every edit changes the draft
 * directly; no model call. Build goes back through the chat so the flow stays
 * in one place. The five settings open one panel inside the card: Voice and
 * Style change the draft directly, Length, Shape and Brand answer through the
 * chat with the controls the thread would have shown.
 */

import { ArrowDown, ArrowUp, Loader2, Play, RefreshCw, Trash2, Undo2, Volume2 } from "lucide-react";
import { type ReactNode, useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import type { DirectorAskKind } from "@/lib/ai-director/choice-prompts";
import type { StoryboardSettings } from "@/lib/ai-director/turn";
import { KOKORO_LANGUAGES } from "../editor/inspector/tts-constants";
import {
	type DirectorVoiceGroup,
	directorVoiceGroups,
	firstVoiceForLanguage,
	loadClonedVoices,
	previewVoice,
	stopVoice,
	voiceSpeaks,
} from "./director-voice";
import {
	SLIDE_FORMATS,
	slideSeconds,
	type SlideFormat,
	type SlidePlanItem,
} from "@/lib/template/components/slide-plan";
import { aiShotsPending, filePending, type ShotMediaState } from "@/lib/ai-director/storyboard-media";
import type { StoryboardCard as StoryboardCardData } from "@/lib/ai-director/turn";

export type StoryboardAction = "build" | "voice" | "length" | "ratio" | "regenerate" | "file" | "clone" | "brand" | "undo";

/** The settings the card opens as a panel under its buttons. */
export type StoryboardPanel = "voice" | "style" | "length" | "ratio" | "brand";
/** The ask the thread would have shown for a settings panel that answers through the chat. */
const PANEL_ASK: Partial<Record<StoryboardPanel, DirectorAskKind>> = { length: "length", ratio: "ratio", brand: "colors" };

/** A deck-wide change from the card's settings panel. Applied to the draft directly. */
export interface StoryboardSettingsPatch extends Partial<StoryboardSettings> {
	narration?: "off" | "read" | "explain";
	voiceId?: string | null;
	karaoke?: boolean;
}

type StoryboardT = ReturnType<typeof useTranslations<"tourHub.storyboard">>;

const CAPTION_CHOICES: Array<"none" | "karaoke" | "word-highlight"> = ["karaoke", "word-highlight", "none"];

const TRANSITION_CHOICES: Array<StoryboardSettings["sceneTransition"]> = ["crossfade", "dipToBlack", "cut"];

/** A language's name in the person's language, from its code. */
function languageName(t: StoryboardT, code: string, fallback: string): string {
	return t.has(`languages.${code}` as never) ? t(`languages.${code}` as never) : fallback;
}

/** What an AI shot's chip says. */
export function mediaStatusLabel(t: StoryboardT, state: ShotMediaState | undefined, slide: SlidePlanItem): string {
	const kind = slide.videoFrom === "ai" ? t("aiShot") : t("aiPicture");
	if (!state) return slide.mediaUrl || slide.videoUrl ? t("kindReady", { kind }) : t("kindOnBuild", { kind });
	switch (state.status) {
		case "queued":
			return t("kindQueued", { kind });
		case "generating":
			return `${t("kindGenerating", { kind })}${state.engine ? ` · ${state.engine}` : ""}`;
		case "ready":
			return `${t("kindReady", { kind })}${state.engine ? ` · ${state.engine}` : ""}`;
		case "failed":
			return `${t("kindFailed", { kind })}${state.error ? `: ${state.error.slice(0, 80)}` : ""}`;
	}
}

function clock(sec: number): string {
	const total = Math.max(0, Math.round(sec));
	return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** What the slide shows besides its words. */
export function mediaChip(t: StoryboardT, slide: SlidePlanItem): string | null {
	if (slide.videoFrom === "source" && slide.videoUrl) {
		const span =
			slide.fromSec != null && slide.toSec != null ? ` ${clock(slide.fromSec)}–${clock(slide.toSec)}` : "";
		const from = slide.sourceRef?.name ? ` · ${slide.sourceRef.name}` : "";
		return `${slide.beat ? `${slide.beat} · ` : ""}${t("clip")}${span}${from}`;
	}
	if (slide.videoFrom === "ai") return slide.videoUrl ? t("kindReady", { kind: t("aiShot") }) : t("aiShot");
	if (slide.imageFrom === "ai") return slide.mediaUrl ? t("kindReady", { kind: t("aiPicture") }) : t("aiPicture");
	if (slide.imageFrom === "source" && slide.mediaUrl) return t("picture");
	if (slide.imageFrom === "source") return t("picturePick");
	return null;
}

function voiceLabel(t: StoryboardT, card: StoryboardCardData): string {
	const { narration } = card;
	if (narration.mode === "off") return t("noVoice");
	const who = narration.voiceId
		? narration.voiceId.startsWith("clone:")
			? t("yourClone")
			: narration.voiceId.replace(/^[a-z]{2}_/, "")
		: t("voiceNotChosen");
	return `${narration.mode === "read" ? t("readsLines") : t("explainsEach")} · ${who}${narration.karaoke ? ` · ${t("karaoke")}` : ""}`;
}

const inputClass =
	"w-full rounded border border-border bg-background-secondary px-1.5 py-1 text-1 text-text-primary focus:border-primary/60 focus:outline-none disabled:opacity-50";

export function StoryboardCard({
	card,
	disabled,
	canUndo,
	hearing,
	onChange,
	onAction,
	onSettings,
	onHear,
	askControls,
}: {
	card: StoryboardCardData;
	disabled?: boolean;
	/** An earlier draft exists to go back to. */
	canUndo?: boolean;
	/** The slide whose line is being synthesized right now. */
	hearing?: number | null;
	onChange: (slides: SlidePlanItem[]) => void;
	onAction: (action: StoryboardAction, index?: number) => void;
	onSettings?: (patch: StoryboardSettingsPatch) => void;
	onHear?: (index: number) => void;
	/** The chat's choice controls for a Length, Shape or Brand panel; without it those buttons go through onAction. */
	askControls?: (kind: DirectorAskKind) => ReactNode;
}) {
	const t = useTranslations("tourHub.storyboard");
	const slides = card.slides;
	const [panel, setPanel] = useState<StoryboardPanel | null>(null);
	const toggle = (next: StoryboardPanel) => setPanel((cur) => (cur === next ? null : next));
	const [groups, setGroups] = useState<DirectorVoiceGroup[]>(() => directorVoiceGroups([]));
	const [previewing, setPreviewing] = useState<string | null>(null);
	useEffect(() => {
		if (panel !== "voice") return;
		let live = true;
		void loadClonedVoices().then((clones) => {
			if (live) setGroups(directorVoiceGroups(clones));
		});
		return () => {
			live = false;
		};
	}, [panel]);
	useEffect(() => () => stopVoice(), []);
	const settings = card.settings;
	const captionValue = card.narration.mode !== "off" && !card.narration.karaoke ? "none" : settings.captionStyle;
	const hear = async (voice: { id: string; name: string; language: string; previewUrl?: string }) => {
		setPreviewing(voice.id);
		try {
			await previewVoice(voice);
		} catch {
			/* a preview that fails to play is not worth a message */
		} finally {
			setPreviewing((cur) => (cur === voice.id ? null : cur));
		}
	};
	// Groups come from director-voice.ts in English: "Your voices", then "<flag> <language>".
	const groupLabel = (group: DirectorVoiceGroup): string => {
		if (group.label === "Your voices") return t("yourVoices");
		const lang = KOKORO_LANGUAGES.find((l) => group.label === `${l.flag} ${l.label}`);
		return lang ? `${lang.flag} ${languageName(t, lang.code, lang.label)}` : group.label;
	};
	const voiceOf = (id: string | undefined) => groups.flatMap((g) => g.voices).find((v) => v.id === id);
	const aiPending = aiShotsPending(slides).length;
	const generating = Object.values(card.media ?? {}).some((m) => m.status === "generating" || m.status === "queued");
	const filesNeeded = filePending(slides).length;
	const pendingByIndex = new Map(
		card.pending
			// AI shots are handled by the media stage; only file picks block the card.
			.filter((p) => !(slides[p.index]?.imageFrom === "ai" || slides[p.index]?.videoFrom === "ai"))
			.map((p) => [p.index, p.reason]),
	);
	const update = (index: number, patch: Partial<SlidePlanItem>) => {
		onChange(slides.map((slide, i) => (i === index ? { ...slide, ...patch } : slide)));
	};
	const move = (index: number, dir: -1 | 1) => {
		const to = index + dir;
		if (to < 0 || to >= slides.length) return;
		const next = [...slides];
		[next[index], next[to]] = [next[to], next[index]];
		onChange(next);
	};
	const remove = (index: number) => {
		if (slides.length <= 1) return;
		onChange(slides.filter((_, i) => i !== index));
	};
	const explains = card.narration.mode === "explain";
	const canBuild = !disabled && !generating && filesNeeded === 0 && slides.length > 0;
	const buildLabel = generating ? t("generating") : aiPending ? t("generateAndBuild") : t("build");

	return (
		<div className="mt-2 w-full rounded-xl border border-border bg-background-tertiary p-2 text-1 text-text-primary">
			<div className="mb-2 flex items-baseline justify-between gap-2">
				<span className="truncate font-semibold">{card.title}</span>
				<span className="shrink-0 text-10px text-text-muted">
					{t("summary", { count: slides.length, estimate: clock(card.estimatedSeconds), target: clock(card.targetSeconds) })}
				</span>
			</div>
			<ol className="flex flex-col gap-2">
				{slides.map((slide, index) => {
					const isAi = slide.imageFrom === "ai" || slide.videoFrom === "ai";
					const chip = isAi ? mediaStatusLabel(t, card.media?.[index], slide) : mediaChip(t, slide);
					const pending = pendingByIndex.get(index);
					const state = card.media?.[index];
					const busy = state?.status === "generating" || state?.status === "queued";
					const thumb = slide.videoFrom === "ai" ? slide.videoUrl : slide.imageFrom === "ai" ? slide.mediaUrl : undefined;
					return (
						<li
							key={`${index}-${slide.title}`}
							className="rounded-lg border border-border bg-background-secondary/60 p-1.5"
						>
							<div className="flex items-center gap-1">
								<span className="w-4 shrink-0 text-center text-10px font-semibold text-text-muted">
									{index + 1}
								</span>
								<select
									aria-label={t("slideFormat", { n: index + 1 })}
									value={slide.format}
									disabled={disabled}
									onChange={(e) => update(index, { format: e.target.value as SlideFormat })}
									className="min-w-0 flex-1 rounded border border-border bg-background-secondary px-1 py-0.5 text-11px text-text-primary disabled:opacity-50"
								>
									{SLIDE_FORMATS.map((format) => (
										<option key={format} value={format}>
											{t(`formats.${format}`)}
										</option>
									))}
								</select>
								<span className="shrink-0 text-10px text-text-muted">
									~{clock(slideSeconds(slide, card.narration))}
								</span>
								<button
									type="button"
									title={t("moveUp")}
									disabled={disabled || index === 0}
									onClick={() => move(index, -1)}
									className="rounded p-0.5 text-text-muted hover:text-text-primary disabled:opacity-30"
								>
									<ArrowUp size={12} />
								</button>
								<button
									type="button"
									title={t("moveDown")}
									disabled={disabled || index === slides.length - 1}
									onClick={() => move(index, 1)}
									className="rounded p-0.5 text-text-muted hover:text-text-primary disabled:opacity-30"
								>
									<ArrowDown size={12} />
								</button>
								<button
									type="button"
									title={t("removeSlide")}
									disabled={disabled || slides.length <= 1}
									onClick={() => remove(index)}
									className="rounded p-0.5 text-text-muted hover:text-red-11 disabled:opacity-30"
								>
									<Trash2 size={12} />
								</button>
							</div>
							<input
								aria-label={t("slideTitle", { n: index + 1 })}
								value={slide.title}
								disabled={disabled}
								onChange={(e) => update(index, { title: e.target.value })}
								className={`${inputClass} mt-1 font-medium`}
							/>
							{slide.format !== "section" && (
								<textarea
									aria-label={t("slideLines", { n: index + 1 })}
									value={slide.lines.join("\n")}
									rows={Math.min(4, Math.max(1, slide.lines.length))}
									disabled={disabled}
									onChange={(e) =>
										update(index, {
											lines: e.target.value
												.split("\n")
												.map((line) => line.trimEnd())
												.filter((line, i, all) => line.length > 0 || i === all.length - 1)
												.slice(0, 4),
										})
									}
									className={`${inputClass} mt-1 resize-none leading-snug`}
								/>
							)}
							{slide.format === "stat" && (
								<input
									aria-label={t("slideNumber", { n: index + 1 })}
									value={slide.stat ?? ""}
									placeholder={t("bigNumber")}
									disabled={disabled}
									onChange={(e) => update(index, { stat: e.target.value.slice(0, 24) })}
									className={`${inputClass} mt-1`}
								/>
							)}
							{explains && (
								<div className="mt-1 flex items-start gap-1">
									<textarea
										aria-label={t("slideScript", { n: index + 1 })}
										value={slide.spoken ?? ""}
										placeholder={t("scriptPlaceholder")}
										rows={2}
										disabled={disabled}
										onChange={(e) => update(index, { spoken: e.target.value, spokenSec: undefined })}
										className={`${inputClass} resize-none italic leading-snug text-text-secondary`}
									/>
									{onHear && (
										<button
											type="button"
											title={slide.spokenSec ? t("measured", { sec: slide.spokenSec }) : t("hearHint")}
											disabled={disabled || hearing != null || !(slide.spoken ?? "").trim()}
											onClick={() => onHear(index)}
											className="flex shrink-0 items-center gap-1 rounded-full border border-border px-1.5 py-1 text-10px text-text-primary hover:border-primary/50 disabled:opacity-40"
										>
											{hearing === index ? <Loader2 size={10} className="animate-spin" /> : <Volume2 size={10} />}
											{slide.spokenSec ? `${slide.spokenSec}s` : t("hearIt")}
										</button>
									)}
								</div>
							)}
							{isAi && (
								<textarea
									aria-label={slide.videoFrom === "ai" ? t("shotPrompt", { n: index + 1 }) : t("picturePrompt", { n: index + 1 })}
									value={(slide.videoFrom === "ai" ? slide.videoPrompt : slide.imagePrompt) ?? ""}
									placeholder={slide.videoFrom === "ai" ? t("shotPlaceholder") : t("picturePlaceholder")}
									rows={2}
									disabled={disabled || busy}
									onChange={(e) =>
										update(index, slide.videoFrom === "ai" ? { videoPrompt: e.target.value } : { imagePrompt: e.target.value })
									}
									className={`${inputClass} mt-1 resize-none leading-snug`}
								/>
							)}
							{(chip || pending || thumb) && (
								<div className="mt-1 flex flex-wrap items-center gap-1">
									{thumb &&
										(slide.videoFrom === "ai" ? (
											// biome-ignore lint/a11y/useMediaCaption: a silent AI shot preview
											<video src={thumb} muted loop playsInline className="h-14 rounded border border-border object-cover" />
										) : (
											<img src={thumb} alt={t("slideShows", { n: index + 1 })} className="h-14 rounded border border-border object-cover" />
										))}
									{chip && (
										<span className="flex items-center gap-1 rounded-full border border-border px-1.5 py-0.5 text-10px text-text-secondary">
											{busy && <Loader2 size={10} className="animate-spin" />}
											{chip}
										</span>
									)}
									{isAi && (
										<>
											<button
												type="button"
												title={thumb || state?.status === "failed" ? t("generateAgain") : t("generateNowTitle")}
												disabled={disabled || busy}
												onClick={() => onAction("regenerate", index)}
												className="flex items-center gap-1 rounded-full border border-border px-1.5 py-0.5 text-10px text-text-primary hover:border-primary/50 disabled:opacity-40"
											>
												<RefreshCw size={10} />
												{thumb || state?.status === "failed" ? t("regenerate") : t("generateNow")}
											</button>
											<button
												type="button"
												disabled={disabled || busy}
												onClick={() => onAction("file", index)}
												className="rounded-full border border-border px-1.5 py-0.5 text-10px text-text-primary hover:border-primary/50 disabled:opacity-40"
											>
												{t("useFile")}
											</button>
										</>
									)}
									{pending && <span className="text-10px text-amber-11">{pending}</span>}
								</div>
							)}
						</li>
					);
				})}
			</ol>
			<div className="mt-2 flex items-center gap-1.5">
				<button
					type="button"
					disabled={!canBuild}
					onClick={() => onAction("build")}
					className="rounded-full bg-primary px-3 py-1 text-1 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
				>
					{buildLabel}
				</button>
				{canUndo && (
					<button
						type="button"
						title={t("backToPrevious")}
						disabled={disabled}
						onClick={() => onAction("undo")}
						className="ml-auto flex items-center gap-1 rounded-full border border-border px-2 py-1 text-11px text-text-primary hover:border-primary/50 disabled:opacity-40"
					>
						<Undo2 size={11} />
						{t("undo")}
					</button>
				)}
			</div>
			{/* The five settings share one row so they read as one group:
			    Voice and Style open a panel below, the rest answer in the thread. */}
			<div className="mt-1.5 flex flex-wrap items-center gap-1.5">
				<button
					type="button"
					disabled={disabled}
					aria-expanded={panel === "voice"}
					onClick={() => (onSettings ? toggle("voice") : onAction("voice"))}
					className={`rounded-full border px-2.5 py-1 text-11px text-text-primary hover:border-primary/50 disabled:opacity-40 ${panel === "voice" ? "border-primary/60 bg-background-secondary" : "border-border"}`}
				>
					{t("voice")}
				</button>
				{onSettings && (
					<button
						type="button"
						disabled={disabled}
						aria-expanded={panel === "style"}
						onClick={() => toggle("style")}
						className={`rounded-full border px-2.5 py-1 text-11px text-text-primary hover:border-primary/50 disabled:opacity-40 ${panel === "style" ? "border-primary/60 bg-background-secondary" : "border-border"}`}
					>
						{t("style")}
					</button>
				)}
				<button
					type="button"
					disabled={disabled}
					aria-expanded={panel === "length"}
					onClick={() => (askControls ? toggle("length") : onAction("length"))}
					className={`rounded-full border px-2.5 py-1 text-11px text-text-primary hover:border-primary/50 disabled:opacity-40 ${panel === "length" ? "border-primary/60 bg-background-secondary" : "border-border"}`}
				>
					{t("length")}
				</button>
				<button
					type="button"
					disabled={disabled}
					aria-expanded={panel === "ratio"}
					onClick={() => (askControls ? toggle("ratio") : onAction("ratio"))}
					className={`rounded-full border px-2.5 py-1 text-11px text-text-primary hover:border-primary/50 disabled:opacity-40 ${panel === "ratio" ? "border-primary/60 bg-background-secondary" : "border-border"}`}
				>
					{t("shape")}
				</button>
				<button
					type="button"
					disabled={disabled}
					aria-expanded={panel === "brand"}
					onClick={() => (askControls ? toggle("brand") : onAction("brand"))}
					className={`rounded-full border px-2.5 py-1 text-11px text-text-primary hover:border-primary/50 disabled:opacity-40 ${panel === "brand" ? "border-primary/60 bg-background-secondary" : "border-border"}`}
				>
					{t("brand")}
				</button>
			</div>
			{panel === "voice" && onSettings && (
				<div className="mt-2 flex flex-col gap-1.5 rounded-lg border border-border bg-background-secondary/60 p-2">
					<div className="flex flex-wrap items-center gap-1">
						{(["off", "read", "explain"] as const).map((mode) => (
							<button
								key={mode}
								type="button"
								disabled={disabled}
								aria-pressed={card.narration.mode === mode}
								onClick={() => onSettings({ narration: mode })}
								className={`rounded-full border px-2 py-0.5 text-10px ${card.narration.mode === mode ? "border-primary/60 bg-primary/10 text-text-primary" : "border-border text-text-secondary hover:border-primary/40"}`}
							>
								{mode === "off" ? t("noVoice") : mode === "read" ? t("readLines") : t("explainSlide")}
							</button>
						))}
					</div>
					{card.narration.mode !== "off" && (
						<>
							<div className="flex items-center gap-1">
								<select
									aria-label={t("voice")}
									value={card.narration.voiceId ?? ""}
									disabled={disabled}
									onChange={(e) => onSettings({ voiceId: e.target.value || null })}
									className="min-w-0 flex-1 rounded border border-border bg-background-secondary px-1 py-1 text-11px text-text-primary disabled:opacity-50"
								>
									<option value="">{t("pickVoice")}</option>
									{groups.map((group) => (
										<optgroup key={group.label} label={groupLabel(group)}>
											{group.voices.map((v) => (
												<option key={v.id} value={v.id}>
													{v.name}
												</option>
											))}
										</optgroup>
									))}
								</select>
								<button
									type="button"
									title={t("hearVoice")}
									disabled={disabled || !card.narration.voiceId || previewing != null}
									onClick={() => {
										const v = voiceOf(card.narration.voiceId);
										if (v) void hear(v);
									}}
									className="flex shrink-0 items-center gap-1 rounded-full border border-border px-2 py-1 text-10px text-text-primary hover:border-primary/50 disabled:opacity-40"
								>
									{previewing ? <Loader2 size={10} className="animate-spin" /> : <Play size={10} />}
									{t("play")}
								</button>
								<button
									type="button"
									title={t("cloneTitle")}
									disabled={disabled}
									onClick={() => onAction("clone")}
									className="shrink-0 rounded-full border border-border px-2 py-1 text-10px text-text-primary hover:border-primary/50 disabled:opacity-40"
								>
									{t("cloneMyVoice")}
								</button>
							</div>
							<div className="flex flex-wrap items-center gap-1">
								<label className="flex items-center gap-1 text-10px text-text-secondary">
									{t("captionsLabel")}
									<select
										value={captionValue}
										disabled={disabled}
										onChange={(e) => {
											const value = e.target.value as "none" | "karaoke" | "word-highlight";
											onSettings(value === "none" ? { karaoke: false } : { karaoke: true, captionStyle: value });
										}}
										className="rounded border border-border bg-background-secondary px-1 py-0.5 text-10px text-text-primary disabled:opacity-50"
									>
										{CAPTION_CHOICES.map((value) => (
											<option key={value} value={value}>
												{t(`captions.${value}`)}
											</option>
										))}
									</select>
								</label>
								<label className="flex items-center gap-1 text-10px text-text-secondary">
									{t("language")}
									<select
										value={settings.language}
										disabled={disabled}
										onChange={(e) => {
											const language = e.target.value;
											const voiceId = voiceSpeaks(card.narration.voiceId, language) ? undefined : firstVoiceForLanguage(language);
											onSettings({ language, ...(voiceId ? { voiceId } : {}) });
										}}
										className="rounded border border-border bg-background-secondary px-1 py-0.5 text-10px text-text-primary disabled:opacity-50"
									>
										{KOKORO_LANGUAGES.map((lang) => (
											<option key={lang.code} value={lang.code}>
												{lang.flag} {languageName(t, lang.code, lang.label)}
											</option>
										))}
									</select>
								</label>
							</div>
							{!/^en/.test(settings.language) && (
								<p className="text-10px text-text-muted">{t("translatedNote")}</p>
							)}
						</>
					)}
				</div>
			)}
			{panel === "style" && onSettings && (
				<div className="mt-2 flex flex-col gap-1.5 rounded-lg border border-border bg-background-secondary/60 p-2">
					<label className="flex items-center gap-1 text-10px text-text-secondary">
						{t("betweenSlides")}
						<select
							value={settings.sceneTransition}
							disabled={disabled}
							onChange={(e) => onSettings({ sceneTransition: e.target.value as StoryboardSettings["sceneTransition"] })}
							className="rounded border border-border bg-background-secondary px-1 py-0.5 text-10px text-text-primary disabled:opacity-50"
						>
							{TRANSITION_CHOICES.map((value) => (
								<option key={value} value={value}>
									{t(`transitions.${value}`)}
								</option>
							))}
						</select>
					</label>
					<label className="flex flex-col gap-0.5 text-10px text-text-secondary">
						{t("lookForAi")}
						<input
							value={settings.visualStyle}
							placeholder={t("lookPlaceholder")}
							disabled={disabled}
							onChange={(e) => onSettings({ visualStyle: e.target.value.slice(0, 80) })}
							className={inputClass}
						/>
					</label>
					<label className="flex flex-col gap-0.5 text-10px text-text-secondary">
						{t("music")}
						<input
							value={settings.soundtrackUrl}
							placeholder="https://…/track.mp3"
							disabled={disabled}
							onChange={(e) => onSettings({ soundtrackUrl: e.target.value.trim() })}
							className={inputClass}
						/>
					</label>
				</div>
			)}
			{panel && PANEL_ASK[panel] && askControls && (
				<div className="mt-2 rounded-lg border border-border bg-background-secondary/60 p-2 [&>div]:mt-0">
					{askControls(PANEL_ASK[panel] as DirectorAskKind)}
				</div>
			)}
			<p className="mt-1.5 text-10px text-text-muted">
				{voiceLabel(t, card)} · {card.ratios.join(" + ")}
				{!/^en/.test(settings.language) ? ` · ${languageName(t, settings.language, KOKORO_LANGUAGES.find((l) => l.code === settings.language)?.label ?? settings.language)}` : ""}
				{settings.soundtrackUrl ? ` · ${t("musicSuffix")}` : ""}
				{card.review === "heuristic" ? ` · ${t("heuristic")}` : ""}
			</p>
		</div>
	);
}
