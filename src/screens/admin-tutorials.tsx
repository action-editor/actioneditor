import { useNavigate } from "@tanstack/react-router";
import { type ReactNode, useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { DEFAULT_LEARN_REMOTE } from "@/lib/learn/types";
import { newSetupToken } from "@/lib/setup/ai-studio-link";
import {
	currentStep,
	doneSteps,
	INSTALL_COMMANDS,
	RANDOM_SECRETS,
	siteOriginFrom,
	type Tutorial,
	TUTORIALS,
	type TutorialCheck,
	type TutorialId,
	type TutorialStep,
	tutorialById,
	UPDATE_COMMANDS,
} from "@/lib/setup/tutorials";
import { HELP_CHAT_PATH } from "@/lib/support-chat/widget";
import { isProjectHome } from "@/lib/site/project-home";
import { CARD, CODE, FOCUS, INPUT, LINK, MUTED, PRIMARY, SECONDARY } from "@/src/screens/install-setup";

/**
 * Admin → Tutorials: walkthroughs beside the page they are about
 * (lib/setup/tutorials.ts). The tutorial and its step are in the address
 * (`?tutorial=setup&step=database`), so a reload, a sign-in or another site
 * keeps the place; steps done are kept in this browser. Readable without
 * signing in: someone with no site yet reads the first steps on
 * actioneditor.com/admin and carries on at their own.
 *
 * "Chat with us" is Action Editor's chat, not the site's own: whoever reads
 * this runs the site. HighLevel's script could read the setup token typed on
 * this page, so it never runs here: other installs show actioneditor.com's
 * /help/chat in a frame (another origin), and actioneditor.com itself, where a
 * frame would share its origin, opens it in a window with no way back here (so do narrow screens,
 * which would cut the chat off).
 */

export type AdminSite = { signedIn: boolean; owner: boolean };

const DONE_KEY = "ae-admin-tutorials-done";

function readDone(): Record<string, string[]> {
	try {
		const saved = JSON.parse(localStorage.getItem(DONE_KEY) ?? "{}") as Record<string, unknown>;
		return Object.fromEntries(Object.entries(saved).filter((e): e is [string, string[]] => Array.isArray(e[1])));
	} catch {
		return {};
	}
}

/** The steps marked done in this browser, and whether this is Action Editor's own site. Both known only after the page loads. */
function useTutorialState() {
	const [marked, setMarked] = useState<Record<string, string[]>>({});
	const [actionEditor, setActionEditor] = useState(false);
	useEffect(() => {
		setMarked(readDone());
		setActionEditor(isProjectHome(location.origin));
	}, []);

	function save(next: Record<string, string[]>) {
		setMarked(next);
		try {
			localStorage.setItem(DONE_KEY, JSON.stringify(next));
		} catch {}
	}
	return {
		marked,
		actionEditor,
		mark: (id: TutorialId, step: string) => save({ ...marked, [id]: [...new Set([...(marked[id] ?? []), step])] }),
		restart: (id: TutorialId) => save({ ...marked, [id]: [] }),
	};
}

/** Every label a step's text names, from the messages of the button itself, so the two never differ. */
function useLabels() {
	const t = useTranslations("installSetup");
	const tab = useTranslations("installSetup.admin.tabs");
	return {
		signIn: t("admin.signInButton"),
		checkDatabase: t("db.check"),
		copySql: t("db.copySql"),
		setUpDatabase: t("db.setUp"),
		updateDatabase: t("db.update"),
		checkFiles: t("files.check"),
		copyFiles: t("files.copy"),
		modelFiles: t("modelFiles.title"),
		checkKeys: t("keys.check"),
		needed: t("keys.need.required"),
		added: t("keys.state.set"),
		databaseTab: tab("database"),
		filesTab: tab("files"),
		keysTab: tab("keys"),
		siteTab: tab("site"),
		accessTab: tab("access"),
		paymentsTab: tab("payments"),
	};
}

/** The list of tutorials, each with how far this browser is. */
export function TutorialsSection({ site }: { site: AdminSite }) {
	const t = useTranslations("installSetup.tutorials");
	const navigate = useNavigate();
	const { marked, actionEditor, restart } = useTutorialState();

	return (
		<section className="mt-6" aria-labelledby="admin-tutorials">
			<h2 id="admin-tutorials" className="text-4 font-semibold">
				{t("title")}
			</h2>
			<p className={`mt-1 ${MUTED}`}>{t("hint")}</p>
			<ul className="mt-4 space-y-3">
				{TUTORIALS.filter((x) => site.signedIn || x.id === "setup").map((tutorial) => {
					const done = doneSteps(tutorial, marked[tutorial.id] ?? [], { own: !actionEditor, ...site });
					const total = tutorial.steps.length;
					const finished = done.size === total;
					return (
						<li key={tutorial.id} className={`flex flex-wrap items-center justify-between gap-3 ${CARD}`}>
							<div className="min-w-0 flex-1 basis-64">
								<h3 className="text-3 font-medium text-gray-12">{t(`${tutorial.id}.title`)}</h3>
								<p className={`mt-0.5 ${MUTED}`}>{t(`${tutorial.id}.about`)}</p>
								<p className="mt-1 text-1 text-gray-11">{finished ? t("finished") : t("stepsDone", { done: done.size, total })}</p>
							</div>
							<button
								type="button"
								className={SECONDARY}
								aria-label={t("startLabel", { title: t(`${tutorial.id}.title`) })}
								onClick={() => {
									if (finished) restart(tutorial.id);
									const step = finished ? tutorial.steps[0] : currentStep(tutorial, null, done);
									void navigate({ to: "/admin", search: searchFor(tutorial, step as TutorialStep) });
								}}
							>
								{finished ? t("again") : done.size > 0 ? t("resume") : t("start")}
							</button>
						</li>
					);
				})}
			</ul>
			<HelpChat />
		</section>
	);
}

/** The address of a step: its tab, so the page beside the tutorial is the one it talks about. */
function searchFor(tutorial: Tutorial, step: TutorialStep) {
	return { ...(step.tab ? { tab: step.tab } : {}), tutorial: tutorial.id, step: step.id };
}

/** The open tutorial, beside the page (above it on a narrow screen). */
export function TutorialPanel({ tutorialId, stepId, site }: { tutorialId: TutorialId; stepId?: string; site: AdminSite }) {
	const t = useTranslations("installSetup.tutorials");
	const labels = useLabels();
	const navigate = useNavigate();
	const { marked, actionEditor, mark } = useTutorialState();
	const tutorial = tutorialById(tutorialId) as Tutorial;
	const own = !actionEditor || site.signedIn;
	const done = doneSteps(tutorial, marked[tutorial.id] ?? [], { own, ...site });
	const step = currentStep(tutorial, stepId, done);
	const index = tutorial.steps.indexOf(step);
	const last = index === tutorial.steps.length - 1;
	useOutline(step.target, site.signedIn);

	const go = (to: TutorialStep) => void navigate({ to: "/admin", search: searchFor(tutorial, to) });
	const close = () => void navigate({ to: "/admin", search: { tab: "tutorials" } });

	function next() {
		mark(tutorial.id, step.id);
		if (last) close();
		else go(tutorial.steps[index + 1] as TutorialStep);
	}

	const rich = { b: (c: ReactNode) => <strong className="font-semibold">{c}</strong>, code: (c: ReactNode) => <code className={CODE}>{c}</code> };
	const text = (key: string) => t.rich(`${tutorial.id}.steps.${step.id}.${key}` as never, { ...rich, ...labels } as never) as ReactNode;

	return (
		<aside
			aria-labelledby="tutorial-title"
			className="rounded-lg border border-gray-a5 bg-gray-1 p-4 lg:sticky lg:top-4 lg:max-h-[calc(100vh-2rem)] lg:overflow-y-auto"
		>
			<div className="flex items-start justify-between gap-3">
				<h2 id="tutorial-title" className="text-2 font-medium text-gray-11">
					{t(`${tutorial.id}.title`)}
				</h2>
				<button type="button" className={`text-2 ${LINK}`} onClick={close}>
					{t("close")}
				</button>
			</div>
			<div aria-live="polite">
				<p className="mt-2 text-1 text-gray-11">{t("stepOf", { step: index + 1, total: tutorial.steps.length })}</p>
				<progress className="mt-1 w-full accent-[var(--accent-9)]" aria-label={t("progressLabel")} max={tutorial.steps.length} value={done.size} />
				<h3 className="mt-2 text-4 font-semibold text-gray-12">{text("title")}</h3>
				{tutorial.id === "setup" && !own && !step.beforeSite && <p className="mt-2 text-2 text-amber-11">{t("onYourSite")}</p>}
				{step.tab && !site.signedIn && <p className="mt-2 text-2 text-amber-11">{t("signInFirst")}</p>}
				<ol className="mt-2 list-decimal space-y-2 pl-5 text-2 text-gray-12 marker:text-gray-11">
					{Array.from({ length: step.actions }, (_, i) => (
						<li key={`${step.id}-${i + 1}`}>{text(`do.${i + 1}`)}</li>
					))}
				</ol>
			</div>
			<StepTool key={`${tutorial.id}-${step.id}`} tutorial={tutorial} step={step} />
			{step.check && <StepCheck key={`check-${step.id}`} check={step.check} site={site} />}
			<div className="mt-4 flex flex-wrap items-center gap-2">
				{index > 0 && (
					<button type="button" className={SECONDARY} onClick={() => go(tutorial.steps[index - 1] as TutorialStep)}>
						{t("back")}
					</button>
				)}
				<button type="button" className={PRIMARY} onClick={next}>
					{last ? t("finish") : t("next")}
				</button>
			</div>
			<details className="mt-4 border-t border-gray-a4 pt-3">
				<summary className={`cursor-pointer text-2 text-gray-11 ${FOCUS}`}>{t("allSteps")}</summary>
				<ol className="mt-2 list-decimal space-y-1 pl-5 text-2 marker:text-gray-11">
					{tutorial.steps.map((s) => (
						<li key={s.id}>
							<button type="button" className={`text-left ${LINK}`} aria-current={s.id === step.id ? "step" : undefined} onClick={() => go(s)}>
								{t(`${tutorial.id}.steps.${s.id}.title` as never)}
							</button>
							{done.has(s.id) && <span className="ml-1.5 text-1 text-green-11">{t("done")}</span>}
						</li>
					))}
				</ol>
			</details>
			<HelpChat />
		</aside>
	);
}

const OUTLINE = ["ring-2", "ring-accent-9", "ring-offset-4", "ring-offset-gray-1", "rounded-lg"];

/** Outlines the sections the step is about and brings the first into view. Not again on a sign-in page the section is not on. */
function useOutline(target: string | undefined, signedIn: boolean) {
	// biome-ignore lint/correctness/useExhaustiveDependencies: signing in swaps the page under the same step
	useEffect(() => {
		if (!target) return;
		let sections: Element[] = [];
		let tries = 0;
		// The tab's section may still be loading (Access reads its data first).
		const timer = setInterval(() => {
			const heading = document.getElementById(target)?.closest("section");
			sections = heading ? [heading] : [...document.querySelectorAll(`[data-tutorial="${target}"]`)];
			if (!sections.length && ++tries < 30) return;
			clearInterval(timer);
			for (const s of sections) s.classList.add(...OUTLINE);
			// Only beside the tutorial (lg): on a narrow screen it is above the page, and would scroll away.
			if (matchMedia("(min-width: 64rem)").matches) sections[0]?.scrollIntoView({ block: "nearest" });
		}, 100);
		return () => {
			clearInterval(timer);
			for (const s of sections) s.classList.remove(...OUTLINE);
		};
	}, [target, signedIn]);
}

function CopyButton({ text, label }: { text: string; label?: string }) {
	const t = useTranslations("installSetup.tutorials");
	const [copied, setCopied] = useState(false);
	return (
		<button
			type="button"
			className={`${SECONDARY} shrink-0 !px-2 !py-0.5 !text-1`}
			aria-label={label}
			onClick={() => {
				void navigator.clipboard.writeText(text).then(() => {
					setCopied(true);
					setTimeout(() => setCopied(false), 1500);
				});
			}}
		>
			{copied ? t("copied") : t("copy")}
		</button>
	);
}

function StepTool({ tutorial, step }: { tutorial: Tutorial; step: TutorialStep }) {
	const t = useTranslations("installSetup.tutorials");
	switch (step.tool) {
		case "secrets":
			return <RandomSecrets />;
		case "installCommands":
		case "updateCommands": {
			const commands = step.tool === "installCommands" ? INSTALL_COMMANDS : UPDATE_COMMANDS;
			return (
				<div className="mt-3">
					{/* biome-ignore lint/a11y/noNoninteractiveTabindex: long lines scroll sideways, so the keyboard must reach it */}
					<pre tabIndex={0} className={`overflow-x-auto rounded-md border border-gray-a4 bg-gray-a2 p-3 text-1 text-gray-12 ${FOCUS}`}>
						{commands}
					</pre>
					<div className="mt-2">
						<CopyButton text={commands} />
					</div>
				</div>
			);
		}
		case "siteAddress":
			return <SiteAddress tutorial={tutorial} step={step} />;
		case "appSignIn":
			return (
				<p className="mt-3 text-2">
					<a className={LINK} href={`/login?next=${encodeURIComponent(`/admin?tutorial=${tutorial.id}&step=${step.id}`)}`}>
						{t("signInApp")}
					</a>
				</p>
			);
		default:
			return null;
	}
}

/** Random values for the secrets that are nothing more. Made here, kept nowhere: gone when the step closes. */
function RandomSecrets() {
	const t = useTranslations("installSetup.tutorials");
	const [values, setValues] = useState<string[] | null>(null);
	if (!values) {
		return (
			<button type="button" className={`mt-3 ${SECONDARY}`} onClick={() => setValues(RANDOM_SECRETS.map(() => newSetupToken()))}>
				{t("makeSecrets")}
			</button>
		);
	}
	return (
		<ul className="mt-3 space-y-3">
			{RANDOM_SECRETS.map((name, i) => (
				<li key={name} className="text-2">
					<div className="flex flex-wrap items-center gap-2">
						<code className={CODE}>{name}</code>
						<CopyButton text={name} label={t("copyName", { name })} />
					</div>
					<div className="mt-1 flex items-center gap-2">
						<input
							readOnly
							aria-label={t("valueOf", { name })}
							className={`min-w-0 font-mono !text-1 ${INPUT}`}
							value={values[i]}
							onFocus={(e) => e.currentTarget.select()}
						/>
						<CopyButton text={values[i] as string} label={t("copyValue", { name })} />
					</div>
				</li>
			))}
		</ul>
	);
}

/** Leads to the next step on the reader's own site. */
function SiteAddress({ tutorial, step }: { tutorial: Tutorial; step: TutorialStep }) {
	const t = useTranslations("installSetup.tutorials");
	const id = useId();
	const [address, setAddress] = useState("");
	const origin = siteOriginFrom(address);
	const next = tutorial.steps[tutorial.steps.indexOf(step) + 1];
	return (
		<div className="mt-3">
			<label htmlFor={id} className="block text-2 font-medium text-gray-12">
				{t("siteAddress")}
			</label>
			<input
				id={id}
				className={`mt-1 !text-2 ${INPUT}`}
				placeholder="name.vibepreview.app"
				autoComplete="off"
				spellCheck={false}
				value={address}
				aria-invalid={Boolean(address && !origin)}
				onChange={(e) => setAddress(e.target.value)}
			/>
			{origin && next && (
				<p className="mt-2 text-2">
					<a className={`break-all ${LINK}`} href={`${origin}/admin?tutorial=${tutorial.id}&step=${next.id}`} target="_blank" rel="noreferrer">
						{t("continueOn", { site: new URL(origin).host })}
					</a>
				</p>
			)}
		</div>
	);
}

async function setupGet<T>(path: string): Promise<T> {
	const resp = await fetch(path, { credentials: "same-origin" });
	const data = (await resp.json().catch(() => ({}))) as T & { error?: string };
	if (!resp.ok) throw new Error(data.error ?? `HTTP ${resp.status}`);
	return data;
}

/** Asks the site's own setup routes whether the step is done. */
async function stepDone(check: "database" | "files" | "keys"): Promise<boolean> {
	if (check === "database") {
		const db = await setupGet<{ state: string; upgrades?: { pending: unknown[] } }>("/api/setup/database");
		return db.state === "done" && !db.upgrades?.pending.length;
	}
	if (check === "files") {
		const plans = await Promise.all(["/api/setup/assets", "/api/setup/models"].map((p) => setupGet<{ pending: string[] }>(p)));
		return plans.every((p) => p.pending.length === 0);
	}
	const keys = await setupGet<{ sections: { keys: { name: string; need: string }[] }[]; states?: Record<string, string> }>("/api/setup/keys");
	if (!keys.states) throw new Error("No key states");
	return keys.sections.every((s) => s.keys.every((k) => k.need !== "required" || keys.states?.[k.name] !== "missing"));
}

function StepCheck({ check, site }: { check: TutorialCheck; site: AdminSite }) {
	const t = useTranslations("installSetup.tutorials");
	const [state, setState] = useState<"idle" | "busy" | "done" | "notYet">("idle");
	const [error, setError] = useState("");

	if (check === "signedIn" || check === "owner") {
		const ok = site.signedIn && (check === "signedIn" || site.owner);
		return <p className={`mt-3 text-2 ${ok ? "text-green-11" : "text-gray-11"}`}>{ok ? t(`checks.${check}`) : t("checks.notYet")}</p>;
	}
	const ask = check;
	async function run() {
		setError("");
		setState("busy");
		try {
			setState((await stepDone(ask)) ? "done" : "notYet");
		} catch (e) {
			setState("idle");
			setError(e instanceof Error ? e.message : String(e));
		}
	}
	return (
		<div className="mt-3" aria-live="polite">
			<button type="button" className={SECONDARY} disabled={!site.signedIn || state === "busy"} onClick={run}>
				{state === "busy" ? t("checks.busy") : t("checks.run")}
			</button>
			{state === "done" && <p className="mt-2 text-2 text-green-11">{t(`checks.${check}`)}</p>}
			{state === "notYet" && <p className="mt-2 text-2 text-amber-11">{t("checks.notYet")}</p>}
			{error && (
				<p role="alert" className="mt-2 text-2 text-red-11">
					{error}
				</p>
			)}
		</div>
	);
}

/** HighLevel's chat window with its margin: a narrower frame cuts its left side off. */
const CHAT_MIN_WIDTH = 362;

/** Action Editor's live chat, loaded only once asked for. See the comment at the top for why it is never loaded in this page. */
function HelpChat() {
	const t = useTranslations("installSetup.tutorials.chat");
	const [open, setOpen] = useState(false);
	const box = useRef<HTMLDivElement>(null);
	const src = `${DEFAULT_LEARN_REMOTE}${HELP_CHAT_PATH}`;

	function show() {
		const narrow = (box.current?.clientWidth ?? 0) < CHAT_MIN_WIDTH;
		if (!open && (narrow || isProjectHome(location.origin))) {
			window.open(src, "_blank", "noopener,noreferrer,width=420,height=680");
			return;
		}
		setOpen(!open);
	}

	return (
		<div ref={box} className="mt-4 border-t border-gray-a4 pt-3">
			<p className={MUTED}>{t("hint")}</p>
			<button type="button" className={`mt-2 ${SECONDARY}`} aria-expanded={open} onClick={show}>
				{open ? t("hide") : t("show")}
			</button>
			{open && <iframe title={t("title")} src={src} referrerPolicy="origin" className="mt-3 h-[640px] w-full max-w-[420px] rounded-lg border border-gray-a5 bg-white" />}
		</div>
	);
}
