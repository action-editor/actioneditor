"use client";

import type { CaptionStyle } from "@actioneditor/core";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Switch,
} from "@actioneditor/ui";
import { AlertCircle, Loader2, Wand2 } from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { forgetDownloadDeclines } from "@/lib/browser-ai/download-consent";
import { desktopBridge } from "@/lib/desktop/bridge";
import { browserFallbackAllowed, isMachineUnavailable, withBrowserAllowed } from "@/lib/desktop/machine-fallback";
import { desktopCaptionsReady } from "@/lib/desktop/native-transcribe";
import { useWorkLabels } from "@/lib/i18n/use-work-labels";
import { OUTPUT_LANGUAGES } from "@/lib/translate/text";
import { authoredScriptForClip } from "../../services/authored-script";

/** The select's value for "no translation". */
const SAME_AS_SPOKEN = "__spoken__";
import {
	type CaptionSource,
	captionSourceValue,
	type GenerateCaptionsResult,
	generateCaptions,
	listCaptionSources,
	parseCaptionSourceValue,
} from "../../services/caption-generation";
import { toast } from "../../stores/notification-store";
import { useProjectStore } from "../../stores/project-store";

/** Labels shown come from `inspector.captionGenerate.animation.<value>`. */
const ANIMATION_OPTIONS = [
	{ value: "word-highlight" },
	{ value: "word-by-word" },
	{ value: "typewriter" },
	{ value: "bounce" },
	{ value: "none" },
] as const;

export interface CaptionGeneratePanelProps {
	/** Which audio the panel starts pointed at. */
	defaultSource?: CaptionSource;
	/** Captions track the cues land on. The first, or a new one, when absent. */
	targetTrackId?: string;
	/** Rewriting one cue: the window to replace, and the look to keep. */
	range?: { start: number; end: number };
	captionStyle?: CaptionStyle;
	/** Start with "replace existing" on — right for a regenerate, wrong for an add. */
	replaceDefault?: boolean;
	/** Verb on the button, e.g. "Regenerate". */
	actionLabel?: string;
	onDone?: (result: GenerateCaptionsResult) => void;
	className?: string;
}

/**
 * Transcribe some part of the timeline into captions.
 *
 * The same panel serves a track's Caption button, a captions track's settings,
 * and a single cue's regenerate — they differ only in which source and target
 * they arrive pointed at, so they share the source picker rather than each
 * growing their own.
 */
export const CaptionGeneratePanel: React.FC<CaptionGeneratePanelProps> = ({
	defaultSource,
	targetTrackId,
	range,
	captionStyle,
	replaceDefault = false,
	actionLabel,
	onDone,
	className,
}) => {
	const t = useTranslations("inspector.captionGenerate");
	const project = useProjectStore((s) => s.project);

	const options = useMemo(() => listCaptionSources(project), [project]);
	const [sourceValue, setSourceValue] = useState(() =>
		captionSourceValue(defaultSource ?? { kind: "timeline" }),
	);
	const [animationStyle, setAnimationStyle] = useState("word-highlight");
	/** Two-letter code, or "" for the language spoken. */
	const [language, setLanguage] = useState("");
	const [replace, setReplace] = useState(replaceDefault);
	const [status, setStatus] = useState<{
		message: string;
		progress: number;
	} | null>(null);
	const [error, setError] = useState<string | null>(null);
	// caption-generation writes its progress in English (the work list reads it
	// too); translated at display.
	const workLabels = useWorkLabels();
	// In the desktop app the computer's own program listens, not the window.
	const [onThisComputer, setOnThisComputer] = useState(false);
	// The desktop app or the AWS editor, whose captions program may not be ready.
	const [onMachine, setOnMachine] = useState(false);
	/** The machine said no: offer the browser for this one run. */
	const [machineRefused, setMachineRefused] = useState(false);
	useEffect(() => {
		setOnMachine(Boolean(desktopBridge()?.stt));
		let live = true;
		void desktopCaptionsReady().then((ready) => {
			if (live) setOnThisComputer(ready);
		});
		return () => {
			live = false;
		};
	}, []);

	// A source that has since lost its audio (track deleted, clip removed) would
	// leave the Select showing nothing at all, so fall back to the first offer.
	const activeValue = useMemo(() => {
		if (sourceValue.startsWith("clip:")) return sourceValue;
		return options.some((o) => o.value === sourceValue)
			? sourceValue
			: (options[0]?.value ?? "timeline");
	}, [options, sourceValue]);

	const clipOption = useMemo(() => {
		if (!activeValue.startsWith("clip:")) return null;
		const clipId = activeValue.slice("clip:".length);
		const clip = project.timeline.tracks
			.flatMap((t) => t.clips)
			.find((c) => c.id === clipId);
		const name = project.mediaLibrary.items.find(
			(m) => m.id === clip?.mediaId,
		)?.name;
		return {
			value: activeValue,
			label: name ? t("thisClipNamed", { name }) : t("thisClip"),
		};
	}, [activeValue, project.timeline.tracks, project.mediaLibrary.items, t]);

	/**
	 * Whether the chosen source is a single clip whose words we already have.
	 *
	 * Only for a clip source, and only without a `range`: those are the two
	 * conditions under which `generateCaptions` takes the aligned path, so this
	 * is the same question it asks rather than a promise the run might break.
	 */
	const scriptedClip = useMemo(() => {
		if (range || !activeValue.startsWith("clip:")) return false;
		return authoredScriptForClip(activeValue.slice("clip:".length)) !== null;
	}, [activeValue, range]);

	const isRunning = status !== null;

	const run = useCallback(async () => {
		setError(null);
		setMachineRefused(false);
		setStatus({ message: t("starting"), progress: 0 });
		// A click asks again about a model download it was told no to a moment ago.
		forgetDownloadDeclines();
		try {
			const result = await generateCaptions({
				source: parseCaptionSourceValue(activeValue),
				targetTrackId,
				replace,
				range,
				animationStyle,
				captionStyle,
				language: language || undefined,
				onProgress: (p) => setStatus(p),
			});
			if (result.notTranslated) {
				// Its own notice, and one that stays longer: the captions are not
				// in the language that was picked.
				toast.warning(
					t("toastNotTranslatedTitle", { count: result.count }),
					t("toastNotTranslatedBody", { reason: result.notTranslated }),
				);
			} else {
				toast.success(
					t("toastAdded", { count: result.count }),
					result.skipped.length > 0
						? t("toastSkipped", { names: result.skipped.join(", ") })
						: t("toastFromWords", { count: result.wordCount }),
				);
			}
			onDone?.(result);
		} catch (err) {
			setError(err instanceof Error ? err.message : String(err));
			setMachineRefused(isMachineUnavailable(err));
		} finally {
			setStatus(null);
		}
	}, [
		activeValue,
		animationStyle,
		captionStyle,
		language,
		onDone,
		range,
		replace,
		t,
		targetTrackId,
	]);

	const nothingToCaption = options.length === 0 && !clipOption;

	return (
		<div className={`space-y-3 ${className ?? ""}`}>
			<div className="flex items-center justify-between gap-2">
				<span className="text-10px text-text-secondary shrink-0">
					{t("audioSource")}
				</span>
				<Select
					value={activeValue}
					onValueChange={setSourceValue}
					disabled={isRunning || nothingToCaption}
				>
					<SelectTrigger className="h-7 w-ui-150 bg-background-tertiary border-border text-text-primary text-10px">
						<SelectValue placeholder={t("noAudioOnTimeline")} />
					</SelectTrigger>
					<SelectContent className="bg-background-secondary border-border">
						{clipOption && (
							<SelectItem value={clipOption.value}>
								{clipOption.label}
							</SelectItem>
						)}
						{options.map((option) => (
							<SelectItem key={option.value} value={option.value}>
								{option.label}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>

			<div className="flex items-center justify-between gap-2">
				<span className="text-10px text-text-secondary shrink-0">
					{t("animationLabel")}
				</span>
				<Select
					value={animationStyle}
					onValueChange={setAnimationStyle}
					disabled={isRunning}
				>
					<SelectTrigger className="h-7 w-ui-150 bg-background-tertiary border-border text-text-primary text-10px">
						<SelectValue />
					</SelectTrigger>
					<SelectContent className="bg-background-secondary border-border">
						{ANIMATION_OPTIONS.map((option) => (
							<SelectItem key={option.value} value={option.value}>
								{t(`animation.${option.value}`)}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>
			<div className="flex items-center justify-between gap-2">
				<span className="text-10px text-text-secondary shrink-0">
					{t("language")}
				</span>
				<Select value={language || SAME_AS_SPOKEN} onValueChange={(v) => setLanguage(v === SAME_AS_SPOKEN ? "" : v)} disabled={isRunning}>
					<SelectTrigger className="h-7 w-ui-150 bg-background-tertiary border-border text-text-primary text-10px">
						<SelectValue />
					</SelectTrigger>
					<SelectContent className="bg-background-secondary border-border">
						<SelectItem value={SAME_AS_SPOKEN}>{t("sameAsSpoken")}</SelectItem>
						{OUTPUT_LANGUAGES.map((lang) => (
							<SelectItem key={lang.code} value={lang.code}>
								{t.has(`languages.${lang.code}` as never)									? t(`languages.${lang.code}` as never)									: lang.name}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</div>

			<div className="flex items-center justify-between gap-2">
				<span className="text-10px text-text-secondary">
					{range ? t("replaceThisCaption") : t("replaceExisting")}
				</span>
				<Switch
					checked={replace}
					onCheckedChange={setReplace}
					disabled={isRunning}
				/>
			</div>

			{error && (
				<div className="flex items-start gap-2 p-2 bg-red-9/10 border border-red-8/30 rounded-lg">
					<AlertCircle size={12} className="text-red-11 shrink-0 mt-0.5" />
					<span className="text-10px text-red-11">
						{error}
						{machineRefused && (
							<button
								type="button"
								className="ml-1 underline text-red-11 hover:text-red-12"
								onClick={() => void withBrowserAllowed(run)}
							>
								{t("runInBrowser")}
							</button>
						)}
					</span>
				</div>
			)}

			{status && (
				<div className="space-y-1.5">
					<div className="flex items-center gap-2">
						<Loader2 size={12} className="text-primary animate-spin" />
						<span className="text-10px text-text-primary truncate">
							{workLabels.message(status.message)}
						</span>
					</div>
					<div className="w-full bg-background-secondary rounded-full h-1">
						<div
							className="bg-primary h-1 rounded-full transition-all duration-300"
							style={{ width: `${Math.max(4, status.progress)}%` }}
						/>
					</div>
				</div>
			)}

			<button
				type="button"
				onClick={() => void run()}
				disabled={isRunning || nothingToCaption}
				className="w-full flex items-center justify-center gap-2 px-3 py-2 bg-primary text-primary-foreground rounded-lg hover:bg-primary/80 transition-colors disabled:opacity-40"
			>
				{isRunning ? (
					<Loader2 size={13} className="animate-spin" />
				) : (
					<Wand2 size={13} />
				)}
				<span className="text-11px font-medium">
					{isRunning ? t("working") : (actionLabel ?? t("generateCaptions"))}
				</span>
			</button>

			<p className="text-9px text-text-muted">
				{nothingToCaption
					? t("hintNothing")
					: scriptedClip
						? t("hintScripted")
						: onThisComputer
							? t("hintThisComputer")
							: onMachine
								? browserFallbackAllowed()
									? t("hintMachineNotReadyBrowser")
									: t("hintMachineNotReady")
								: t("hintBrowser")}
			</p>
		</div>
	);
};

export default CaptionGeneratePanel;
