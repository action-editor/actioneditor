"use client";

import { AlertTriangle, Check, Loader2 } from "lucide-react";
import type React from "react";
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { useLocale, useTranslations } from "use-intl";
import {
	BUILTIN_AI_ID,
	getDirectorModelChoice,
	setDirectorModelChoice,
	subscribeDirectorChoice,
} from "@/lib/ai-director/model-choice";
import { ownModelUses, withChoice, withoutModel } from "@/lib/browser-ai/browser-ai-preference";
import { onModelFilesCleared } from "@/lib/browser-ai/model-storage";
import type { FoundModel, OwnModelDevice, OwnModelProblem } from "@/lib/browser-ai/own-model-check";
import type { OwnModelFailure, OwnModelRun } from "@/lib/browser-ai/own-model-run";
import { claudePlan } from "@/lib/llm/backends/claude-plan-backend";
import {
	directorMinutes,
	getOwnModel,
	OWN_MODEL_JOBS,
	type OwnModel,
	type OwnModelJob,
	ownContextSize,
	ownParameterCount,
	saveOwnModel,
	withOwnModelJob,
} from "@/lib/llm/backends/own-models";
import { OWN_MODEL_SCOPE } from "@/lib/llm/backends/task-model-registry";
import { toast } from "../../stores/notification-store";
import { useSettingsStore } from "../../stores/settings-store";
import { useBrowserAiText } from "./browser-ai-text";
import { useBrowserAi } from "./useBrowserAi";
import { useOwnModels } from "./useOwnModels";

/**
 * Settings → AI Models → "Your own models": add a GGUF model from a Hugging
 * Face page, a direct link or a file, and see which jobs it is good for.
 *
 * What is pasted or chosen is looked at first (lib/browser-ai/own-model-check.ts),
 * then the person starts the download or the copy, and the app's own questions
 * are put to the model (own-model-run.ts, own-model-test.ts). The answers decide
 * which jobs it is offered for. They choose nothing: a job uses the model when
 * the person ticks it here or picks it in a list, also where it did badly.
 *
 * Both modules come with the first use of the card, not with Settings. A run
 * goes on when Settings closes, and a message says how it ended.
 */

type Checker = typeof import("@/lib/browser-ai/own-model-check");
type Runner = typeof import("@/lib/browser-ai/own-model-run");

/** A site that has not answered by then keeps its file to itself. */
const CHECK_LIMIT_MS = 30_000;

const loadChecker = (): Promise<Checker> => import("@/lib/browser-ai/own-model-check");
const loadRunner = (): Promise<Runner> => import("@/lib/browser-ai/own-model-run");

const primaryButton =
	"text-11px rounded-md bg-primary px-2.5 py-1.5 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40 disabled:pointer-events-none";
const plainButton =
	"text-11px font-medium px-2.5 py-1.5 rounded-lg border border-border text-text-secondary hover:text-text-primary hover:border-primary/50 transition-colors disabled:opacity-40 disabled:pointer-events-none";
const field =
	"text-11px rounded-md border border-border bg-background px-2 py-1.5 text-text-primary focus:outline-none focus:border-primary/60 disabled:opacity-60";

interface Problem {
	code: OwnModelProblem;
	/** The link is what is wrong, not a file. */
	link?: boolean;
	label?: string;
	parts?: number;
	limitBytes?: number;
	pages?: string[];
}

/** What stands in the way, or null for a check that was stopped. */
function problemOf(err: unknown, checker: Checker | null): Problem | null {
	if (checker && err instanceof checker.OwnModelError) return { code: err.code, ...err.detail };
	if (err instanceof Error && err.message === "Stopped") return null;
	console.warn("[own-model] the check failed:", err);
	return { code: typeof navigator !== "undefined" && navigator.onLine === false ? "offline" : "blocked" };
}

interface Checked {
	checker: Checker;
	found: FoundModel;
	device: OwnModelDevice;
}

/** For a button that takes the place of the one just pressed. */
const focusWhenShown = (el: HTMLElement | null) => el?.focus();

/** What had the focus inside `el` is gone: it went back to the page, or to the dialog around the card. */
const focusWasLost = (el: HTMLElement | null) => !!el && !!document.activeElement?.contains(el);

const noRun = () => null;
const nothingToHear = () => () => {};

/** The code that runs models and the run it is on, in this tab. */
function useOwnModelRun(): { runner: Runner | null; run: OwnModelRun | null } {
	const [runner, setRunner] = useState<Runner | null>(null);
	useEffect(() => {
		let live = true;
		loadRunner().then(
			(m) => {
				if (live) setRunner(m);
			},
			(err) => console.warn("[own-model] not loaded:", err),
		);
		return () => {
			live = false;
		};
	}, []);
	const run = useSyncExternalStore(runner?.subscribeOwnModelRun ?? nothingToHear, runner?.ownModelRun ?? noRun, noRun);
	return { runner, run };
}

export const OwnModels: React.FC = () => {
	const t = useTranslations("aiModels.ownModels");
	const locale = useLocale();
	const models = useOwnModels();
	const { probe } = useBrowserAi();
	const { runner, run } = useOwnModelRun();
	const [link, setLink] = useState("");
	const [checking, setChecking] = useState(false);
	const [checked, setChecked] = useState<Checked | null>(null);
	const [problem, setProblem] = useState<Problem | null>(null);
	/** How the last run ended, for someone who listens to the page. */
	const [ended, setEnded] = useState("");
	/** The model whose run was started from this card, and not before it was opened. */
	const [startedHere, setStartedHere] = useState<string | null>(null);
	const card = useRef<HTMLElement | null>(null);
	const linkInput = useRef<HTMLInputElement | null>(null);
	const fileInput = useRef<HTMLInputElement | null>(null);
	const check = useRef<AbortController | null>(null);
	const onScreen = useRef(true);
	const linkId = useId();
	const problemId = useId();

	useEffect(() => {
		onScreen.current = true;
		return () => {
			onScreen.current = false;
			check.current?.abort();
		};
	}, []);

	// A phone cannot hold one, and in Claude's artifact Claude answers.
	if (probe?.isMobile || claudePlan()) return null;

	const look = async (link: boolean, find: (checker: Checker, signal: AbortSignal) => Promise<FoundModel>) => {
		check.current?.abort();
		const mine = new AbortController();
		check.current = mine;
		setChecked(null);
		setProblem(null);
		setChecking(true);
		const late = setTimeout(() => {
			mine.abort();
			if (check.current !== mine) return;
			check.current = null;
			setProblem({ code: "blocked", link });
			setChecking(false);
		}, CHECK_LIMIT_MS);
		let checker: Checker | null = null;
		try {
			const [c, r] = await Promise.all([loadChecker(), loadRunner()]);
			checker = c;
			const [found, device] = await Promise.all([find(c, mine.signal), r.ownModelDevice()]);
			if (check.current === mine) setChecked({ checker: c, found, device });
		} catch (err) {
			const wrong = problemOf(err, checker);
			if (check.current === mine) setProblem(wrong && { ...wrong, link });
		} finally {
			clearTimeout(late);
			if (check.current === mine) setChecking(false);
		}
	};
	const checkLink = (address: string) => void look(true, (checker, signal) => checker.findOwnModel(address, { signal }));

	const focusLinkIfLost = () => {
		if (focusWasLost(card.current)) linkInput.current?.focus({ preventScroll: true });
	};

	const start = async (model: OwnModel, files: readonly File[] | null) => {
		setStartedHere(model.id);
		setEnded("");
		const end = await (await loadRunner()).runOwnModel(model, { language: locale, files });
		if (end.how === "stopped") {
			// An unfinished download goes from the list, and the pressed Cancel with it.
			requestAnimationFrame(focusLinkIfLost);
			return;
		}
		const count = end.how === "tested" ? OWN_MODEL_JOBS.filter((job) => end.test.jobs[job]).length : 0;
		const said =
			end.how === "failed"
				? t(`failures.${end.failure.code}`, { message: end.failure.message })
				: count > 0
					? t("tested", { count, of: OWN_MODEL_JOBS.length })
					: t("passedNone");
		// The model's row shows it, when there is one to look at.
		if (onScreen.current && getOwnModel(model.id)) setEnded(`${model.label}: ${said}`);
		else if (end.how === "tested") toast.success(model.label, said);
		else toast.error(model.label, said);
	};

	return (
		<section
			ref={card}
			aria-label={t("title")}
			className="rounded-xl border border-border bg-background-secondary/60 p-4"
			data-testid="own-models"
		>
			<h3 className="text-2 font-semibold text-text-primary mb-1">{t("title")}</h3>
			<p className="text-11px text-text-muted mb-3">{t("help")}</p>
			<form
				className="flex flex-wrap items-end gap-2"
				onSubmit={(e) => {
					e.preventDefault();
					if (link.trim()) checkLink(link);
				}}
			>
				<div className="min-w-48 flex-1">
					<label htmlFor={linkId} className="mb-1 block text-10px text-text-muted">
						{t("linkLabel")}
					</label>
					<input
						ref={linkInput}
						id={linkId}
						type="text"
						inputMode="url"
						autoComplete="off"
						spellCheck={false}
						value={link}
						onChange={(e) => setLink(e.target.value)}
						placeholder="https://huggingface.co/…"
						aria-invalid={problem?.link ? true : undefined}
						aria-describedby={problem?.link ? problemId : undefined}
						className={`${field} w-full`}
					/>
				</div>
				{/* Both stay pressable during a check, which another one replaces: a button that is switched off loses the focus. */}
				<button type="submit" disabled={!link.trim()} className={plainButton}>
					{checking ? t("checking") : t("check")}
				</button>
				<span className="py-1.5 text-11px text-text-muted">{t("or")}</span>
				<button type="button" onClick={() => fileInput.current?.click()} className={plainButton}>
					{t("chooseFile")}
				</button>
				<input
					ref={fileInput}
					type="file"
					accept=".gguf"
					multiple
					hidden
					aria-label={t("chooseFile")}
					onChange={(e) => {
						const files = [...(e.target.files ?? [])];
						// The same file can be chosen again.
						e.target.value = "";
						if (files.length > 0) void look(false, (checker) => checker.findOwnFile(files));
					}}
				/>
			</form>

			<div id={problemId} role="status">
				{problem && <ProblemText problem={problem} />}
				<span className="sr-only">{checked ? checked.found.label : ended}</span>
			</div>
			{problem?.pages && problem.pages.length > 0 && (
				<div className="mt-1.5 text-11px text-text-muted">
					<p>{t("problems.noGgufPages")}</p>
					<ul className="mt-1 flex flex-col items-start gap-1">
						{problem.pages.map((page) => (
							<li key={page}>
								<button
									type="button"
									className="text-primary hover:underline break-all text-left"
									onClick={() => {
										setLink(page);
										checkLink(page);
									}}
								>
									{page}
								</button>
							</li>
						))}
					</ul>
				</div>
			)}

			{checked && (
				<FoundCard
					// Another page starts at its own suggested version.
					key={checked.found.versions[checked.found.suggested].url}
					checked={checked}
					taken={models}
					busy={!!run}
					onCancel={() => {
						setChecked(null);
						linkInput.current?.focus();
					}}
					onStart={(model) => {
						const files = checked.found.files;
						setChecked(null);
						setLink("");
						void start(model, files);
					}}
				/>
			)}

			{models.length > 0 && (
				<ul className="mt-3 flex flex-col gap-3">
					{models.map((model) => (
						<OwnModelRow
							key={model.id}
							model={model}
							runner={runner}
							run={run?.id === model.id ? run : null}
							busy={!!run}
							startedHere={startedHere === model.id}
							onStart={() => void start(model, null)}
							onChooseFile={() => fileInput.current?.click()}
							onRemoved={focusLinkIfLost}
							say={setEnded}
						/>
					))}
				</ul>
			)}
		</section>
	);
};

function ProblemText({ problem }: { problem: Problem }) {
	const t = useTranslations("aiModels.ownModels.problems");
	const { bytes } = useBrowserAiText();
	return (
		<p className="mt-2 text-11px leading-relaxed text-amber-12">
			{t(problem.code, { label: problem.label ?? "", parts: problem.parts ?? 0, size: bytes(problem.limitBytes ?? 0) })}
		</p>
	);
}

/** "4B params · 2.5 GB · Q4_K_M · apache-2.0", the page it is from, and whose part it is to follow that license. */
function ModelFacts({ model }: { model: OwnModel }) {
	const t = useTranslations("aiModels");
	const { bytes } = useBrowserAiText();
	const facts = [
		model.billions > 0 ? t("picker.params", { count: ownParameterCount(model.billions) }) : null,
		bytes(model.bytes),
		model.quant,
		model.license || t("ownModels.noLicense"),
	].filter(Boolean);
	return (
		<>
			<p className="text-11px text-text-muted">
				{facts.join(" · ")}
				{model.pageUrl && (
					<>
						{" · "}
						<a href={model.pageUrl} target="_blank" rel="noopener noreferrer" className="text-primary underline underline-offset-2">
							{t("ownModels.seePage")}
						</a>
					</>
				)}
			</p>
			<p className="text-11px text-text-muted">{t("ownModels.licenseYours")}</p>
		</>
	);
}

/** What the check found, before anything is downloaded or copied. */
function FoundCard({
	checked,
	taken,
	busy,
	onStart,
	onCancel,
}: {
	checked: Checked;
	taken: readonly OwnModel[];
	/** Another model is being added or tested. */
	busy: boolean;
	onStart: (model: OwnModel) => void;
	onCancel: () => void;
}) {
	const t = useTranslations("aiModels.ownModels");
	const { bytes } = useBrowserAiText();
	const { checker, found, device } = checked;
	const [at, setAt] = useState(found.suggested);
	const [looking, setLooking] = useState(false);
	const [problem, setProblem] = useState<Problem | null>(null);
	const look = useRef<AbortController | null>(null);
	const versionId = useId();
	const version = found.versions[at];
	useEffect(() => () => look.current?.abort(), []);

	const { model, refused, warnings } = useMemo(() => {
		const labels = taken.filter((m) => m.url !== version.url).map((m) => m.label);
		let refused: Problem | null = null;
		try {
			checker.refuseVersion(version, device);
		} catch (err) {
			refused = problemOf(err, checker);
		}
		return {
			model: checker.toOwnModel(found, version, { now: 0, taken: labels }),
			refused,
			warnings: refused ? [] : checker.warningsFor(found, version, device),
		};
	}, [checker, found, version, device, taken]);

	const add = async () => {
		setLooking(true);
		setProblem(null);
		const mine = new AbortController();
		const { signal } = mine;
		look.current = mine;
		try {
			const sure = await checker.lookInsideVersion(found, version, { signal });
			if (!signal.aborted) onStart({ ...checker.toOwnModel(sure, version, { now: Date.now() }), label: model.label });
		} catch (err) {
			if (signal.aborted) return;
			setProblem(problemOf(err, checker));
			setLooking(false);
		}
	};

	const blocked = refused ?? problem;
	return (
		<div className="mt-3 rounded-lg border border-border bg-background p-3" data-testid="own-model-found">
			<p className="text-2 font-medium text-text-primary break-words">{model.label}</p>
			<ModelFacts model={model} />
			{found.versions.length > 1 && (
				<div className="mt-2 flex items-center gap-2">
					<label htmlFor={versionId} className="text-11px text-text-muted">
						{t("version")}
					</label>
					<select
						id={versionId}
						value={at}
						disabled={looking}
						onChange={(e) => {
							setAt(Number(e.target.value));
							setProblem(null);
						}}
						className={`${field} min-w-0 max-w-full`}
					>
						{found.versions.map((v, i) => (
							<option key={v.url} value={i}>
								{v.quant ?? v.fileName} · {bytes(v.bytes)}
								{i === found.suggested ? " ★" : ""}
							</option>
						))}
					</select>
				</div>
			)}
			{blocked && <ProblemText problem={blocked} />}
			{warnings.length > 0 && (
				<ul className="mt-2 flex flex-col gap-1">
					{warnings.map((w) => (
						<li key={w} className="flex items-start gap-1.5 text-11px leading-relaxed text-amber-12">
							<AlertTriangle size={12} className="mt-0.5 shrink-0 text-amber-11" aria-hidden />
							<span>
								{t(`warnings.${w}`, {
									size: bytes(w === "room" ? version.bytes : checker.memoryFor(found, version)),
									license: found.license ?? "",
									tokens: ownContextSize(found.contextMax),
								})}
							</span>
						</li>
					))}
				</ul>
			)}
			{found.source === "file" && !refused && (
				<p className="mt-2 text-11px leading-relaxed text-text-muted">{t("copyNote", { size: bytes(version.bytes) })}</p>
			)}
			<div className="mt-3 flex flex-wrap items-center gap-2">
				<button type="button" disabled={!!refused || busy || looking} onClick={() => void add()} className={primaryButton}>
					{looking ? t("checking") : found.source === "file" ? t("addAndTest") : t("downloadAndTest", { size: bytes(version.bytes) })}
				</button>
				<button type="button" onClick={onCancel} className={plainButton}>
					{t("cancel")}
				</button>
			</div>
		</div>
	);
}

function OwnModelRow({
	model,
	runner,
	run,
	busy,
	startedHere,
	onStart,
	onChooseFile,
	onRemoved,
	say,
}: {
	model: OwnModel;
	runner: Runner | null;
	/** This model's run. */
	run: OwnModelRun | null;
	/** Some model is being added or tested. */
	busy: boolean;
	startedHere: boolean;
	onStart: () => void;
	onChooseFile: () => void;
	onRemoved: () => void;
	/** Puts a sentence where someone who listens to the page hears it. */
	say: (text: string) => void;
}) {
	const t = useTranslations("aiModels.ownModels");
	const { bytes } = useBrowserAiText();
	const { snapshot } = useBrowserAi();
	const removeAskId = useId();
	const failure: OwnModelFailure | null = run ? null : (runner?.ownModelFailure(model.id) ?? null);
	const running = !!run;
	const [here, setHere] = useState<boolean | null>(null);
	const [removing, setRemoving] = useState<"ask" | "now" | "inUse" | null>(null);
	const removeButton = useRef<HTMLButtonElement | null>(null);
	const row = useRef<HTMLLIElement | null>(null);
	// The pressed button goes away when a run starts, and Cancel goes when it ends: the focus stays with the model.
	const wasRunning = useRef(running && !startedHere);
	useLayoutEffect(() => {
		if (wasRunning.current === running) return;
		wasRunning.current = running;
		// Nobody who scrolled on is taken back here when a run ends.
		if (focusWasLost(row.current)) row.current?.focus({ preventScroll: !running });
	}, [running]);
	const keep = () => {
		flushSync(() => setRemoving(null));
		removeButton.current?.focus();
	};

	useEffect(() => {
		if (!runner || running) return;
		let live = true;
		const look = () =>
			void runner.ownModelIsHere(model).then((is) => {
				if (live) setHere(is);
			});
		look();
		const stop = onModelFilesCleared(look);
		return () => {
			live = false;
			stop();
		};
	}, [runner, running, model]);

	const needsFile = failure?.code === "fileGone" || (runner?.needsItsFile(model, here) ?? false);

	const begin = async () => {
		// "Test again" promises no download, and the file may have gone since this row looked (another tab, the browser).
		if (here && runner && (await runner.ownModelIsHere(model)) === false) {
			setHere(false);
			say(`${model.label}: ${t(runner.needsItsFile(model, false) ? "failures.fileGone" : "notDownloaded")}`);
			return;
		}
		onStart();
	};

	const remove = async () => {
		if (!runner) return;
		// The pressed button goes away with the question.
		row.current?.focus({ preventScroll: true });
		setRemoving("now");
		const wasDirector = getDirectorModelChoice() === model.id;
		if (!(await runner.removeOwnModel(model.id))) {
			setRemoving("inUse");
			return;
		}
		// Whatever used it goes back to the app's own model.
		const { browserAi, setBrowserAi } = useSettingsStore.getState();
		if (browserAi) {
			setBrowserAi(withoutModel(browserAi, model.id, { device: { isMobile: false, ramBudgetBytes: snapshot?.budget?.ramBytes ?? null } }));
		}
		if (wasDirector) setDirectorModelChoice(BUILTIN_AI_ID);
		onRemoved();
	};

	const status = failure && failure.code !== "fileGone"
		? t(`failures.${failure.code}`, { message: failure.message })
		: needsFile
			? t("failures.fileGone")
			: here === false
				? t("notDownloaded")
				: model.test
					? null
					: t("notTested");

	return (
		<li ref={row} tabIndex={-1} className="rounded-lg border border-border bg-background p-3" data-testid={`own-model-${model.id}`}>
			<div className="flex flex-wrap items-start justify-between gap-2">
				<div className="min-w-0">
					<p className="text-2 font-medium text-text-primary break-words">{model.label}</p>
					<ModelFacts model={model} />
				</div>
				{!run && removing !== "ask" && (
					<div className="flex shrink-0 items-center gap-2">
						{needsFile ? (
							<button type="button" disabled={busy} onClick={onChooseFile} className={plainButton}>
								{t("chooseAgain")}
							</button>
						) : (
							<button type="button" disabled={busy || !runner || removing === "now"} onClick={() => void begin()} className={plainButton}>
								{here === false
									? t("downloadAndTest", { size: bytes(model.bytes) })
									: failure
										? t("tryAgain")
										: model.test
											? t("testAgain")
											: t("test")}
							</button>
						)}
						<button
							ref={removeButton}
							type="button"
							disabled={!runner || removing === "now"}
							onClick={() => setRemoving("ask")}
							className={plainButton}
						>
							{removing === "now" ? t("removing") : t("remove")}
						</button>
					</div>
				)}
			</div>

			{removing === "ask" && !run && (
				<div className="mt-2 flex flex-wrap items-center gap-2 text-11px text-text-primary">
					<p id={removeAskId} className="break-words">
						{t("removeAsk", { model: model.label, size: bytes(model.bytes) })}
					</p>
					<button type="button" aria-describedby={removeAskId} onClick={() => void remove()} className={plainButton}>
						{t("remove")}
					</button>
					<button ref={focusWhenShown} type="button" aria-describedby={removeAskId} onClick={keep} className={plainButton}>
						{t("keep")}
					</button>
				</div>
			)}
			{removing === "inUse" && (
				<p role="alert" className="mt-2 text-11px text-amber-12">
					{t("inUse")}
				</p>
			)}

			{run && runner ? (
				<RunProgress run={run} onCancel={runner.cancelOwnModel} />
			) : (
				status && <p className={`mt-2 text-11px leading-relaxed break-words ${failure || needsFile ? "text-amber-12" : "text-text-muted"}`}>{status}</p>
			)}

			{(model.test || here) && <JobRows model={model} disabled={running} />}
		</li>
	);
}

function RunProgress({ run, onCancel }: { run: OwnModelRun; onCancel: () => void }) {
	const t = useTranslations("aiModels.ownModels");
	const { stage } = run;
	const words = (pct: number) => {
		if (run.stopping) return t("stages.stopping");
		if (stage.at === "copy") return t("stages.copy", { pct });
		if (stage.at === "wait") return t("stages.wait");
		if (stage.at === "test") return t("stages.test", { job: t(`jobs.${stage.job}`), step: stage.step, of: stage.of });
		// A download fills all but the last part of the bar; the model is read into memory after it.
		return stage.fresh && stage.pct < 95 ? t("stages.download", { pct }) : t("stages.load");
	};
	const pct = stage.at === "test" ? Math.round((100 * (stage.step - 1)) / stage.of) : stage.at === "wait" ? 0 : stage.pct;
	const text = words(pct);
	return (
		<div className="mt-2">
			{/* Read aloud once a stage, not at every percent. */}
			<p role="status" className="sr-only">
				{words(0)}
			</p>
			<div
				role="progressbar"
				aria-label={text}
				aria-valuemin={0}
				aria-valuemax={100}
				aria-valuenow={pct}
				className="h-1.5 w-full overflow-hidden rounded-full bg-border"
			>
				<div className="h-full rounded-full bg-primary transition-all duration-300" style={{ width: `${pct}%` }} />
			</div>
			<div className="mt-1.5 flex items-center justify-between gap-2">
				<p aria-hidden className="flex min-w-0 items-center gap-1.5 text-11px text-text-secondary">
					<Loader2 size={12} className="shrink-0 animate-spin" />
					{text}
				</p>
				<button type="button" disabled={run.stopping} onClick={onCancel} className={plainButton}>
					{t("cancel")}
				</button>
			</div>
		</div>
	);
}

/** The four jobs: whether the model does each now, and how it did in the test. */
function JobRows({ model, disabled }: { model: OwnModel; disabled: boolean }) {
	const t = useTranslations("aiModels.ownModels");
	const browserAi = useSettingsStore((s) => s.browserAi);
	const director = useSyncExternalStore(subscribeDirectorChoice, getDirectorModelChoice, () => BUILTIN_AI_ID);
	const uses = ownModelUses(model, browserAi, director);
	const { test } = model;
	const passed = OWN_MODEL_JOBS.filter((job) => test?.jobs[job]);
	const boxes = useRef<HTMLDivElement | null>(null);
	const takePassed = () => {
		// The button has done its work and goes.
		flushSync(() => use(passed, true));
		boxes.current?.querySelector<HTMLInputElement>("input:checked")?.focus();
	};
	const minutes = test ? directorMinutes(test) : null;

	const use = (jobs: readonly OwnModelJob[], on: boolean) => {
		// On the list first: a choice counts only for a job the model may do.
		saveOwnModel(jobs.reduce((m, job) => withOwnModelJob(m, job, on), model));
		// Then the Director's, which BrowserAiBoot copies into the preference the others are added to.
		if (jobs.includes("director")) setDirectorModelChoice(on ? model.id : BUILTIN_AI_ID);
		const { browserAi: before, setBrowserAi } = useSettingsStore.getState();
		let pref = before;
		for (const job of jobs) {
			if (job === "director" || !pref) continue;
			const scope = OWN_MODEL_SCOPE[job];
			pref = on ? withChoice(pref, scope, { modelId: model.id, backendId: "wllama" }) : withoutModel(pref, model.id, { scope });
		}
		if (pref && pref !== before) setBrowserAi(pref);
	};

	return (
		<fieldset className="mt-3 min-w-0" disabled={disabled}>
			<legend className="mb-1.5 text-11px font-medium text-text-primary">{t("useFor")}</legend>
			<div ref={boxes} className="flex flex-col gap-0.5">
				{OWN_MODEL_JOBS.map((job) => (
					<label key={job} className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-0.5 text-11px text-text-primary">
						<input
							type="checkbox"
							checked={uses[job]}
							// Under 4,096 tokens no list of the Director's takes it (directorMcpBrowserModelOk).
							disabled={disabled || (job === "director" ? ownContextSize(model.contextMax) < 4096 : !browserAi)}
							onChange={(e) => use([job], e.target.checked)}
						/>
						<span className="min-w-28">{t(`jobs.${job}`)}</span>
						{test &&
							(test.jobs[job] ? (
								<span className="flex items-center gap-1 text-emerald-12">
									<Check size={12} className="text-emerald-11" aria-hidden /> {t("passed")}
								</span>
							) : (
								<span className="text-amber-12">{t(`misses.${test.why[job] ?? "noAnswer"}`)}</span>
							))}
					</label>
				))}
			</div>
			{passed.some((job) => !uses[job]) && (
				<button type="button" disabled={disabled || !browserAi} onClick={takePassed} className={`${plainButton} mt-2.5`}>
					{t("usePassed")}
				</button>
			)}
			{test && passed.length === 0 && <p className="mt-2 text-11px text-text-muted">{t("passedNone")}</p>}
			{minutes && (test?.jobs.director || uses.director) && <p className="mt-2 text-11px text-text-muted">{t("directorMinutes", minutes)}</p>}
		</fieldset>
	);
}
