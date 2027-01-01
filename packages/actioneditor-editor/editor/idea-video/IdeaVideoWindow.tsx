"use client";

/**
 * A plan's idea as a video: its script, pictures, voice, captions and post text, to change and then to make.
 * Nothing here starts by itself. Pictures and clips use the person's own Hugging Face (or GPU machine or
 * Local AI); the voice is made in this browser; the finished video waits in the pipeline's review.
 */
import { Button, Dialog, DialogContent, DialogTitle, Input } from "@actioneditor/ui";
import { ImageIcon, Loader2, Play, Square, X } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import { ResearchRefused } from "@/lib/business/client";
import { drawnIn, hasImage, type IdeaDraft, type Own, LENGTHS, type Length, needsNote, RATIOS, type Ratio, type Shot, tagsIn, workLeft } from "@/lib/business/idea-video";
import { listCaptionPresets } from "@/lib/caption/subtitle-builder";
import { KOKORO_VOICES } from "../inspector/tts-constants";
import { openKeysFor } from "../settings/open-keys";
import { VoiceSelect } from "../VoiceSelect";
import { type IdeaAt, sameIdea, useIdeaVideoStore } from "./idea-video-store";
import { ClipTooShort, NoComputeError, sayLine, type Stage } from "./make-idea-video";
import { type Site, sitesOf, UnreadableFile } from "./own-file";
import { OwnPreview, OwnShot } from "./OwnShot";

const FIELD = "w-full rounded-md border border-border bg-background px-2 py-1.5 text-2 text-text-primary disabled:opacity-60";
const LABEL = "text-1 font-medium text-text-secondary";
const LINK = "text-(--brand-text) underline underline-offset-2";

/** The first voice of the page's language, else the usual English one. */
export const usualVoice = (locale: string): string => (locale === "en" ? "af_heart" : (KOKORO_VOICES.find((v) => v.language === locale)?.id ?? "af_heart"));

/** `hasPhotos`: photos are ticked in the pipeline's Sources, so a photo is offered before a drawn picture. */
export function IdeaVideoWindow({ hasPhotos }: { hasPhotos?: (pipelineId: string) => boolean }) {
	const at = useIdeaVideoStore((s) => s.at);
	const close = useIdeaVideoStore((s) => s.close);
	const t = useTranslations("clientPlans.video");
	if (!at) return null;
	return (
		<Dialog open onOpenChange={(open) => !open && close()}>
			<DialogContent hideCloseButton aria-describedby={undefined} data-idea-video className="top-[4vh] flex max-h-[92vh] w-[94vw] max-w-3xl translate-y-0 flex-col gap-0 overflow-hidden rounded-2xl border-border bg-background-secondary p-0">
				<div className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-5 py-4">
					<div className="min-w-0">
						<DialogTitle className="text-2 font-bold text-text-primary">{t("title")}</DialogTitle>
						<p className="break-words text-1 text-text-secondary">“{at.opening}”</p>
					</div>
					<button type="button" onClick={close} aria-label={t("close")} className="shrink-0 rounded-lg p-1.5 text-text-secondary hover:bg-background-elevated">
						<X size={16} aria-hidden />
					</button>
				</div>
				<Idea key={`${at.plan} ${at.opening}`} at={at} photos={hasPhotos?.(at.pipelineId) ?? false} />
			</DialogContent>
		</Dialog>
	);
}

function Idea({ at, photos }: { at: IdeaAt; photos: boolean }) {
	const t = useTranslations("clientPlans.video");
	const locale = useLocale();
	const videos = useIdeaVideoStore((s) => s.videos[at.plan]);
	const load = useIdeaVideoStore((s) => s.load);
	const write = useIdeaVideoStore((s) => s.write);
	const [failed, setFailed] = useState(false);
	const [writing, setWriting] = useState(false);
	const [problem, setProblem] = useState("");
	const [length, setLength] = useState<Length | null>(null);
	const draft = videos?.drafts[at.opening];
	const wanted = length ?? draft?.length ?? 30;

	useEffect(() => {
		load(at.plan).catch(() => setFailed(true));
	}, [load, at.plan]);

	async function ask() {
		setWriting(true);
		setProblem("");
		try {
			await write(at, locale, wanted);
			setLength(null);
		} catch (err) {
			setProblem(err instanceof ResearchRefused ? (err.key ? t("keyProblem", { problem: err.problem }) : t(err.problem === "idea" ? "ideaGone" : "needKey")) : t("writeFailed"));
		} finally {
			setWriting(false);
		}
	}

	if (!videos) return <p role={failed ? "alert" : "status"} className="px-5 py-6 text-2 text-text-primary">{t(failed ? "loadFailed" : "loading")}</p>;
	const script = (
		<Script at={at} has={Boolean(draft)} length={wanted} onLength={setLength} changed={Boolean(draft && wanted !== draft.length)} canWrite={videos.key !== null} cost={videos.key} writing={writing} problem={problem} onWrite={() => void ask()} />
	);
	return draft ? <Draft at={at} draft={draft} script={script} busy={writing} photos={photos} /> : <div className="overflow-y-auto px-5 py-4">{script}</div>;
}

function Script({ at, has, length, onLength, changed, canWrite, cost, writing, problem, onWrite }: { at: IdeaAt; has: boolean; length: Length; onLength: (length: Length) => void; changed: boolean; canWrite: boolean; cost: "own" | "site" | "free" | null; writing: boolean; problem: string; onWrite: () => void }) {
	const t = useTranslations("clientPlans.video");
	const id = useId();
	const run = useIdeaVideoStore((s) => s.run);
	const making = sameIdea(run, at);
	return (
		<section className="flex flex-col gap-2">
			{has ? null : <p className="text-2 text-text-primary">{t("none")}</p>}
			<div className="flex flex-wrap items-end gap-2">
				<div className="flex flex-col gap-1">
					<label htmlFor={`${id}-length`} className={LABEL}>
						{t("length")}
					</label>
					<select id={`${id}-length`} value={length} disabled={writing || making} onChange={(e) => onLength(Number(e.target.value) as Length)} className={FIELD}>
						{LENGTHS.map((l) => (
							<option key={l} value={l}>
								{t("seconds", { n: l })}
							</option>
						))}
					</select>
				</div>
				<Button size="sm" variant={has && !changed ? "outline" : "default"} disabled={writing || making || !canWrite} onClick={onWrite}>
					{writing ? <Loader2 size={14} aria-hidden className="animate-spin" /> : null}
					{t(has ? "writeAgain" : "write")}
				</Button>
			</div>
			<p className="text-1 text-text-secondary">
				{canWrite ? (
					[t(cost === "own" ? "costOwn" : "costSite"), has ? t("replaces") : ""].filter(Boolean).join(" ")
				) : (
					<>
						{t("needKey")}{" "}
						<button type="button" className={LINK} onClick={() => openKeysFor("anthropic")}>
							{t("openKeys")}
						</button>
					</>
				)}
			</p>
			<p role="status" className="text-1 text-text-secondary empty:hidden">
				{writing ? t("writing") : ""}
			</p>
			{problem ? (
				<p role="alert" className="text-1 text-red-11">
					{problem}
				</p>
			) : null}
		</section>
	);
}

function Draft({ at, draft, script, busy, photos }: { photos: boolean; at: IdeaAt; draft: IdeaDraft; script: ReactNode; busy: boolean }) {
	const t = useTranslations("clientPlans.video");
	const locale = useLocale();
	const id = useId();
	const { edit, picture, make } = useIdeaVideoStore.getState();
	const run = useIdeaVideoStore((s) => s.run);
	const ended = useIdeaVideoStore((s) => s.ended);
	const unsaved = useIdeaVideoStore((s) => s.unsaved);
	const mine = sameIdea(run, at);
	const locked = mine || busy;
	const voice = draft.voice || usualVoice(locale);
	const left = workLeft(draft);
	const note = t(drawnIn(draft.shots) === "all" ? "note.all" : "note.some");
	const set = (part: Partial<IdeaDraft>) => edit(at, (d) => ({ ...d, ...part }));
	const setShot = (i: number, part: Partial<Shot>) => edit(at, (d) => ({ ...d, shots: d.shots.map((s, k) => (k === i ? { ...s, ...part } : s)) }));
	const setPost = (part: Partial<IdeaDraft["post"]>) => edit(at, (d) => ({ ...d, post: { ...d.post, ...part } }));
	const end = sameIdea(ended, at) ? ended : null;
	const [sites, setSites] = useState<Site[] | null>(null);
	const loadSites = useCallback(async () => setSites(await sitesOf(at.pipelineId)), [at.pipelineId]);
	useEffect(() => {
		loadSites().catch((err) => {
			console.warn("[idea-video] websites:", err);
			setSites([]);
		});
	}, [loadSites]);

	return (
		<>
			<div className="flex flex-col gap-6 overflow-y-auto px-5 py-4 text-2 text-text-primary">
				{script}
				<fieldset disabled={locked} className="flex min-w-0 flex-col gap-6">
					<legend className="sr-only">{t("settings")}</legend>
					<div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
						<div className="flex min-w-0 flex-col gap-1">
							<label htmlFor={`${id}-voice`} className={LABEL}>
								{t("voice")}
							</label>
							<VoiceSelect id={`${id}-voice`} value={voice} onChange={(v) => set({ voice: v })} allowNone={false} className={FIELD} />
							<Listen voice={voice} lines={draft.shots.map((s) => s.line).filter(Boolean)} />
						</div>
						<div className="flex flex-col gap-1">
							<label htmlFor={`${id}-ratio`} className={LABEL}>
								{t("shape")}
							</label>
							<select id={`${id}-ratio`} value={draft.ratio} onChange={(e) => set({ ratio: e.target.value as Ratio })} className={FIELD}>
								{RATIOS.map((r) => (
									<option key={r} value={r}>
										{r}
									</option>
								))}
							</select>
						</div>
						<div className="flex flex-col gap-1">
							<label htmlFor={`${id}-captions`} className={LABEL}>
								{t("captions")}
							</label>
							<select id={`${id}-captions`} value={draft.captions} onChange={(e) => set({ captions: e.target.value })} className={FIELD}>
								{listCaptionPresets().map((p) => (
									<option key={p.id} value={p.id}>
										{p.name}
									</option>
								))}
								<option value="">{t("noCaptions")}</option>
							</select>
						</div>
					</div>

					<ol className="flex flex-col gap-3">
						{draft.shots.map((shot, i) => (
							<ShotRow
								// biome-ignore lint/suspicious/noArrayIndexKey: a shot is its place in the video
								key={i}
								n={i + 1}
								shot={shot}
								ratio={draft.ratio}
								voice={voice}
								busy={run && mine && run.shot === i ? run.stage : null}
								idle={run === null}
								failed={end && "error" in end && end.shot === i ? end.error : null}
								onChange={(part) => setShot(i, part)}
								onPicture={() => void picture(at, i)}
								sites={sites}
								onSites={loadSites}
								photos={photos}
							/>
						))}
					</ol>

					<div className="flex flex-col gap-3">
						<h3 className="text-2 font-semibold">{t("post")}</h3>
						<div className="flex flex-col gap-1">
							<label htmlFor={`${id}-title`} className={LABEL}>
								{t("postTitle")}
							</label>
							<Input id={`${id}-title`} value={draft.post.title} maxLength={100} onChange={(e) => setPost({ title: e.target.value })} />
						</div>
						<div className="flex flex-col gap-1">
							<label htmlFor={`${id}-caption`} className={LABEL}>
								{t("caption")}
							</label>
							<textarea id={`${id}-caption`} value={draft.post.caption} maxLength={2200} rows={4} onChange={(e) => setPost({ caption: e.target.value })} className={FIELD} />
						</div>
						{needsNote(draft) ? (
							<p className="text-1 text-text-secondary" data-ai-note>
								{t("noteAbout")} <span className="text-text-primary">{note}</span>
							</p>
						) : null}
						<Tags id={`${id}-tags`} label={t("hashtags")} tags={draft.post.hashtags} onChange={(hashtags) => setPost({ hashtags })} />
						<p className="text-1 text-text-secondary">{t("postAbout")}</p>
					</div>
				</fieldset>
			</div>

			<div className="flex shrink-0 flex-col gap-2 border-t border-border px-5 py-3 text-1 text-text-secondary">
				<p>
					{left.images + left.videos === 0 ? t("allMade") : t("left", { images: left.images, videos: left.videos, gpu: left.gpuMinutes, wait: left.waitMinutes })} {t("label")}
				</p>
				{unsaved ? (
					<p role="alert" className="text-red-11">
						{t("unsaved")}
					</p>
				) : null}
				<div role="status" className="text-text-primary empty:hidden">
					{run && mine && run.shot === undefined ? <Doing stage={run.stage} /> : null}
					{end && "made" in end ? (
						<>
							{t("made")}{" "}
							<a className={LINK} href={`/app/media/editor/${end.made.templateId}`} target="_blank" rel="noopener">
								{t("openTemplate")}
							</a>
						</>
					) : null}
					{run && !mine ? t("busy") : null}
				</div>
				{end && "error" in end && end.shot === undefined ? <Failed error={end.error} /> : null}
				<div className="flex flex-wrap items-center justify-end gap-2">
					{mine ? (
						<Button size="sm" variant="outline" onClick={() => run?.stop.abort()}>
							{t("stop")}
						</Button>
					) : null}
					<Button size="sm" disabled={run !== null || busy} onClick={() => void make(at, voice, note)}>
						{t(end && "error" in end ? "makeAgain" : "make")}
					</Button>
				</div>
			</div>
		</>
	);
}

function ShotRow({ n, shot, ratio, voice, busy, idle, failed, onChange, onPicture, sites, onSites, photos }: { photos: boolean; sites: Site[] | null; onSites: () => Promise<void>; n: number; shot: Shot; ratio: Ratio; voice: string; busy: Stage | null; idle: boolean; failed: unknown; onChange: (part: Partial<Shot>) => void; onPicture: () => void }) {
	const t = useTranslations("clientPlans.video");
	const id = useId();
	const current = hasImage(shot, ratio);
	const [kind, setKind] = useState<"ai" | Own["kind"]>(shot.own?.kind ?? (shot.real ? "photo" : "ai"));
	const { own } = shot;
	const photoFirst = shot.real || photos || (sites?.some((s) => s.pictures.length) ?? false);
	const kinds = (["ai", "photo", "clip"] as const).toSorted((a, b) => (photoFirst ? Number(b === "photo") - Number(a === "photo") : 0));
	return (
		<li className="flex flex-col gap-3 rounded-lg border border-border p-3 sm:flex-row" data-shot={n}>
			<div className="flex w-full shrink-0 flex-col gap-2 sm:w-32">
				{own ? (
					<OwnPreview own={own} ratio={ratio} />
				) : shot.image ? (
					<img src={shot.image.url} alt={shot.prompt} style={{ aspectRatio: ratio.replace(":", "/") }} className={`max-h-56 w-full rounded-md object-cover ${current ? "" : "opacity-50"}`} />
				) : (
					<div aria-hidden className="flex h-24 w-full items-center justify-center rounded-md border border-dashed border-border text-text-muted">
						<ImageIcon size={18} />
					</div>
				)}
				{own ? null : (
					<Button size="sm" variant="outline" disabled={!idle || !shot.prompt} onClick={onPicture} aria-label={t(shot.image ? "pictureAgainOf" : "pictureOf", { n })}>
						{t(shot.image ? "pictureAgain" : "picture")}
					</Button>
				)}
				<div role="status" className="text-1 text-text-secondary empty:hidden">
					{busy ? <Doing stage={busy} /> : !own && shot.image && !current ? t("changed") : null}
				</div>
				{failed ? <Failed error={failed} /> : null}
			</div>
			<div className="flex min-w-0 flex-1 flex-col gap-2">
				<h3 className="text-1 font-semibold text-text-primary">{t("shot", { n })}</h3>
				<label htmlFor={`${id}-line`} className={LABEL}>
					{t("line")}
				</label>
				<textarea id={`${id}-line`} rows={2} maxLength={400} value={shot.line} onChange={(e) => onChange({ line: e.target.value })} className={FIELD} />
				{shot.line ? <Listen voice={voice} lines={[shot.line]} n={n} /> : null}
				<label htmlFor={`${id}-kind`} className={LABEL}>
					{t("own.from")}
				</label>
				<select
					id={`${id}-kind`}
					value={kind}
					onChange={(e) => {
						const next = kinds.find((k) => k === e.target.value) ?? "ai";
						setKind(next);
						if (own && own.kind !== next) onChange({ own: undefined });
					}}
					className={FIELD}
				>
					{kinds.map((k) => (
						<option key={k} value={k}>
							{t(`own.${k}`)}
						</option>
					))}
				</select>
				{shot.real && !own ? <p className="text-1 text-text-primary">{t("own.real")}</p> : null}
				{kind === "ai" ? null : <OwnShot n={n} kind={kind} shot={shot} ratio={ratio} sites={sites} onSites={onSites} onOwn={(next) => onChange({ own: next })} />}
				{own ? null : (
					<>
						<label htmlFor={`${id}-prompt`} className={LABEL}>
							{t("prompt")}
						</label>
						<textarea id={`${id}-prompt`} rows={3} maxLength={800} value={shot.prompt} onChange={(e) => onChange({ prompt: e.target.value })} className={FIELD} />
					</>
				)}
				{own?.kind === "clip" ? null : (
					<>
						<label htmlFor={`${id}-move`} className={LABEL}>
							{t("motion")}
						</label>
						<select id={`${id}-move`} value={shot.move} onChange={(e) => onChange({ move: e.target.value === "ai" ? "ai" : "camera" })} className={FIELD}>
							<option value="camera">{t("moveCamera")}</option>
							<option value="ai">{t("moveAi")}</option>
						</select>
					</>
				)}
				{shot.move === "ai" && own?.kind !== "clip" ? (
					<>
						<label htmlFor={`${id}-motion`} className={LABEL}>
							{t("motionWords")}
						</label>
						<Input id={`${id}-motion`} maxLength={300} value={shot.motion} onChange={(e) => onChange({ motion: e.target.value })} />
					</>
				) : null}
			</div>
		</li>
	);
}

/** Typed as one line; read as tags when the field is left, so a space can be typed. */
function Tags({ id, label, tags, onChange }: { id: string; label: string; tags: string[]; onChange: (tags: string[]) => void }) {
	const shown = tags.map((x) => `#${x}`).join(" ");
	const [typed, setTyped] = useState<string | null>(null);
	return (
		<div className="flex flex-col gap-1">
			<label htmlFor={id} className={LABEL}>
				{label}
			</label>
			<Input
				id={id}
				value={typed ?? shown}
				onChange={(e) => setTyped(e.target.value)}
				onBlur={() => {
					if (typed !== null) onChange(tagsIn(typed));
					setTyped(null);
				}}
			/>
		</div>
	);
}

/** Reads lines aloud, one after another. */
function Listen({ voice, lines, n }: { voice: string; lines: string[]; n?: number }) {
	const t = useTranslations("clientPlans.video");
	const [state, setState] = useState<"idle" | "loading" | "playing" | "failed">("idle");
	const stop = useRef<(() => void) | null>(null);
	useEffect(() => () => stop.current?.(), []);

	async function play() {
		let stopped = false;
		const audio = new Audio();
		stop.current = () => {
			stopped = true;
			audio.pause();
			audio.dispatchEvent(new Event("ended"));
		};
		setState("loading");
		try {
			for (const line of lines) {
				const { blob } = await sayLine(voice, line);
				if (stopped) break;
				const url = URL.createObjectURL(blob);
				audio.src = url;
				setState("playing");
				try {
					await audio.play();
					if (!stopped) await new Promise((done) => audio.addEventListener("ended", done, { once: true }));
				} finally {
					URL.revokeObjectURL(url);
				}
				if (stopped) break;
			}
			setState("idle");
		} catch (err) {
			if (!stopped) console.warn("[idea-video] voice:", err);
			setState(stopped ? "idle" : "failed");
		} finally {
			stop.current = null;
		}
	}
	const on = state === "loading" || state === "playing";
	return (
		<div className="flex flex-wrap items-center gap-2 text-1 text-text-secondary">
			<button type="button" onClick={() => (on ? stop.current?.() : void play())} aria-label={on ? t("stopListening") : n ? t("listenTo", { n }) : t("listenAll")} className="flex items-center gap-1 rounded-md border border-border px-2 py-1 text-text-primary hover:bg-background-elevated">
				{on ? <Square size={12} aria-hidden /> : <Play size={12} aria-hidden />}
				{t(on ? "stopListening" : n ? "listen" : "listenAll")}
			</button>
			<span role="status">{state === "loading" ? t("voiceLoading") : state === "failed" ? t("voiceFailed") : ""}</span>
		</div>
	);
}

function Doing({ stage }: { stage: Stage }) {
	const t = useTranslations("clientPlans.video");
	const machine = useTranslations("generate.image");
	const { step, n = 1, total = 1, detail } = stage;
	return (
		<span className="flex items-start gap-2">
			<Loader2 size={14} aria-hidden className="mt-0.5 shrink-0 animate-spin" />
			<span>
				{t(`steps.${step}`, { n, total })} {stage.machine ? machine(stage.machine.line, { pct: stage.machine.pct ?? 0 }) : (detail ?? "")}
			</span>
		</span>
	);
}

function Failed({ error }: { error: unknown }) {
	const t = useTranslations("clientPlans.video");
	if (error instanceof NoComputeError) {
		return (
			<p role="alert" className="text-1 text-red-11">
				{t("needCompute")}{" "}
				<button type="button" className={LINK} onClick={() => openKeysFor("huggingface")}>
					{t("openKeys")}
				</button>
			</p>
		);
	}
	return (
		<p role="alert" className="text-1 text-red-11">
			{error instanceof ClipTooShort ? t("own.tooShort", { n: error.n }) : error instanceof UnreadableFile ? t("own.unreadable", { name: error.message }) : t("failed", { problem: error instanceof Error ? error.message : String(error) })}
		</p>
	);
}
