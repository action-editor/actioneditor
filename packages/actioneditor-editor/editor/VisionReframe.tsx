"use client";

import { useTranslations } from "use-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { autoSubjectPath, type SubjectPoint, subjectAt } from "@/lib/source/vision/auto-subject";
import { boxOnPath, extendPath, groupStills, type PathPoint, sameSubject } from "@/lib/source/vision/box-motion";
import type { DetailBox, MomentSnapshot, VisionDetailRows } from "@/lib/source/vision/details-shape";
import {
	AUTO_CHOICE,
	CUSTOM_PRESET,
	centreChoice,
	cropAround,
	fitBars,
	fitChoice,
	speakerChoice,
	parseCustomSize,
	REFRAME_PRESETS,
	type ReframeChoice,
	type ReframeSize,
	type ReframeState,
	reframeOptions,
	reframeScale,
	sameShape,
	wholeFrame,
} from "@/lib/source/vision/reframe-options";
import { buildShots, canFollowTalking, cutAt, type SpeakerCut, speakerCuts } from "@/lib/source/vision/speaker-shots";
import { enqueueSourceVision, type VisionAsked, type VisionEnqueueFile } from "./use-source-vision";
import { LOCAL_PROVIDER } from "../services/local-vision";
import { useObjectLabel } from "./use-object-label";
import { useVideoClock } from "./use-video-clock";

/** The presets' names by id, for display (lib keeps the English label). */
const PRESET_NAMES: Record<string, "vertical" | "square" | "portrait" | "landscape" | "classic" | "cinematic"> = {
	"9:16": "vertical",
	"1:1": "square",
	"4:5": "portrait",
	"16:9": "landscape",
	"4:3": "classic",
	"21:9": "cinematic",
};

/** A choice's label in the person's language, by its id (lib builds the English label). */
function useChoiceLabel(): (choice: ReframeChoice) => string {
	const t = useTranslations("editorPanelsB.visionReframe.choices");
	const objectLabel = useObjectLabel();
	return useCallback(
		(choice: ReframeChoice) => {
			const id = choice.id;
			if (id === "auto" || id === "center" || id === "fit" || id === "speaker" || id === "same") return t(id);
			if (id === "all-faces") {
				const count = Number(/(\d+)/.exec(choice.label)?.[1]);
				if (count > 0) return t("allFaces", { count });
			}
			if (id.startsWith("object-") && choice.objectLabel) return t("followObject", { object: objectLabel(choice.objectLabel) });
			if (id.startsWith("face-")) {
				const side = /^Follow (.+)$/.exec(choice.label)?.[1] ?? "";
				if (side === "the person") return t("followPerson");
				if (side === "the person on the left") return t("followLeft");
				if (side === "the person on the right") return t("followRight");
				if (side === "the person in the middle") return t("followMiddle");
				const nth = Number(/^person (\d+) from the left$/.exec(side)?.[1]);
				if (nth > 0) return t("followNth", { n: nth });
			}
			return choice.label;
		},
		[t, objectLabel],
	);
}

/** Where the window goes: a followed subject's path, or the cut between whoever is talking. */
export type ReframeTrack = { path: readonly PathPoint[]; cuts: readonly SpeakerCut[]; auto: readonly SubjectPoint[] };

/** The cut between talking faces, for the rows loaded around the playhead; empty without turns. */
export function useSpeakerCuts(rows: VisionDetailRows, frameWidth: number): SpeakerCut[] {
	return useMemo(() => {
		if (!canFollowTalking(rows.turns, rows.faces) || !(frameWidth > 0)) return [];
		return speakerCuts(buildShots(rows.turns ?? []), groupStills(rows.faces), frameWidth);
	}, [rows.turns, rows.faces, frameWidth]);
}

/** The path and the cut for a choice. */
export function useReframeTrack(choice: ReframeChoice | null, rows: VisionDetailRows, frameWidth: number): ReframeTrack {
	const path = useReframePath(choice, rows);
	const cuts = useSpeakerCuts(rows, frameWidth);
	const auto = useMemo(() => autoSubjectPath(rows, cuts), [rows, cuts]);
	return useMemo(() => ({ path, cuts, auto }), [path, cuts, auto]);
}

/** The path a followed subject takes, growing as pages of rows load around the playhead. */
export function useReframePath(choice: ReframeChoice | null, rows: VisionDetailRows): PathPoint[] {
	const held = useRef<{ key: string; points: PathPoint[] }>({ key: "", points: [] });
	return useMemo(() => {
		if (!choice || choice.mode !== "follow") return [];
		const key = `${choice.id}:${choice.t0}`;
		if (held.current.key !== key) held.current = { key, points: [{ t: choice.t0, box: choice.anchor }] };
		const stills =
			choice.pool === "faces"
				? groupStills(rows.faces)
				: groupStills(rows.objects.filter((row) => row.label === choice.objectLabel));
		held.current.points = extendPath(held.current.points, stills);
		return held.current.points;
	}, [choice, rows]);
}

/** The window for a choice at a time, or null where the whole picture shows with bars. */
export function reframeCropAt(
	choice: ReframeChoice | null,
	track: ReframeTrack,
	frame: ReframeSize,
	target: ReframeSize,
	t: number,
): DetailBox | null {
	if (!choice || choice.mode === "fit") return null;
	if (choice.mode === "auto" || choice.mode === "speaker") {
		// The talking face holds for its shot. A speaker who is only a thumbnail beside a shared screen shows the
		// whole picture. Where the voice has no face on screen, the window goes to whoever is.
		const cut = choice.mode === "speaker" ? cutAt(track.cuts, t) : null;
		if (cut?.box) return cropAround(cut.box, frame, target, true);
		if (cut?.whole) return null;
		// Nothing found near here: the window waits in the middle rather than showing bars.
		const subject = subjectAt(track.auto, t);
		const centre = { x: frame.width / 2, y: frame.height / 2, width: 0, height: 0 };
		return cropAround(subject?.box ?? centre, frame, target, subject?.face ?? false);
	}
	const box = choice.mode === "follow" ? (boxOnPath(track.path, t) ?? choice.anchor) : choice.anchor;
	return cropAround(box, frame, target, choice.face);
}

/** The new resolution as a box on the video, with what falls outside it dimmed. */
export function VisionReframeOverlay({
	video,
	frame,
	reframe,
	track,
}: {
	video: HTMLVideoElement | null;
	frame: ReframeSize | null;
	reframe: ReframeState;
	track: ReframeTrack;
}) {
	const tr = useTranslations("editorPanelsB.visionReframe");
	const t = useVideoClock(video, reframe.on);
	if (!reframe.on || !frame || !(frame.width > 0) || !(frame.height > 0)) return null;
	const same = sameShape(frame, reframe.size);
	const crop = (same ? null : reframeCropAt(reframe.choice, track, frame, reframe.size, t)) ?? wholeFrame(frame);
	return (
		<div aria-hidden="true" className="pointer-events-none absolute inset-0 overflow-hidden">
			<div
				data-reframe-window=""
				className="absolute box-border border-2 border-white"
				style={{
					left: `${(crop.x / frame.width) * 100}%`,
					top: `${(crop.y / frame.height) * 100}%`,
					width: `${(crop.width / frame.width) * 100}%`,
					height: `${(crop.height / frame.height) * 100}%`,
					boxShadow: "0 0 0 9999px var(--overlay-scrim)",
				}}
			>
				<span className="absolute left-0 top-0 whitespace-nowrap bg-white px-1 text-9px leading-3 text-black">
					{reframe.size.width}×{reframe.size.height}
					{!same && crop.width >= frame.width && crop.height >= frame.height ? tr("wholeWithBarsSuffix") : ""}
				</span>
			</div>
		</div>
	);
}

/** The checkbox that turns the box on, off by default, and the size it shows. */
export function VisionReframeControls({
	reframe,
	onChange,
	onEnabled,
	frame,
	canTalk,
}: {
	reframe: ReframeState;
	onChange: (next: ReframeState) => void;
	onEnabled: () => void;
	frame?: ReframeSize | null;
	/** The file knows who is talking, so the window can cut between speakers. */
	canTalk?: boolean;
}) {
	const t = useTranslations("editorPanelsB.visionReframe");
	const choiceLabel = useChoiceLabel();
	const custom = reframe.presetId === CUSTOM_PRESET;
	const mode = reframe.choice?.id ?? AUTO_CHOICE.id;
	const named = ["auto", "speaker", "center", "fit"].includes(mode);
	const setMode = (id: string) => {
		if (id === "auto") onChange({ ...reframe, choice: AUTO_CHOICE });
		else if (!frame) return;
		else if (id === "speaker") onChange({ ...reframe, choice: speakerChoice(frame) });
		else if (id === "center") onChange({ ...reframe, choice: centreChoice(frame) });
		else if (id === "fit") onChange({ ...reframe, choice: fitChoice(frame) });
	};
	return (
		<div className="flex flex-wrap items-center gap-1.5 text-10px text-text-muted" title={t("controlsTitle")}>
			<label className="inline-flex cursor-pointer items-center gap-1 font-medium text-text-secondary">
				<input
					type="checkbox"
					checked={reframe.on}
					onChange={(e) => {
						onChange({ ...reframe, on: e.target.checked });
						if (e.target.checked) onEnabled();
					}}
				/>
				{t("reframe")}
			</label>
			{reframe.on ? (
				<>
					<select
						aria-label={t("resolution")}
						value={reframe.presetId}
						onChange={(e) => {
							const preset = REFRAME_PRESETS.find((p) => p.id === e.target.value);
							onChange({
								...reframe,
								presetId: e.target.value,
								size: preset ? { width: preset.width, height: preset.height } : reframe.size,
							});
						}}
						className="rounded border border-border bg-background px-1 py-0.5 text-10px text-text-primary"
					>
						{REFRAME_PRESETS.map((preset) => (
							<option key={preset.id} value={preset.id}>
								{PRESET_NAMES[preset.id] ? `${preset.id} ${t(`presets.${PRESET_NAMES[preset.id]}`)}` : preset.label} ({preset.width}×{preset.height})
							</option>
						))}
						<option value={CUSTOM_PRESET}>{t("custom")}</option>
					</select>
					{custom ? (
						<CustomSize size={reframe.size} onChange={(size) => onChange({ ...reframe, size })} />
					) : null}
					<select
						aria-label={t("followsLabel")}
						value={named ? mode : "picked"}
						onChange={(e) => setMode(e.target.value)}
						className="rounded border border-border bg-background px-1 py-0.5 text-10px text-text-primary"
					>
						<option value="auto">{t("modeAuto")}</option>
						{canTalk ? <option value="speaker">{t("modeSpeaker")}</option> : null}
						<option value="center">{t("modeCenter")}</option>
						<option value="fit">{t("modeFit")}</option>
						{named ? null : <option value="picked">{reframe.choice ? choiceLabel(reframe.choice) : t("pickedInTab")}</option>}
					</select>
				</>
			) : null}
		</div>
	);
}

function CustomSize({ size, onChange }: { size: ReframeSize; onChange: (size: ReframeSize) => void }) {
	const t = useTranslations("editorPanelsB.visionReframe");
	const field = (side: "width" | "height") => (
		<input
			type="number"
			min={16}
			max={7680}
			aria-label={side === "width" ? t("customWidth") : t("customHeight")}
			defaultValue={size[side]}
			onChange={(e) => {
				const next = parseCustomSize(
					side === "width" ? e.target.value : String(size.width),
					side === "height" ? e.target.value : String(size.height),
				);
				if (next) onChange(next);
			}}
			className="w-14 rounded border border-border bg-background px-1 py-0.5 text-10px text-text-primary"
		/>
	);
	return (
		<span className="inline-flex items-center gap-1">
			{field("width")}×{field("height")}
		</span>
	);
}

/** The picture the output would get, drawn from the playing video. */
function ReframePreview({
	video,
	frame,
	target,
	choice,
	track,
}: {
	video: HTMLVideoElement | null;
	frame: ReframeSize;
	target: ReframeSize;
	choice: ReframeChoice | null;
	track: ReframeTrack;
}) {
	const tr = useTranslations("editorPanelsB.visionReframe");
	const canvasRef = useRef<HTMLCanvasElement | null>(null);
	const t = useVideoClock(video);
	const maxSide = 180;
	const scale = maxSide / Math.max(target.width, target.height);
	const w = Math.max(1, Math.round(target.width * scale));
	const h = Math.max(1, Math.round(target.height * scale));
	useEffect(() => {
		const ctx = canvasRef.current?.getContext("2d");
		if (!ctx || !video || !(video.videoWidth > 0)) return;
		ctx.fillStyle = "#000";
		ctx.fillRect(0, 0, w, h);
		const toSource = video.videoWidth / frame.width;
		const crop = reframeCropAt(choice, track, frame, target, t);
		if (!crop) {
			const fitScale = Math.min(w / video.videoWidth, h / video.videoHeight);
			const dw = video.videoWidth * fitScale;
			const dh = video.videoHeight * fitScale;
			ctx.drawImage(video, (w - dw) / 2, (h - dh) / 2, dw, dh);
			return;
		}
		ctx.drawImage(video, crop.x * toSource, crop.y * toSource, crop.width * toSource, crop.height * toSource, 0, 0, w, h);
	}, [video, frame, target, choice, track, t, w, h]);
	return <canvas ref={canvasRef} width={w} height={h} aria-label={tr("previewLabel")} className="rounded border border-border bg-black" />;
}

function Thumb({ frame, crop }: { frame: ReframeSize; crop: DetailBox }) {
	const width = 36;
	const height = Math.max(8, Math.round((frame.height / frame.width) * width));
	return (
		<svg aria-hidden="true" width={width} height={height} viewBox={`0 0 ${frame.width} ${frame.height}`} className="shrink-0 rounded-sm bg-gray-4">
			<rect x={crop.x} y={crop.y} width={crop.width} height={crop.height} fill="#fff" fillOpacity={0.75} />
		</svg>
	);
}

/** The Reframe tab: what the output would look like, and where the window could sit. */
export function VisionReframePanel({
	video,
	frame,
	source,
	reframe,
	onChange,
	track,
	snapshot,
	rows,
	timeSec,
	speakersStatus,
	speakersFile,
	onSpeakersAsked,
}: {
	video: HTMLVideoElement | null;
	frame: ReframeSize | null;
	source: ReframeSize;
	reframe: ReframeState;
	onChange: (next: ReframeState) => void;
	track: ReframeTrack;
	snapshot: MomentSnapshot;
	rows: VisionDetailRows;
	timeSec: number;
	/** Where the who-is-talking pass stands for this file (none, running, done, failed, skipped). */
	speakersStatus?: string;
	/** The file to find who is talking in; absent where that cannot run (a file on this computer, a guest). */
	speakersFile?: VisionEnqueueFile;
	/** Called once the request is in, so the caller reads the new status. */
	onSpeakersAsked?: () => void;
}) {
	const t = useTranslations("editorPanelsB.visionReframe");
	const choiceLabel = useChoiceLabel();
	const second = Math.floor(timeSec);
	const cutNow = track.cuts.length > 0 ? cutAt(track.cuts, timeSec) : null;
	const talking = track.cuts.length > 0 ? { face: cutNow?.box ?? null, whole: cutNow?.whole === true } : undefined;
	// biome-ignore lint/correctness/useExhaustiveDependencies: choices change by the second, not by each tick of the clock.
	const result = useMemo(
		() =>
			frame
				? reframeOptions({
						frame,
						target: reframe.size,
						t: timeSec,
						faces: snapshot.faces,
						objects: snapshot.objects,
						text: snapshot.text,
						nearFaces: rows.faces,
						nearObjects: rows.objects,
						talking,
						auto: subjectAt(track.auto, timeSec),
					})
				: null,
		[frame, reframe.size, second, rows, track.cuts, track.auto],
	);
	if (!reframe.on) {
		return (
			<div className="space-y-2 text-11px text-text-muted">
				<p>{t("offIntro")}</p>
				<button
					type="button"
					onClick={() => onChange({ ...reframe, on: true })}
					className="rounded-md border border-border px-2 py-0.5 text-11px text-text-secondary hover:text-text-primary"
				>
					{t("turnOn")}
				</button>
			</div>
		);
	}
	if (!frame || !result) return <p className="text-11px text-text-muted">{t("sizeUnknown")}</p>;
	const { crop, upscale } = reframeScale(frame, source, reframe.size);
	const bars = fitBars(frame, reframe.size);
	const same = sameShape(frame, reframe.size);
	// A person's option changes name and place as faces come and go, so a followed
	// person is matched by where the path is now rather than by the option's id.
	const followedBox = reframe.choice?.mode === "follow" ? boxOnPath(track.path, timeSec) : null;
	const isPicked = (option: ReframeChoice) => {
		const now = reframe.choice;
		if (!now) return false;
		if (now.mode !== "follow" || option.mode !== "follow") return now.id === option.id;
		if (now.pool !== option.pool || now.objectLabel !== option.objectLabel) return false;
		return followedBox ? sameSubject(followedBox, option.anchor) : now.id === option.id;
	};
	const pickedHere = result.options.some((option) => isPicked(option.choice));
	return (
		<div className="flex flex-wrap items-start gap-3">
			<ReframePreview video={video} frame={frame} target={reframe.size} choice={same ? null : reframe.choice} track={track} />
			<div className="min-w-48 flex-1 space-y-1.5">
				<p className="text-11px text-text-muted">
					{same
						? t("sameShape", { width: reframe.size.width, height: reframe.size.height })
						: upscale > 1.05
							? t("usesScaled", {
									cropWidth: crop.width,
									cropHeight: crop.height,
									width: reframe.size.width,
									height: reframe.size.height,
									scale: upscale.toFixed(1),
								})
							: t("uses", { cropWidth: crop.width, cropHeight: crop.height, width: reframe.size.width, height: reframe.size.height })}
				</p>
				{result.facesTooWide ? (
					<p className="text-11px text-text-muted">{t("facesTooWide")}</p>
				) : null}
				{same ? null : <FindSpeakers status={speakersStatus} hasCut={track.cuts.length > 0} file={speakersFile} onAsked={onSpeakersAsked} />}
				{reframe.choice?.mode === "follow" && !pickedHere ? (
					<p className="text-11px text-text-muted">{t("notInMoment", { label: choiceLabel(reframe.choice) })}</p>
				) : null}
				<ul className="space-y-1">
					{result.options.map((option) => {
						const picked = isPicked(option.choice);
						const notes = [
							option.choice.mode === "fit" && !same ? t(bars.side === "top and bottom" ? "barsTopBottom" : "barsSides", { percent: Math.round(bars.share * 100) }) : null,
							option.held == null
								? null
								: option.choice.mode === "follow"
									? t("foundOn", { percent: Math.round(option.held * 100) })
									: t("faceInBox", { percent: Math.round(option.held * 100) }),
							option.textCut > 0 ? t("cutsText", { count: option.textCut }) : null,
						].filter(Boolean);
						return (
							<li key={option.choice.id}>
								<button
									type="button"
									aria-pressed={picked}
									onClick={() => onChange({ ...reframe, choice: option.choice })}
									className={`flex w-full items-center gap-2 rounded-md border px-2 py-1 text-left text-11px ${
										picked ? "border-primary bg-primary/10 text-text-primary" : "border-border text-text-secondary hover:text-text-primary"
									}`}
								>
									<Thumb frame={frame} crop={option.crop} />
									<span className="min-w-0">
										<span className="block">{choiceLabel(option.choice)}</span>
										{notes.length ? <span className="block text-10px text-text-muted">{notes.join(" · ")}</span> : null}
									</span>
								</button>
							</li>
						);
					})}
				</ul>
			</div>
		</div>
	);
}

/**
 * The "Find who is talking" press, for one file: the button below calls it, and
 * so does the previewer's "Make this file fully searchable". A file of this
 * computer is read in this tab (services/local-speakers.ts) and the answer
 * says how it went; any other file is a job for a vision box, asked for alone,
 * and the answer is the request's (the file's status says when the pass ends).
 */
export async function askFindSpeakers(
	file: VisionEnqueueFile,
	opts: { onProgress?: (p: { progress: number; message: string }) => void; signal?: AbortSignal } = {},
): Promise<VisionAsked & { local?: { ok: boolean; voices?: number; message?: string } }> {
	if (file.provider === LOCAL_PROVIDER) {
		const { findLocalSpeakers } = await import("../services/local-speakers");
		return { local: await findLocalSpeakers(file.fileId, opts) };
	}
	// A press, like VisionIndexControl's: only the who-is-talking pass, for this file.
	return enqueueSourceVision({ files: [file], speakers: "only" });
}

/** Where the who-is-talking pass stands, and a way to start it. */
function FindSpeakers({
	status = "none",
	hasCut,
	file,
	onAsked,
}: {
	status?: string;
	hasCut: boolean;
	file?: VisionEnqueueFile;
	onAsked?: () => void;
}) {
	const t = useTranslations("editorPanelsB.visionReframe.speakers");
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState<string | null>(null);
	const [progress, setProgress] = useState<string | null>(null);
	const note = "text-11px text-text-muted";
	// A file of this computer, in the Claude artifact (VisionWorkbench passes one only there):
	// who is talking from the sound alone, in this tab (services/local-speakers.ts).
	const local = file?.provider === LOCAL_PROVIDER;
	if (status === "running") return <p className={note}>{local && progress ? progress : t("running")}</p>;
	if (status === "skipped") return <p className={note}>{t("skipped")}</p>;
	if (status === "done") {
		if (local) return <p className={note}>{t("doneLocal")}</p>;
		// The rows near the playhead may have no turns yet, or no voice matched a face.
		return hasCut ? null : <p className={note}>{t("noMatch")}</p>;
	}
	if (!file) return null;
	return (
		<div className="space-y-1">
			<p className={note}>
				{status === "failed" ? `${t("failed")} ` : ""}
				{local ? t("introLocal") : t("intro")}
			</p>
			<button
				type="button"
				disabled={busy}
				onClick={async () => {
					setBusy(true);
					setMessage(null);
					// The press itself is askFindSpeakers above, which "Make this file fully searchable" calls too.
					const out = await askFindSpeakers(file, { onProgress: (p) => setProgress(p.message) });
					if (out.local) {
						setMessage(out.local.ok ? null : `${t("failed")} ${out.local.message ?? ""}`.trim());
						setProgress(null);
					} else setMessage(out.message ?? null);
					setBusy(false);
					onAsked?.();
				}}
				className="rounded-md border border-border px-2 py-0.5 text-11px text-text-secondary hover:text-text-primary disabled:opacity-50"
			>
				{status === "failed" ? t("tryAgain") : t("find")}
			</button>
			{message ? <p className="text-11px text-amber-11">{message}</p> : null}
		</div>
	);
}
