"use client";

/**
 * Street Interview in Generate Video. The fields match the GPU panel's form:
 * a left person, a right person, a background, and one spoken line at a
 * time. The interview box draws the stills, speaks each line, and joins the clips.
 */

import { Loader2, Plus, X } from "lucide-react";
import { useTranslations } from "use-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { interviewKeepMap, interviewSetupChanged } from "@/lib/interview/edit";
import type { SavedInterview } from "@/lib/interview";
import { useWorkRoute, WorkRunOn } from "../components/RunOnChoice";
import { takeNextJobPick } from "@/lib/compute/next-job-pick";
import { FeatureLockBadge, useFeatureLock } from "./feature-lock";
import { uploadToAppStorage } from "@/lib/storage/app-upload";
import { cancelMcpJob } from "./cancel-mcp-job";
import { ScriptTranslationBox } from "./inspector/ScriptTranslationBox";
import { KOKORO_LANGUAGES, KOKORO_VOICES } from "./inspector/tts-constants";
import {
	LibraryFileAttachButtons,
	type LibraryPickedFile,
	type LibrarySourceHint,
} from "./LibraryFilePicker";
import { useMcpJobProgress } from "./use-mcp-job-progress";
import type { McpJobPart } from "@/lib/mcp/job-progress";
import { SEED_MAX, seedFromText } from "@/lib/image/seed";
import { SeedField } from "./SeedField";
import { useGenerateVideoStore } from "../stores/generate-video-store";

const MAX_LINES = 12;

const FRAMES: ReadonlyArray<readonly [string, number, number]> = [
	["16:9", 832, 480],
	["9:16", 480, 832],
	["1:1", 480, 480],
	["4:5", 480, 608],
	["4:3", 640, 480],
	["3:4", 480, 640],
	["3:2", 720, 480],
	["2:3", 480, 720],
	["1.91:1", 832, 432],
	["21:9", 832, 352],
];

type Engine = "kokoro" | "chatterbox";
type Who = "left" | "right";

type Side = {
	prompt: string;
	imageUrl: string;
	imageName: string;
	engine: Engine;
	voice: string;
	refAudioUrl: string;
	refAudioName: string;
};

type Beat = {
	id: string;
	who: Who;
	text: string;
	translation: string;
	motion: string;
	start: "plate" | "previous" | "background";
	shot: "" | "two" | "close";
	backgroundPrompt: string;
	backgroundUrl: string;
	backgroundName: string;
};

function emptySide(): Side {
	return {
		prompt: "",
		imageUrl: "",
		imageName: "",
		engine: "kokoro",
		voice: "af_heart",
		refAudioUrl: "",
		refAudioName: "",
	};
}

function newBeat(who: Who): Beat {
	return {
		id: `${who}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
		who,
		text: "",
		translation: "",
		motion: "",
		start: "plate",
		shot: "",
		backgroundPrompt: "",
		backgroundUrl: "",
		backgroundName: "",
	};
}

async function uploadPicked(
	file: File,
): Promise<{ url: string; name: string }> {
	const uploaded = await uploadToAppStorage({
		blob: file,
		filename: file.name || "upload",
		contentType: file.type || undefined,
	});
	if (!uploaded.url) throw new Error("Upload finished without a link.");
	return { url: uploaded.url, name: file.name || "upload" };
}

function VoiceSelect({
	value,
	onChange,
}: {
	value: string;
	onChange: (voice: string) => void;
}) {
	return (
		<select
			value={value}
			onChange={(e) => onChange(e.target.value)}
			className="w-full text-11px px-2 py-1.5 rounded-lg border border-border bg-background text-text-primary"
		>
			{KOKORO_LANGUAGES.map((lang) => {
				const voices = KOKORO_VOICES.filter((v) => v.language === lang.code);
				if (!voices.length) return null;
				return (
					<optgroup key={lang.code} label={lang.label}>
						{voices.map((voice) => (
							<option key={voice.id} value={voice.id}>
								{voice.name}
							</option>
						))}
					</optgroup>
				);
			})}
		</select>
	);
}

/**
 * The picture a picker holds, beside it: the chosen photo by its name, or,
 * when nothing was chosen and an interview has finished, the still the
 * studio drew from the description, with a button that makes it the photo
 * so the next run starts from the same face or place.
 */
function StillPreview({
	url,
	name,
	drawn,
	wide,
	disabled,
	onUse,
}: {
	url: string;
	name?: string;
	drawn?: string;
	wide?: boolean;
	disabled?: boolean;
	onUse?: () => void;
}) {
	const t = useTranslations("editorPanelsB.streetInterviewPanel");
	const shown = url || drawn || "";
	if (!shown) return null;
	return (
		<div className="flex items-center gap-2 min-w-0">
			<img
				src={shown}
				alt=""
				className={`${wide ? "w-28 h-16" : "w-16 h-16"} shrink-0 rounded-lg border border-border bg-background object-cover`}
			/>
			<div className="min-w-0 space-y-1">
				<p className="text-10px text-text-muted truncate">
					{url ? (name === DRAWN_STILL_NAME ? t("drawnForLast") : name || t("chosenPhoto")) : t("drawnForLast")}
				</p>
				{!url && drawn && onUse ? (
					<button
						type="button"
						disabled={disabled}
						onClick={onUse}
						className="text-10px px-2 py-1 rounded-lg border border-border text-text-primary disabled:opacity-40"
					>
						{t("useAsPhoto")}
					</button>
				) : null}
			</div>
		</div>
	);
}

const DRAWN_STILL_NAME = "Drawn for the last interview";

/** One entry per kind, line and chunk; a piece drawn again takes the first one's place. */
function partKey(part: McpJobPart) {
	if (part.kind === "still") return `still:${part.part ?? ""}`;
	return `${part.kind}:${Number(part.line) || 0}:${Number(part.chunk) || 0}`;
}

/** The stills in the order they are drawn: the two people, the place, the composed scene. */
const STILL_PARTS = ["left", "right", "background", "plate"] as const;
type StillPart = (typeof STILL_PARTS)[number];

/** The stills that have landed, by name: from the parts first, then a finished result. */
function stillsFromParts(parts: McpJobPart[], finished?: Partial<Record<StillPart, string>> | null): Partial<Record<StillPart, string>> {
	const stills: Partial<Record<StillPart, string>> = {};
	for (const part of STILL_PARTS) if (finished?.[part]) stills[part] = finished[part];
	for (const part of parts) {
		if (part.kind === "still" && part.part && (STILL_PARTS as readonly string[]).includes(part.part) && part.url) stills[part.part] = part.url;
	}
	return stills;
}

/** The pieces seen so far plus the new ones; the same array back when nothing changed. */
function mergeParts(prev: McpJobPart[], incoming: McpJobPart[]): McpJobPart[] {
	let next: McpJobPart[] | null = null;
	for (const part of incoming) {
		if (!part?.url || (part.kind !== "voice" && part.kind !== "clip" && part.kind !== "still")) continue;
		if (part.kind === "still" && !(STILL_PARTS as readonly string[]).includes(part.part ?? "")) continue;
		const key = partKey(part);
		const at = (next ?? prev).findIndex((p) => partKey(p) === key);
		if (at >= 0 && (next ?? prev)[at].url === part.url) continue;
		next = next ?? prev.slice();
		if (at >= 0) next[at] = part;
		else next.push(part);
	}
	return next ?? prev;
}

/** The pieces a finished result holds: its stills, its voices and each line's clips by url. */
function partsFromResult(result: {
	stills?: Partial<Record<StillPart, string>>;
	voices?: McpJobPart[];
	lines?: { index: number; clips?: { url?: string; kind?: string; shot?: string; text?: string; durationSec?: number }[] }[];
} | null): McpJobPart[] {
	const parts: McpJobPart[] = [];
	for (const part of STILL_PARTS) {
		const url = result?.stills?.[part];
		if (url) parts.push({ kind: "still", part, url });
	}
	for (const voice of Array.isArray(result?.voices) ? result.voices : []) parts.push(voice);
	for (const line of Array.isArray(result?.lines) ? result.lines : []) {
		(Array.isArray(line.clips) ? line.clips : []).forEach((clip, k) => {
			if (!clip?.url) return;
			parts.push({ kind: "clip", line: Number(line.index) || 0, chunk: k, clipKind: clip.kind, shot: clip.shot, text: clip.text || "", durationSec: clip.durationSec, url: clip.url });
		});
	}
	return parts;
}

/**
 * What has landed so far, in the order it is made: the stills (the two
 * people, the place, the composed scene), then each turn with its clips
 * above its voice and an Add to scene button once the clips are there. The
 * final video, with its own button, follows below.
 */
function GeneratedSoFar({
	parts,
	beats,
	addingLine,
	onAddLine,
}: {
	parts: McpJobPart[];
	beats: Beat[];
	addingLine: number | null;
	onAddLine: (line: number) => void;
}) {
	const t = useTranslations("editorPanelsB.streetInterviewPanel");
	if (!parts.length) return null;
	const stills = parts.filter((part) => part.kind === "still");
	const lines = Array.from(new Set(parts.filter((part) => part.kind !== "still").map((part) => Number(part.line) || 0))).sort((a, b) => a - b);
	return (
		<div className="space-y-2">
			<p className="text-11px font-medium text-text-primary">{t("generatedSoFar")}</p>
			{stills.length ? (
				<div className="rounded-lg border border-border p-2 space-y-1.5">
					<p className="text-10px text-text-muted">{t("stills")}</p>
					<div className="flex flex-wrap gap-2">
						{stills.map((still) => (
							<div key={partKey(still)} className="space-y-0.5">
								<img
									src={still.url}
									alt=""
									className={`${still.part === "left" || still.part === "right" ? "w-16" : "w-28"} h-16 rounded-lg border border-border bg-background object-cover`}
								/>
								<p className="text-10px text-text-muted">{t(`still.${still.part ?? "plate"}` as never)}</p>
							</div>
						))}
					</div>
				</div>
			) : null}
			{lines.map((line) => {
				const beat = beats[line];
				const voices = parts.filter((part) => part.kind === "voice" && Number(part.line) === line).sort((a, b) => (a.chunk ?? 0) - (b.chunk ?? 0));
				const clips = parts.filter((part) => part.kind === "clip" && Number(part.line) === line).sort((a, b) => (a.chunk ?? 0) - (b.chunk ?? 0));
				const who = beat?.who === "right" ? t("right") : t("left");
				return (
					<div key={line} className="rounded-lg border border-border p-2 space-y-1.5">
						<p className="text-10px text-text-muted truncate">
							{t("lineWho", { line: line + 1, who })}
							{beat?.text ? `: ${beat.text}` : ""}
						</p>
						{clips.length ? (
							<div className="flex flex-wrap gap-2">
								{clips.map((clip) => (
									<div key={partKey(clip)} className="space-y-0.5">
										{/* biome-ignore lint/a11y/useMediaCaption: a clip of the line above; the captions file comes with the final video */}
										<video src={clip.url} controls preload="metadata" className="w-44 rounded-lg border border-border bg-background" />
										<p className="text-10px text-text-muted">
											{clip.clipKind === "reaction" ? t("clipKind.reaction") : clip.clipKind === "cutaway" ? t("clipKind.cutaway") : clip.shot === "close" ? t("clipKind.single") : t("clipKind.two")}
											{Number(clip.durationSec) > 0 ? ` · ${Number(clip.durationSec).toFixed(1)} s` : ""}
										</p>
									</div>
								))}
							</div>
						) : null}
						{voices.map((voice) => (
							// biome-ignore lint/a11y/useMediaCaption: a spoken line the user wrote; its words sit above the player
							<audio key={partKey(voice)} src={voice.url} controls preload="none" className="w-full h-8" />
						))}
						{clips.length ? (
							<button
								type="button"
								disabled={addingLine != null}
								onClick={() => onAddLine(line)}
								className="text-10px px-2 py-1 rounded-lg border border-border text-text-primary disabled:opacity-50 inline-flex items-center gap-1.5"
							>
								{addingLine === line ? <Loader2 size={10} className="animate-spin" /> : null}
								{t("addToScene")}
							</button>
						) : null}
					</div>
				);
			})}
		</div>
	);
}

/** The whole form, as a saved interview keeps it and as a redo compares it. */
type Setup = {
	left: Side;
	right: Side;
	backgroundPrompt: string;
	backgroundUrl: string;
	backgroundName: string;
	frame: string;
	opening: boolean;
	jcut: boolean;
	plateCandidates: number;
	parallel: boolean;
	stillCache: boolean;
	/** The seed box as typed: blank is a new random take. */
	seed: string;
	beats: Beat[];
};

type FinishedResult = {
	durationSec?: number;
	lines?: { index: number; clips?: { url?: string; kind?: string; shot?: string; text?: string; durationSec?: number }[] }[];
	cuts?: { atSec: number; line: number; kind: string }[];
	stills?: { plate?: string; left?: string; right?: string; background?: string };
	redoneLines?: number[];
	voices?: McpJobPart[];
};

/**
 * What the kept clips come from: the finished job, or the saved interview
 * when it was opened. The lines as they were rendered, with their ids, so an
 * edit is compared line by line; the setup, so a changed person or place
 * renders everything again; the lines that have clips to keep.
 */
type Baseline = {
	source: { jobId: string } | { interviewId: string; version: string | null };
	beats: Beat[];
	setup: Setup;
	lines: number[];
};

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function sideFrom(raw: unknown, fallback: Side): Side {
	const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : {};
	return {
		prompt: text(o.prompt),
		imageUrl: text(o.imageUrl),
		imageName: text(o.imageName),
		engine: o.engine === "chatterbox" ? "chatterbox" : "kokoro",
		voice: text(o.voice) || fallback.voice,
		refAudioUrl: text(o.refAudioUrl),
		refAudioName: text(o.refAudioName),
	};
}

/** The lines a saved interview holds, each with an id (a new one when the record has none). */
function beatsFrom(raw: unknown): Beat[] {
	const rows = Array.isArray(raw) ? raw : [];
	const beats: Beat[] = [];
	for (const row of rows) {
		const o = row && typeof row === "object" ? (row as Record<string, unknown>) : {};
		const who: Who = o.who === "right" ? "right" : "left";
		beats.push({
			...newBeat(who),
			...(text(o.id) ? { id: text(o.id) } : {}),
			text: text(o.text),
			translation: text(o.translation),
			motion: text(o.motion),
			start: o.start === "previous" ? "previous" : o.start === "background" ? "background" : "plate",
			shot: o.shot === "two" ? "two" : o.shot === "close" ? "close" : "",
			backgroundPrompt: text(o.backgroundPrompt),
			backgroundUrl: text(o.backgroundUrl),
			backgroundName: text(o.backgroundName),
		});
	}
	return beats.length ? beats : [newBeat("left")];
}

/** A saved interview's form back as the dialog holds it; null when the record kept none. */
function setupFrom(raw: unknown): Setup | null {
	const o = raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
	if (!o || !Array.isArray(o.beats)) return null;
	return {
		left: sideFrom(o.left, emptySide()),
		right: sideFrom(o.right, { ...emptySide(), voice: "am_adam" }),
		backgroundPrompt: text(o.backgroundPrompt),
		backgroundUrl: text(o.backgroundUrl),
		backgroundName: text(o.backgroundName),
		frame: FRAMES.some((row) => row[0] === o.frame) ? String(o.frame) : "16:9",
		opening: o.opening !== false,
		jcut: o.jcut !== false,
		plateCandidates: [1, 2, 3].includes(Number(o.plateCandidates)) ? Number(o.plateCandidates) : 3,
		parallel: o.parallel !== false,
		stillCache: o.stillCache !== false,
		seed: seedFromText(text(o.seed)).wrong ? "" : text(o.seed),
		beats: beatsFrom(o.beats),
	};
}

/** The lines (from 0) whose clips a result keeps by url. */
function linesWithClips(result: FinishedResult | null | undefined): number[] {
	return (Array.isArray(result?.lines) ? result.lines : [])
		.filter((row) => Array.isArray(row?.clips) && row.clips.some((clip) => clip?.url))
		.map((row) => Number(row.index))
		.filter((n) => Number.isFinite(n));
}

/** The lines as the job reads them. */
function beatPayload(beats: Beat[]) {
	return beats.map((beat, index) => ({
		who: beat.who,
		text: beat.text.trim(),
		translation: beat.translation.trim(),
		motion: beat.motion.trim(),
		start: index === 0 ? "plate" : beat.start,
		shot: beat.shot,
		backgroundPrompt: beat.backgroundPrompt.trim(),
		backgroundUrl: beat.backgroundUrl,
	}));
}

function defaultName(beats: Beat[]): string {
	const first = beats.map((beat) => beat.text.trim()).find(Boolean) ?? "";
	if (first) return first.length > 48 ? `${first.slice(0, 48).trimEnd()}…` : first;
	return `Interview ${new Date().toLocaleDateString()}`;
}

function SideFields({
	label,
	side,
	sourceFiles,
	busy,
	drawn,
	onChange,
}: {
	label: string;
	side: Side;
	sourceFiles?: LibrarySourceHint[];
	busy: boolean;
	/** The still the studio drew for this side in the finished interview. */
	drawn?: string;
	onChange: (next: Side) => void;
}) {
	const t = useTranslations("editorPanelsB.streetInterviewPanel");
	const setImage = (url: string, name: string) =>
		onChange({ ...side, imageUrl: url, imageName: name });
	return (
		<div className="space-y-2 min-w-0">
			<p className="text-11px font-medium text-text-primary">{label}</p>
			<textarea
				value={side.prompt}
				onChange={(e) => onChange({ ...side, prompt: e.target.value })}
				rows={3}
				placeholder={t("sidePrompt")}
				className="w-full text-2 px-3 py-2 rounded-lg border border-border bg-background text-text-primary resize-y"
			/>
			<LibraryFileAttachButtons
				title={t("sidePhoto", { side: label })}
				accept={["image"]}
				multiple={false}
				localAccept="image/*"
				embedded
				sourceFiles={sourceFiles}
				pickedUrls={side.imageUrl ? [side.imageUrl] : []}
				disabled={busy}
				onRemove={() => setImage("", "")}
				onLibrary={(files: LibraryPickedFile[]) => {
					const first = files[0];
					if (first?.url) setImage(first.url, first.name);
				}}
				onLocal={async (files) => {
					const file = files[0];
					if (!file) return;
					const uploaded = await uploadPicked(file);
					setImage(uploaded.url, uploaded.name);
				}}
			/>
			<StillPreview
				url={side.imageUrl}
				name={side.imageName}
				drawn={drawn}
				disabled={busy}
				onUse={drawn ? () => setImage(drawn, DRAWN_STILL_NAME) : undefined}
			/>
			<label className="block space-y-1">
				<span className="text-10px font-medium text-text-secondary">
					{t("voice")}
				</span>
				<select
					value={side.engine}
					onChange={(e) =>
						onChange({
							...side,
							engine: e.target.value === "chatterbox" ? "chatterbox" : "kokoro",
						})
					}
					className="w-full text-11px px-2 py-1.5 rounded-lg border border-border bg-background text-text-primary"
				>
					<option value="kokoro">{t("aiVoice")}</option>
					<option value="chatterbox">{t("voiceClone")}</option>
				</select>
			</label>
			{side.engine === "kokoro" ? (
				// biome-ignore lint/a11y/noLabelWithoutControl: the label wraps VoiceSelect, which renders a native <select>, so it names it implicitly; VoiceSelect takes no id for htmlFor
				<label className="block space-y-1">
					<span className="text-10px font-medium text-text-secondary">
						{t("aiVoice")}
					</span>
					<VoiceSelect
						value={side.voice}
						onChange={(voice) => onChange({ ...side, voice })}
					/>
				</label>
			) : (
				<div className="space-y-1">
					<span className="text-10px font-medium text-text-secondary">
						{t("voiceRecording")}
					</span>
					<LibraryFileAttachButtons
						title={t("voiceRecording")}
						accept={["audio"]}
						multiple={false}
						localAccept="audio/*"
						embedded
						sourceFiles={sourceFiles}
						pickedUrls={side.refAudioUrl ? [side.refAudioUrl] : []}
						disabled={busy}
						onRemove={() =>
							onChange({ ...side, refAudioUrl: "", refAudioName: "" })
						}
						onLibrary={(files) => {
							const first = files[0];
							if (first?.url) {
								onChange({
									...side,
									refAudioUrl: first.url,
									refAudioName: first.name,
								});
							}
						}}
						onLocal={async (files) => {
							const file = files[0];
							if (!file) return;
							const uploaded = await uploadPicked(file);
							onChange({
								...side,
								refAudioUrl: uploaded.url,
								refAudioName: uploaded.name,
							});
						}}
					/>
					<p className="text-10px text-text-muted">
						{t("voiceRecordingHint")}
					</p>
				</div>
			)}
		</div>
	);
}

export function StreetInterviewPanel({
	sourceFiles,
}: {
	sourceFiles?: LibrarySourceHint[];
}) {
	const t = useTranslations("editorPanelsB.streetInterviewPanel");
	const tSeed = useTranslations("generate.image.seed");
	const tVideo = useTranslations("generate.video");
	const comfyLock = useFeatureLock("comfy", "comfy_generation");
	// Where the interview runs (Settings → AI Models → "Where work runs"): this computer's Local AI or
	// the person's Hugging Face run it from this tab (the tool path), the site on its own boxes.
	const route = useWorkRoute("interview", "interview");
	const onSite = route.runner === "site";
	// A run in this tab: its progress line, its video once done, and how to stop it.
	const [tabStatus, setTabStatus] = useState<string | null>(null);
	const [tabVideo, setTabVideo] = useState<{ url: string; durationSec: number } | null>(null);
	const tabAbort = useRef<AbortController | null>(null);
	const [left, setLeft] = useState<Side>(emptySide);
	const [right, setRight] = useState<Side>(() => ({
		...emptySide(),
		voice: "am_adam",
	}));
	const [backgroundPrompt, setBackgroundPrompt] = useState("");
	const [backgroundUrl, setBackgroundUrl] = useState("");
	const [backgroundName, setBackgroundName] = useState("");
	const [frame, setFrame] = useState("16:9");
	const [opening, setOpening] = useState(true);
	const [jcut, setJcut] = useState(true);
	const [plateCandidates, setPlateCandidates] = useState(3);
	const [parallel, setParallel] = useState(true);
	const [stillCache, setStillCache] = useState(true);
	const seedText = useGenerateVideoStore((s) => s.seedText);
	const setSeedText = useGenerateVideoStore((s) => s.setSeedText);
	const { seed: typedSeed, wrong: seedWrong } = seedFromText(seedText);
	const [adding, setAdding] = useState(false);
	const [added, setAdded] = useState<string | null>(null);
	const [beats, setBeats] = useState<Beat[]>(() => [newBeat("left")]);
	const [jobId, setJobId] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);
	const [error, setError] = useState<string | null>(null);
	// Saved interviews: the list, the open one, and its name in the box.
	const [records, setRecords] = useState<SavedInterview[]>([]);
	const [record, setRecord] = useState<SavedInterview | null>(null);
	const [name, setName] = useState("");
	const [saving, setSaving] = useState(false);
	const [saved, setSaved] = useState<string | null>(null);
	const [confirmDelete, setConfirmDelete] = useState(false);
	// The rendered lines an edit is compared with, and the lines marked to draw again anyway.
	const [baseline, setBaseline] = useState<Baseline | null>(null);
	const [redoIds, setRedoIds] = useState<string[]>([]);
	const progress = useMcpJobProgress(jobId, { typicalMs: 20 * 60_000 });
	const busy =
		submitting ||
		(Boolean(jobId) && !progress.job?.done && !progress.job?.failed);

	const loadRecords = useCallback(async () => {
		try {
			const res = await fetch("/api/ai-content/interviews", { credentials: "include" });
			if (!res.ok) return;
			const json = (await res.json()) as { interviews?: SavedInterview[] };
			setRecords(Array.isArray(json.interviews) ? json.interviews : []);
		} catch {
			// The list is a convenience; the form works without it.
		}
	}, []);
	useEffect(() => {
		void loadRecords();
	}, [loadRecords]);

	const addLine = (who: Who) => {
		setBeats((prev) =>
			prev.length >= MAX_LINES ? prev : [...prev, newBeat(who)],
		);
	};

	// A new line right after this one, for an answer or a follow-up in the middle.
	const insertAfter = (index: number, who: Who) => {
		setBeats((prev) => {
			if (prev.length >= MAX_LINES) return prev;
			const next = prev.slice();
			next.splice(index + 1, 0, newBeat(who));
			return next;
		});
	};

	const patchBeat = (id: string, patch: Partial<Beat>) => {
		setBeats((prev) =>
			prev.map((beat) => (beat.id === id ? { ...beat, ...patch } : beat)),
		);
	};

	const currentSetup = (): Setup => ({
		left,
		right,
		backgroundPrompt,
		backgroundUrl,
		backgroundName,
		frame,
		opening,
		jcut,
		plateCandidates,
		parallel,
		stillCache,
		seed: seedText,
		beats,
	});

	const applySetup = (setup: Setup) => {
		setLeft(setup.left);
		setRight(setup.right);
		setBackgroundPrompt(setup.backgroundPrompt);
		setBackgroundUrl(setup.backgroundUrl);
		setBackgroundName(setup.backgroundName);
		setFrame(setup.frame);
		setOpening(setup.opening);
		setJcut(setup.jcut);
		setPlateCandidates(setup.plateCandidates);
		setParallel(setup.parallel);
		setStillCache(setup.stillCache);
		setSeedText(setup.seed);
		setBeats(setup.beats);
	};

	// A saved interview back in the form: its people, place, options and
	// lines, with its stills, voices, clips and video shown below, and its
	// lines as the baseline an edit is compared with.
	const rendering = (row: SavedInterview | null | undefined) =>
		Boolean(row && !row.version && row.lastJobId && (row.jobStatus === "pending" || row.jobStatus === "running"));
	const openRecord = (next: SavedInterview) => {
		if (busy) return;
		const setup = setupFrom(next.setup);
		// A record saved while its run was drawing comes back to that run.
		setTabVideo(null);
		setJobId(rendering(next) ? next.lastJobId : null);
		setError(null);
		setAdded(null);
		setSaved(null);
		setConfirmDelete(false);
		setRedoIds([]);
		adoptedStillsFor.current = null;
		if (setup) applySetup(setup);
		setRecord(next);
		setName(next.name);
		// The record's rendered lines are the baseline; a record whose run is
		// still drawing has none yet (the finish sets it).
		const lines = linesWithClips(next.result as FinishedResult);
		setBaseline(
			setup && lines.length
				? { source: { interviewId: next.id, version: next.version ?? null }, beats: setup.beats, setup, lines }
				: null,
		);
	};

	// The record's current run, or one of its earlier versions, back in the form.
	const openVersion = async (id: string, version: string | null) => {
		if (busy || saving) return;
		setSaving(true);
		setError(null);
		try {
			const res = await fetch(`/api/ai-content/interviews/${id}${version ? `?version=${encodeURIComponent(version)}` : ""}`, { credentials: "include" });
			const json = (await res.json()) as SavedInterview & { error?: string };
			if (!res.ok) throw new Error(json.error || t("errors.openVersion"));
			openRecord(json);
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.openVersion"));
		} finally {
			setSaving(false);
		}
	};

	// An earlier version made the current run again; the one it replaces joins the versions.
	const restoreVersion = async () => {
		if (!record?.version || busy || saving) return;
		setSaving(true);
		setError(null);
		try {
			const res = await fetch(`/api/ai-content/interviews/${record.id}`, {
				method: "PATCH",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ restore: record.version }),
			});
			const json = (await res.json()) as SavedInterview & { error?: string };
			if (!res.ok) throw new Error(json.error || t("errors.restoreVersion"));
			openRecord(json);
			setSaved(t("saved.restored"));
			void loadRecords();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.restoreVersion"));
		} finally {
			setSaving(false);
		}
	};

	const startNew = () => {
		if (busy) return;
		setTabVideo(null);
		setJobId(null);
		setError(null);
		setAdded(null);
		setSaved(null);
		setConfirmDelete(false);
		setRedoIds([]);
		setRecord(null);
		setName("");
		setBaseline(null);
		adoptedStillsFor.current = null;
		applySetup({
			left: emptySide(),
			right: { ...emptySide(), voice: "am_adam" },
			backgroundPrompt: "",
			backgroundUrl: "",
			backgroundName: "",
			frame: "16:9",
			opening: true,
			jcut: true,
			plateCandidates: 3,
			parallel: true,
			stillCache: true,
			seed: "",
			beats: [newBeat("left")],
		});
	};

	/** Whether the runner the route picked takes this interview as asked (no cloned voice, https pictures…). */
	const tabTakes = async (body: Record<string, unknown>): Promise<boolean> => {
		if (route.runner === "huggingface") {
			const { hfStudioTakesInterview } = await import("@/lib/compute/hf-studio");
			return hfStudioTakesInterview(body);
		}
		if (route.runner === "desktop") {
			const { tabRunsInterviewLocally } = await import("@/lib/desktop/comfy/fleet-job");
			return tabRunsInterviewLocally(body);
		}
		return false;
	};

	/** The interview on this computer or the person's Hugging Face, run from this tab (editor_interview). */
	const runInTab = async (body: Record<string, unknown>, failure: string) => {
		const ctl = new AbortController();
		tabAbort.current = ctl;
		setSubmitting(true);
		setError(null);
		setAdded(null);
		setSaved(null);
		setTabVideo(null);
		setTabStatus(t("queued"));
		try {
			const { rawToolResult, runDirectorMcpTool } = await import("@/lib/ai-director/run-mcp-tool");
			const run = await runDirectorMcpTool("editor_interview", body, {
				signal: ctl.signal,
				onProgress: (p) => {
					if (p.message) setTabStatus(p.message);
				},
			});
			if (ctl.signal.aborted) return;
			if (!run.ok) throw new Error(run.summary || failure);
			const raw = rawToolResult(run) as { url?: unknown; durationSec?: unknown } | undefined;
			if (typeof raw?.url !== "string" || !raw.url) throw new Error(t("errors.noVideo"));
			setTabVideo({ url: raw.url, durationSec: Number(raw.durationSec) || 0 });
		} catch (e) {
			if (!ctl.signal.aborted) setError(e instanceof Error ? e.message : failure);
		} finally {
			if (tabAbort.current === ctl) tabAbort.current = null;
			setTabStatus(null);
			setSubmitting(false);
		}
	};

	const startJob = async (body: Record<string, unknown>, failure: string) => {
		if (busy) return;
		// The person's own runner first, when it takes this interview; otherwise the site, as before.
		// A "just the next job" pick of the site is used up here (lib/compute/next-job-pick.ts).
		if (onSite) takeNextJobPick("interview");
		if (!onSite && (await tabTakes(body))) {
			await runInTab(body, failure);
			return;
		}
		if (!comfyLock.guard()) return;
		setTabVideo(null);
		setSubmitting(true);
		setError(null);
		setAdded(null);
		setSaved(null);
		try {
			const res = await fetch("/api/ai-content/interview", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
			const json = (await res.json()) as {
				status?: string;
				jobId?: string;
				url?: string | null;
				error?: string;
			};
			if (!res.ok) throw new Error(json.error || failure);
			if (json.jobId) {
				setJobId(json.jobId);
				void autoSave(json.jobId);
				return;
			}
			if (json.url) return;
			throw new Error(t("errors.noVideo"));
		} catch (e) {
			setError(e instanceof Error ? e.message : failure);
		} finally {
			setSubmitting(false);
		}
	};

	// The interview is saved the moment a run starts, with the form as it
	// renders and the running job, so a reload comes back to the run; the
	// result is saved into the same record when the job finishes.
	const autoSave = async (startedJobId: string) => {
		try {
			const target = record;
			const body = target
				? { jobId: startedJobId, setup: currentSetup() }
				: { name: name.trim() || defaultName(beats), setup: currentSetup(), jobId: startedJobId };
			const res = await fetch(target ? `/api/ai-content/interviews/${target.id}` : "/api/ai-content/interviews", {
				method: target ? "PATCH" : "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
			const json = (await res.json()) as SavedInterview & { error?: string };
			if (!res.ok) throw new Error(json.error || t("errors.save"));
			setRecord(json);
			setName(json.name);
			setSaved(target ? t("saved.intoRun") : t("saved.asRenders"));
			void loadRecords();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.save"));
		}
	};

	const generate = async () => {
		if (seedWrong) {
			setError(tSeed("wrong", { max: String(SEED_MAX) }));
			return;
		}
		const sized = FRAMES.find((row) => row[0] === frame) ?? FRAMES[0];
		await startJob(
			{
				leftPrompt: left.prompt.trim(),
				leftImageUrl: left.imageUrl,
				leftEngine: left.engine,
				leftVoice: left.voice,
				leftRefAudioUrl: left.engine === "chatterbox" ? left.refAudioUrl : "",
				rightPrompt: right.prompt.trim(),
				rightImageUrl: right.imageUrl,
				rightEngine: right.engine,
				rightVoice: right.voice,
				rightRefAudioUrl:
					right.engine === "chatterbox" ? right.refAudioUrl : "",
				backgroundPrompt: backgroundPrompt.trim(),
				backgroundUrl,
				aspectRatio: sized[0],
				width: sized[1],
				height: sized[2],
				openingSec: opening ? 1.5 : 0,
				jcut,
				plateCandidates,
				parallel,
				stillCache,
				...(typedSeed ? { seed: typedSeed } : {}),
				beats: beatPayload(beats),
			},
			t("errors.failed"),
		);
	};

	const cancel = () => {
		if (tabAbort.current) {
			tabAbort.current.abort();
			tabAbort.current = null;
			setTabStatus(null);
			setSubmitting(false);
			return;
		}
		const id = jobId;
		setTabVideo(null);
		setJobId(null);
		setSubmitting(false);
		if (id) void cancelMcpJob(id).catch(() => undefined);
	};

	// What is shown below the form: the running or finished job, or, with no
	// job, the saved interview that was opened.
	const jobDone = Boolean(jobId && progress.job?.done);
	const finishedResult = (
		jobId ? (jobDone ? progress.job?.result : null) : (record?.result ?? null)
	) as FinishedResult | null;
	const videoUrl = tabVideo
		? tabVideo.url
		: jobId
			? jobDone && progress.job?.url
				? progress.job.url
				: null
			: (record?.videoUrl ?? null);
	const captionsUrl = jobId
		? jobDone && progress.job?.captionsUrl
			? progress.job.captionsUrl
			: null
		: (record?.captionsUrl ?? null);
	// The voices and clips that have landed, kept across polls (a Comfy
	// progress line carries none) and completed from the finished result;
	// an opened interview shows the ones it saved.
	const [seenParts, setSeenParts] = useState<McpJobPart[]>([]);
	const snapshotParts = progress.job?.parts;
	const finishedForParts = jobDone ? finishedResult : null;
	const recordResult = record?.result;
	useEffect(() => {
		if (!jobId) {
			setSeenParts(partsFromResult((recordResult ?? null) as Parameters<typeof partsFromResult>[0]));
			return;
		}
		const incoming = [
			...(Array.isArray(snapshotParts) ? snapshotParts : []),
			...partsFromResult(finishedForParts as Parameters<typeof partsFromResult>[0]),
		];
		if (!incoming.length) return;
		setSeenParts((prev) => mergeParts(prev, incoming));
	}, [jobId, recordResult, snapshotParts, finishedForParts]);
	// The stills as they land, for the pickers: the still the studio drew for
	// a side or the place shows beside its picker while the lines still draw.
	const drawnStills = stillsFromParts(seenParts, finishedResult?.stills ?? null);
	// A finished interview hands its drawn stills to the pickers: a side or
	// the place that had no photo now holds the one the studio drew, so the
	// next run, or a redo, starts from the same face or place. Once per job,
	// and never over a photo the user chose. The same moment fixes the
	// baseline: the lines as rendered, so an edit renders only what changed.
	const adoptedStillsFor = useRef<string | null>(null);
	const finishedStills = jobDone ? finishedResult?.stills : undefined;
	useEffect(() => {
		if (!jobId || !jobDone || adoptedStillsFor.current === jobId) return;
		adoptedStillsFor.current = jobId;
		const { left: drawnLeft, right: drawnRight, background: drawnBackground } = finishedStills ?? {};
		if (drawnLeft) setLeft((prev) => (prev.imageUrl ? prev : { ...prev, imageUrl: drawnLeft, imageName: DRAWN_STILL_NAME }));
		if (drawnRight) setRight((prev) => (prev.imageUrl ? prev : { ...prev, imageUrl: drawnRight, imageName: DRAWN_STILL_NAME }));
		if (drawnBackground) {
			setBackgroundUrl((prev) => prev || drawnBackground);
			setBackgroundName((prev) => (backgroundUrl ? prev : DRAWN_STILL_NAME));
		}
		const snapshot = currentSetup();
		setBaseline({
			source: { jobId },
			beats: snapshot.beats,
			lines: linesWithClips(finishedResult),
			setup: {
				...snapshot,
				left: snapshot.left.imageUrl || !drawnLeft ? snapshot.left : { ...snapshot.left, imageUrl: drawnLeft, imageName: DRAWN_STILL_NAME },
				right: snapshot.right.imageUrl || !drawnRight ? snapshot.right : { ...snapshot.right, imageUrl: drawnRight, imageName: DRAWN_STILL_NAME },
				backgroundUrl: snapshot.backgroundUrl || drawnBackground || "",
				backgroundName: snapshot.backgroundUrl ? snapshot.backgroundName : drawnBackground ? DRAWN_STILL_NAME : "",
			},
		});
		setRedoIds([]);
	});
	// The record saved when this run started takes the result in on its own
	// (or notes the failure), once per job.
	const completedFor = useRef<string | null>(null);
	const jobFailed = Boolean(jobId && progress.job?.failed);
	useEffect(() => {
		if (!jobId || !(jobDone || jobFailed) || completedFor.current === jobId) return;
		if (!record || record.version || record.lastJobId !== jobId || record.jobStatus === "done") return;
		completedFor.current = jobId;
		const rendered = baseline && "jobId" in baseline.source && baseline.source.jobId === jobId ? baseline.setup : null;
		void (async () => {
			try {
				const res = await fetch(`/api/ai-content/interviews/${record.id}`, {
					method: "PATCH",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ jobId, ...(rendered ? { setup: rendered } : {}) }),
				});
				const json = (await res.json()) as SavedInterview & { error?: string };
				if (!res.ok) throw new Error(json.error || t("errors.saveFinished"));
				setRecord(json);
				if (jobDone) setSaved(t("saved.intoInterview"));
				void loadRecords();
			} catch (e) {
				setError(e instanceof Error ? e.message : t("errors.saveFinished"));
			}
		})();
	});
	// After a reload, the newest interview still drawing comes back on its own.
	const autoOpened = useRef(false);
	useEffect(() => {
		if (autoOpened.current || !records.length) return;
		autoOpened.current = true;
		if (jobId || record) return;
		const running = records.find((row) => rendering(row));
		if (running) openRecord(running);
	});

	// Which lines of the edited list are still the rendered ones (their clips
	// are kept) and which render: changed words, new lines, lines marked
	// Redo. A changed person, place or frame renders everything.
	const setup = currentSetup();
	const setupChanged = baseline ? interviewSetupChanged(baseline.setup, setup) : false;
	const keep = baseline && !setupChanged ? interviewKeepMap(baseline.beats, beats, { redo: redoIds, withClips: baseline.lines }) : {};
	const keptCount = Object.keys(keep).length;
	const renderCount = beats.length - keptCount;
	const canRenderChanges = Boolean(baseline) && !setupChanged && keptCount > 0 && renderCount > 0;
	const unchanged = Boolean(baseline) && !setupChanged && renderCount === 0;
	const hasKeptClips = (beat: Beat) =>
		Boolean(baseline && !setupChanged && baseline.beats.some((row, index) => row.id === beat.id && baseline.lines.includes(index)));

	// Only the changed lines, with the earlier plate, stills and every kept
	// line's clips: an edit of one line is that line's work and a fresh join.
	const renderChanges = async () => {
		if (!baseline || !canRenderChanges) return;
		await startJob(
			{
				...("jobId" in baseline.source
					? { fromJobId: baseline.source.jobId }
					: { fromInterviewId: baseline.source.interviewId, ...(baseline.source.version ? { fromVersion: baseline.source.version } : {}) }),
				keep,
				beats: beatPayload(beats),
			},
			t("errors.renderChanges"),
		);
	};

	// The finished run into a saved interview: a new one, or the open one
	// updated with this run's result and the form as it was rendered (the
	// baseline, so a reopened interview compares edits with the right lines).
	// A save without a new run only renames.
	const newRun = Boolean(jobId && jobDone && videoUrl);
	const canSave = record
		? record.version
			? newRun
			: (newRun && record.lastJobId !== jobId) || name.trim() !== record.name
		: newRun;
	const saveInterview = async (asNew = false) => {
		if (saving || busy) return;
		const target = asNew ? null : record;
		if (!target && !newRun && !(asNew && record)) return;
		setSaving(true);
		setError(null);
		try {
			const withRun = newRun && (!target || target.lastJobId !== jobId);
			const rendered = baseline && "jobId" in baseline.source && baseline.source.jobId === jobId ? baseline.setup : currentSetup();
			// Save as new with no new run copies the opened run (or version) into a new record.
			const copy = asNew && !newRun && record ? { fromInterviewId: record.id, ...(record.version ? { version: record.version } : {}) } : {};
			const body = {
				name: name.trim() || defaultName(beats),
				...(withRun ? { jobId, setup: rendered } : {}),
				...copy,
			};
			const res = await fetch(target ? `/api/ai-content/interviews/${target.id}` : "/api/ai-content/interviews", {
				method: target ? "PATCH" : "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
			const json = (await res.json()) as SavedInterview & { error?: string };
			if (!res.ok) throw new Error(json.error || t("errors.save"));
			setRecord(json);
			setName(json.name);
			setSaved(target ? t("saved.changes") : t("saved.asNew"));
			void loadRecords();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.save"));
		} finally {
			setSaving(false);
		}
	};

	const deleteRecord = async () => {
		if (!record || saving || busy) return;
		setSaving(true);
		setError(null);
		try {
			const res = await fetch(`/api/ai-content/interviews/${record.id}`, { method: "DELETE", credentials: "include" });
			const json = (await res.json()) as { error?: string };
			if (!res.ok) throw new Error(json.error || t("errors.delete"));
			startNew();
			void loadRecords();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.delete"));
		} finally {
			setSaving(false);
			setConfirmDelete(false);
		}
	};

	// One turn's clips onto the scene, in order, after whatever the timeline
	// already holds, so the interview can be built up a line at a time.
	const [addingLine, setAddingLine] = useState<number | null>(null);
	const addLineToTimeline = async (line: number) => {
		if (addingLine != null) return;
		const clips = seenParts.filter((part) => part.kind === "clip" && Number(part.line) === line).sort((a, b) => (a.chunk ?? 0) - (b.chunk ?? 0));
		if (!clips.length) return;
		setAddingLine(line);
		setError(null);
		try {
			const ops = await import("../services/mcp-editor-ops");
			const state = (await ops.editorState()) as { duration?: number };
			let at = Number(state?.duration) > 0 ? Number(state.duration) : 0;
			for (const clip of clips) {
				const duration = Number(clip.durationSec) > 0 ? Number(clip.durationSec) : 5;
				await ops.editorAddMedia({ kind: "video", src: clip.url, start: at, duration });
				at += duration;
			}
			setAdded(t("lineAdded", { line: line + 1, count: clips.length }));
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.addLine"));
		} finally {
			setAddingLine(null);
		}
	};

	// The video onto the timeline, and its SRT as a captions track: one
	// chunk per cue, timed from the synthesis, so nothing is transcribed again.
	// The plate stands in for the first frame (the empty place) in the library,
	// and a marker sits on every cut so trimming starts from the right places.
	const addToTimeline = async () => {
		if (!videoUrl || adding) return;
		setAdding(true);
		setError(null);
		try {
			const ops = await import("../services/mcp-editor-ops");
			const duration =
				finishedResult && Number(finishedResult.durationSec) > 0
					? Number(finishedResult.durationSec)
					: tabVideo && tabVideo.durationSec > 0
						? tabVideo.durationSec
						: 5;
			const placed = (await ops.editorAddMedia({ kind: "video", src: videoUrl, start: 0, duration })) as {
				mediaId?: string;
			};
			const plate = finishedResult?.stills?.plate;
			if (placed?.mediaId && plate) {
				await ops.editorSetMediaThumbnail({ mediaId: placed.mediaId, url: plate }).catch(() => undefined);
			}
			let markers = 0;
			for (const cut of Array.isArray(finishedResult?.cuts) ? finishedResult.cuts : []) {
				const at = Number(cut.atSec);
				if (!(at > 0)) continue;
				const label =
					cut.line >= 0
						? `Line ${cut.line + 1}${cut.kind === "reaction" ? " reaction" : cut.kind === "place" ? " place" : ""}`
						: "Opening";
				try {
					await ops.editorAddMarker({ op: "add", time: at, label });
					markers += 1;
				} catch {
					// A marker that does not land is not worth failing the import.
				}
			}
			let cues = 0;
			if (captionsUrl) {
				const res = await fetch(captionsUrl, { credentials: "omit" });
				if (res.ok) {
					const { parseSRT } = await import("../stores/project/subtitle-helpers");
					const parsed = parseSRT(await res.text()).subtitles;
					if (parsed.length) {
						await ops.editorAddCaptions({
							words: parsed.map((cue) => ({ text: cue.text, start: cue.startTime, end: cue.endTime })),
							wordsPerChunk: 1,
							wordsPerLine: 12,
							lines: 2,
							animationStyle: "none",
						});
						cues = parsed.length;
					}
				}
			}
			setAdded(
				cues && markers
					? t("added.both", { captions: cues, markers })
					: cues
						? t("added.captions", { count: cues })
						: markers
							? t("added.markers", { count: markers })
							: t("added.plain"),
			);
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.addInterview"));
		} finally {
			setAdding(false);
		}
	};

	return (
		<div className="space-y-4">
			<div className="rounded-lg border border-border p-2 space-y-1.5">
				<div className="flex flex-wrap items-center gap-2">
					<select
						value={record?.id ?? ""}
						disabled={busy}
						onChange={(e) => {
							const next = records.find((row) => row.id === e.target.value);
							if (next) openRecord(next);
							else startNew();
						}}
						className="flex-1 min-w-[12rem] text-11px px-2 py-1.5 rounded-lg border border-border bg-background text-text-primary"
					>
						<option value="">{records.length ? t("openSaved") : t("noSaved")}</option>
						{records.map((row) => (
							<option key={row.id} value={row.id}>
								{row.name}
								{rendering(row) ? t("renderingSuffix") : row.jobStatus === "error" ? t("lastFailedSuffix") : ""}
							</option>
						))}
					</select>
					{record ? (
						<button
							type="button"
							disabled={busy}
							onClick={startNew}
							className="text-10px px-2 py-1 rounded-lg border border-border text-text-primary disabled:opacity-40"
						>
							{t("startNew")}
						</button>
					) : null}
					{record && !confirmDelete ? (
						<button
							type="button"
							disabled={busy || saving}
							onClick={() => setConfirmDelete(true)}
							className="text-10px px-2 py-1 rounded-lg border border-border text-text-muted hover:text-text-primary disabled:opacity-40"
						>
							{t("delete")}
						</button>
					) : null}
					{record && confirmDelete ? (
						<>
							<button
								type="button"
								disabled={saving}
								onClick={() => void deleteRecord()}
								className="text-10px px-2 py-1 rounded-lg border border-red-8 text-red-11 disabled:opacity-40"
							>
								{t("deleteNamed", { name: record.name })}
							</button>
							<button
								type="button"
								onClick={() => setConfirmDelete(false)}
								className="text-10px px-2 py-1 rounded-lg border border-border text-text-primary"
							>
								{t("keepIt")}
							</button>
						</>
					) : null}
				</div>
				{record?.versions.length ? (
					<div className="flex flex-wrap items-center gap-2">
						<select
							value={record.version ?? ""}
							disabled={busy || saving}
							onChange={(e) => void openVersion(record.id, e.target.value || null)}
							className="flex-1 min-w-[12rem] text-11px px-2 py-1.5 rounded-lg border border-border bg-background text-text-primary"
						>
							<option value="">{record.version ? t("currentRun") : t("currentRunSaved", { date: new Date(record.updatedAt).toLocaleString() })}</option>
							{record.versions.map((row) => (
								<option key={row.jobId} value={row.jobId}>
									{t("versionSaved", { date: new Date(row.savedAt).toLocaleString(), count: row.lines })}
									{row.durationSec ? ` · ${row.durationSec.toFixed(1)} s` : ""}
								</option>
							))}
						</select>
						{record.version ? (
							<button
								type="button"
								disabled={busy || saving}
								onClick={() => void restoreVersion()}
								className="text-10px px-2 py-1 rounded-lg border border-border text-text-primary disabled:opacity-40"
							>
								{t("restoreVersion")}
							</button>
						) : null}
					</div>
				) : null}
				<p className="text-10px text-text-muted">
					{record?.version
						? t("hint.version")
						: record && rendering(record) && busy
							? t("hint.drawing", { name: record.name })
							: record
								? t("hint.opened", { name: record.name })
								: t("hint.empty")}
				</p>
			</div>

			<div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
				<SideFields
					label={t("left")}
					side={left}
					sourceFiles={sourceFiles}
					busy={busy}
					drawn={drawnStills.left}
					onChange={(next) => {
						setLeft(next);
						if (next.voice !== left.voice || next.engine !== left.engine) {
							setBeats((prev) =>
								prev.map((beat) =>
									beat.who === "left" ? { ...beat, translation: "" } : beat,
								),
							);
						}
					}}
				/>
				<SideFields
					label={t("right")}
					side={right}
					sourceFiles={sourceFiles}
					busy={busy}
					drawn={drawnStills.right}
					onChange={(next) => {
						setRight(next);
						if (next.voice !== right.voice || next.engine !== right.engine) {
							setBeats((prev) =>
								prev.map((beat) =>
									beat.who === "right" ? { ...beat, translation: "" } : beat,
								),
							);
						}
					}}
				/>
			</div>

			<div className="space-y-2">
				<p className="text-11px font-medium text-text-primary">{t("background")}</p>
				<textarea
					value={backgroundPrompt}
					onChange={(e) => setBackgroundPrompt(e.target.value)}
					rows={2}
					placeholder={t("backgroundPrompt")}
					className="w-full text-2 px-3 py-2 rounded-lg border border-border bg-background text-text-primary resize-y"
				/>
				<LibraryFileAttachButtons
					title={t("backgroundPhoto")}
					accept={["image"]}
					multiple={false}
					localAccept="image/*"
					embedded
					sourceFiles={sourceFiles}
					pickedUrls={backgroundUrl ? [backgroundUrl] : []}
					disabled={busy}
					onRemove={() => {
						setBackgroundUrl("");
						setBackgroundName("");
					}}
					onLibrary={(files) => {
						const first = files[0];
						if (first?.url) {
							setBackgroundUrl(first.url);
							setBackgroundName(first.name);
						}
					}}
					onLocal={async (files) => {
						const file = files[0];
						if (!file) return;
						const uploaded = await uploadPicked(file);
						setBackgroundUrl(uploaded.url);
						setBackgroundName(uploaded.name);
					}}
				/>
				<StillPreview
					url={backgroundUrl}
					name={backgroundName}
					drawn={drawnStills.background}
					wide
					disabled={busy}
					onUse={
						drawnStills.background
							? () => {
									setBackgroundUrl(drawnStills.background ?? "");
									setBackgroundName(DRAWN_STILL_NAME);
								}
							: undefined
					}
				/>
				<label className="block space-y-1">
					<span className="text-10px font-medium text-text-secondary">
						{t("aspectRatio")}
					</span>
					<select
						value={frame}
						onChange={(e) => setFrame(e.target.value)}
						className="w-full text-11px px-2 py-1.5 rounded-lg border border-border bg-background text-text-primary"
					>
						{FRAMES.map(([ratio, width, height]) => (
							<option key={ratio} value={ratio}>
								{ratio} · {width} × {height}
							</option>
						))}
					</select>
				</label>
				<p className="text-10px text-text-muted">
					{t("sizeHint")}
				</p>
			</div>

			<div className="space-y-2">
				<p className="text-11px font-medium text-text-primary">{t("edit")}</p>
				<label className="flex items-center gap-2 text-11px text-text-primary">
					<input
						type="checkbox"
						checked={opening}
						disabled={busy}
						onChange={(e) => setOpening(e.target.checked)}
					/>
					{t("options.opening")}
				</label>
				<label className="flex items-center gap-2 text-11px text-text-primary">
					<input
						type="checkbox"
						checked={jcut}
						disabled={busy}
						onChange={(e) => setJcut(e.target.checked)}
					/>
					{t("options.jcut")}
				</label>
				<label className="flex items-center gap-2 text-11px text-text-primary">
					<input
						type="checkbox"
						checked={parallel}
						disabled={busy}
						onChange={(e) => setParallel(e.target.checked)}
					/>
					{t("options.parallel")}
				</label>
				<label className="flex items-center gap-2 text-11px text-text-primary">
					<input
						type="checkbox"
						checked={stillCache}
						disabled={busy}
						onChange={(e) => setStillCache(e.target.checked)}
					/>
					{t("options.stillCache")}
				</label>
				<label className="block space-y-1">
					<span className="text-10px font-medium text-text-secondary">
						{t("drafts.label")}
					</span>
					<select
						value={String(plateCandidates)}
						disabled={busy}
						onChange={(e) => setPlateCandidates(Number(e.target.value) || 1)}
						className="w-full text-11px px-2 py-1.5 rounded-lg border border-border bg-background text-text-primary"
					>
						<option value="1">{t("drafts.one")}</option>
						<option value="2">{t("drafts.two")}</option>
						<option value="3">{t("drafts.three")}</option>
					</select>
				</label>
				<div className="space-y-1">
					<label htmlFor="interview-seed" className="text-10px font-medium text-text-secondary">
						{tSeed("title")}
					</label>
					<SeedField id="interview-seed" value={seedText} onChange={setSeedText} hint={tVideo("interviewSeedHint")} />
				</div>
				<p className="text-10px text-text-muted">
					{t("captionsHint")}
				</p>
			</div>

			<div className="space-y-2">
				<p className="text-11px font-medium text-text-primary">
					{t("title")}
				</p>
				<p className="text-10px text-text-muted">
					{t("intro")}
				</p>
				{beats.map((beat, index) => {
					const kept = hasKeptClips(beat);
					const marked = redoIds.includes(beat.id);
					const stays = kept && keep[index] !== undefined;
					return (
					<div
						key={beat.id}
						className="rounded-lg border border-border p-2 space-y-2"
					>
						<div className="flex items-center justify-between gap-2">
							<p className="text-11px font-medium text-text-primary">
								{t("lineWho", { line: index + 1, who: beat.who === "right" ? t("right") : t("left") })}
								{baseline && !setupChanged && !busy ? (
									<span className="ml-2 text-10px font-normal text-text-muted">
										{stays ? t("status.kept") : marked ? t("status.redo") : kept ? t("status.changed") : t("status.new")}
									</span>
								) : null}
							</p>
							<div className="flex items-center gap-2">
								{kept ? (
									<button
										type="button"
										disabled={busy}
										onClick={() =>
											setRedoIds((prev) => (prev.includes(beat.id) ? prev.filter((id) => id !== beat.id) : [...prev, beat.id]))
										}
										className="text-10px text-text-muted hover:text-text-primary disabled:opacity-40"
									>
										{marked ? t("keepIt") : t("redo")}
									</button>
								) : null}
								<button
									type="button"
									disabled={busy || beats.length >= MAX_LINES}
									onClick={() => insertAfter(index, "left")}
									className="text-10px text-text-muted hover:text-text-primary disabled:opacity-40 inline-flex items-center gap-0.5"
									title={t("insertLeft")}
								>
									<Plus size={10} />
									{t("left")}
								</button>
								<button
									type="button"
									disabled={busy || beats.length >= MAX_LINES}
									onClick={() => insertAfter(index, "right")}
									className="text-10px text-text-muted hover:text-text-primary disabled:opacity-40 inline-flex items-center gap-0.5"
									title={t("insertRight")}
								>
									<Plus size={10} />
									{t("right")}
								</button>
								<button
									type="button"
									disabled={busy || beats.length === 1}
									onClick={() =>
										setBeats((prev) => prev.filter((row) => row.id !== beat.id))
									}
									className="text-10px text-text-muted hover:text-text-primary disabled:opacity-40 inline-flex items-center gap-1"
								>
									<X size={10} />
									{t("remove")}
								</button>
							</div>
						</div>
						<textarea
							value={beat.text}
							onChange={(e) =>
								patchBeat(beat.id, { text: e.target.value, translation: "" })
							}
							rows={2}
							placeholder={t("linePlaceholder")}
							className="w-full text-2 px-3 py-2 rounded-lg border border-border bg-background text-text-primary resize-y"
						/>
						<ScriptTranslationBox
							script={beat.text}
							voiceId={
								(beat.who === "right" ? right : left).engine === "kokoro"
									? (beat.who === "right" ? right : left).voice
									: ""
							}
							translation={beat.translation}
							onTranslationChange={(next) =>
								patchBeat(beat.id, { translation: next })
							}
						/>
						<textarea
							value={beat.motion}
							onChange={(e) => patchBeat(beat.id, { motion: e.target.value })}
							rows={2}
							placeholder={t("motionPlaceholder")}
							className="w-full text-2 px-3 py-2 rounded-lg border border-border bg-background text-text-primary resize-y"
						/>
						{index > 0 ? (
							<div className="space-y-2">
								<label className="block space-y-1">
									<span className="text-10px font-medium text-text-secondary">
										{t("nextScene")}
									</span>
									<select
										value={beat.start}
										onChange={(e) =>
											patchBeat(beat.id, {
												start:
													e.target.value === "background"
														? "background"
														: e.target.value === "previous"
															? "previous"
															: "plate",
											})
										}
										className="w-full text-11px px-2 py-1.5 rounded-lg border border-border bg-background text-text-primary"
									>
										<option value="plate">{t("start.plate")}</option>
										<option value="previous">{t("start.previous")}</option>
										<option value="background">{t("newBackground")}</option>
									</select>
								</label>
								<label className="block space-y-1">
									<span className="text-10px font-medium text-text-secondary">
										{t("camera")}
									</span>
									<select
										value={beat.shot}
										onChange={(e) =>
											patchBeat(beat.id, {
												shot:
													e.target.value === "two"
														? "two"
														: e.target.value === "close"
															? "close"
															: "",
											})
										}
										className="w-full text-11px px-2 py-1.5 rounded-lg border border-border bg-background text-text-primary"
									>
										<option value="">{t("shot.auto")}</option>
										<option value="two">{t("shot.two")}</option>
										<option value="close">{t("shot.close")}</option>
									</select>
								</label>
								{beat.start === "background" ? (
									<div className="space-y-1">
										<textarea
											value={beat.backgroundPrompt}
											onChange={(e) =>
												patchBeat(beat.id, { backgroundPrompt: e.target.value })
											}
											rows={2}
											placeholder={t("newBackgroundPrompt")}
											className="w-full text-2 px-3 py-2 rounded-lg border border-border bg-background text-text-primary resize-y"
										/>
										<LibraryFileAttachButtons
											title={t("newBackground")}
											accept={["image"]}
											multiple={false}
											localAccept="image/*"
											embedded
											sourceFiles={sourceFiles}
											pickedUrls={
												beat.backgroundUrl ? [beat.backgroundUrl] : []
											}
											disabled={busy}
											onRemove={() =>
												patchBeat(beat.id, {
													backgroundUrl: "",
													backgroundName: "",
												})
											}
											onLibrary={(files) => {
												const first = files[0];
												if (first?.url) {
													patchBeat(beat.id, {
														backgroundUrl: first.url,
														backgroundName: first.name,
													});
												}
											}}
											onLocal={async (files) => {
												const file = files[0];
												if (!file) return;
												const uploaded = await uploadPicked(file);
												patchBeat(beat.id, {
													backgroundUrl: uploaded.url,
													backgroundName: uploaded.name,
												});
											}}
										/>
										<StillPreview
											url={beat.backgroundUrl}
											name={beat.backgroundName}
											wide
										/>
									</div>
								) : null}
							</div>
						) : null}
					</div>
					);
				})}
				<div className="flex gap-2">
					<button
						type="button"
						disabled={busy || beats.length >= MAX_LINES}
						onClick={() => addLine("left")}
						className="text-11px px-2 py-1.5 rounded-lg border border-border text-text-primary disabled:opacity-40 inline-flex items-center gap-1"
					>
						<Plus size={11} />
						{t("left")}
					</button>
					<button
						type="button"
						disabled={busy || beats.length >= MAX_LINES}
						onClick={() => addLine("right")}
						className="text-11px px-2 py-1.5 rounded-lg border border-border text-text-primary disabled:opacity-40 inline-flex items-center gap-1"
					>
						<Plus size={11} />
						{t("right")}
					</button>
				</div>
			</div>

			{error || progress.job?.error ? (
				<p className="text-11px text-red-11">
					{error || progress.job?.error}
				</p>
			) : null}
			{jobId && !videoUrl && !progress.job?.failed ? (
				<p className="text-11px text-text-muted">
					{progress.label || progress.caption || t("queued")}
				</p>
			) : null}
			{tabStatus ? <p className="text-11px text-text-muted">{tabStatus}</p> : null}
			{seenParts.length ? <GeneratedSoFar parts={seenParts} beats={beats} addingLine={addingLine} onAddLine={(line) => void addLineToTimeline(line)} /> : null}
			{videoUrl ? (
				<video
					key={videoUrl}
					src={videoUrl}
					controls
					className="w-full rounded-lg border border-border"
				/>
			) : null}
			{videoUrl ? (
				<div className="flex flex-wrap items-center gap-2">
					<button
						type="button"
						disabled={adding}
						onClick={() => void addToTimeline()}
						className="text-11px px-3 py-1.5 rounded-lg border border-border text-text-primary disabled:opacity-50 inline-flex items-center gap-1.5"
					>
						{adding ? <Loader2 size={12} className="animate-spin" /> : null}
						{captionsUrl ? t("addToSceneWithCaptions") : t("addToScene")}
					</button>
					{captionsUrl ? (
						<a
							href={captionsUrl}
							download
							target="_blank"
							rel="noreferrer"
							className="text-11px text-text-secondary underline"
						>
							{t("captionsLink")}
						</a>
					) : null}
					{added ? <span className="text-10px text-text-muted">{added}</span> : null}
				</div>
			) : null}
			{newRun || record ? (
				<div className="flex flex-wrap items-center gap-2">
					<input
						value={name}
						onChange={(e) => setName(e.target.value)}
						placeholder={defaultName(beats)}
						disabled={saving}
						className="flex-1 min-w-[10rem] text-11px px-2 py-1.5 rounded-lg border border-border bg-background text-text-primary"
					/>
					<button
						type="button"
						disabled={saving || busy || !canSave}
						onClick={() => void saveInterview(false)}
						className="text-11px px-3 py-1.5 rounded-lg border border-border text-text-primary disabled:opacity-50 inline-flex items-center gap-1.5"
					>
						{saving ? <Loader2 size={12} className="animate-spin" /> : null}
						{record ? t("saveChanges") : t("saveInterview")}
					</button>
					{record ? (
						<button
							type="button"
							disabled={saving || busy}
							onClick={() => void saveInterview(true)}
							className="text-11px px-3 py-1.5 rounded-lg border border-border text-text-secondary hover:text-text-primary disabled:opacity-50"
						>
							{t("saveAsNew")}
						</button>
					) : null}
					{saved ? <span className="text-10px text-text-muted">{saved}</span> : null}
				</div>
			) : null}
			{baseline && !busy ? (
				<p className="text-10px text-text-muted">
					{setupChanged
						? t("changes.setup")
						: unchanged
							? t("changes.unchanged")
							: t("changes.summary", { render: renderCount, kept: keptCount })}
				</p>
			) : null}
			<div className="flex justify-end">
				<WorkRunOn kind="interview" machineKind="interview" task="street interviews" disabled={busy} />
			</div>
			<div className="flex flex-wrap gap-2">
				{canRenderChanges ? (
					<button
						type="button"
						disabled={busy}
						onClick={() => void renderChanges()}
						className="text-11px px-3 py-1.5 rounded-lg bg-primary text-primary-foreground disabled:opacity-50 inline-flex items-center gap-1.5"
					>
						{submitting ? <Loader2 size={12} className="animate-spin" /> : null}
						{t("renderChanges")}
						<FeatureLockBadge feature="comfy" bucket="comfy_generation" />
					</button>
				) : null}
				<button
					type="button"
					disabled={busy}
					onClick={() => void generate()}
					className={`text-11px px-3 py-1.5 rounded-lg disabled:opacity-50 inline-flex items-center gap-1.5 ${
						canRenderChanges ? "border border-border text-text-primary" : "bg-primary text-primary-foreground"
					}`}
				>
					{submitting && !canRenderChanges ? <Loader2 size={12} className="animate-spin" /> : null}
					{baseline ? t("generateAgain") : t("generate")}
					{canRenderChanges || !onSite ? null : <FeatureLockBadge feature="comfy" bucket="comfy_generation" />}
				</button>
				{busy && (jobId || tabStatus) ? (
					<button
						type="button"
						onClick={cancel}
						className="text-11px px-3 py-1.5 rounded-lg border border-border text-text-primary"
					>
						{t("cancel")}
					</button>
				) : null}
			</div>
		</div>
	);
}
