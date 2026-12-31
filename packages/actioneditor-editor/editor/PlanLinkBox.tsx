"use client";

/**
 * A pipeline's Plan link: its page at /plan/<name> (lib/pages/pipeline-plan.ts), where a client or team
 * approves its videos and clip ideas, comments, sees its calendar and leaves links. Whoever may edit the
 * pipeline makes it here, or connects a plan they made before, for free. A window of its own holds what
 * people answered, the analysis, and who can open the link.
 */

import { Button, Dialog, DialogContent, DialogTitle, Input } from "@actioneditor/ui";
import { Copy, ExternalLink, X } from "lucide-react";
import { type FormEvent, type ReactNode, useCallback, useEffect, useId, useState } from "react";
import { useTranslations } from "use-intl";
import { PlanLinkSettings } from "@/components/plans/plan-link-settings";
import { PlanResearch } from "@/components/plans/plan-research";
import { isLocalPipelineId } from "@/lib/editor/session";
import { connectPlan, disconnectPlan, loadPipelinePlan, PlanRefused, planName } from "@/lib/pages/plan-browser";
import type { PipelinePlan } from "@/lib/pages/plan-items";
import { requestSignup } from "@/lib/plan/upgrade-offers";
import { publicSiteOrigin } from "@/lib/site/public-site";
import { getEditorHost } from "@/packages/editor-host";
import { useGuestSession } from "./GuestSignupCard";
import { PlanSaid } from "./PlanSaid";
import { openKeysFor } from "./settings/open-keys";

const SMALL = "rounded-md border border-border px-2 py-1 text-10px font-semibold text-text-primary hover:bg-background disabled:opacity-40";
const LINK = "break-all text-(--brand-text) underline underline-offset-2";
const urlOf = (name: string) => `${publicSiteOrigin()}/plan/${name}`;

/** A pipeline's plan page and what was said there, read once for all of the drawer that shows some of it. */
export function usePipelinePlan(pipelineId: string) {
	const guest = useGuestSession();
	const why = guest || !getEditorHost().libraries.account ? ("account" as const) : isLocalPipelineId(pipelineId) ? ("device" as const) : null;
	const [known, setKnown] = useState<Record<string, PipelinePlan | "failed">>({});
	const [reading, setReading] = useState(false);
	const set = useCallback((plan: PipelinePlan) => setKnown((was) => ({ ...was, [pipelineId]: plan })), [pipelineId]);
	const load = useCallback(async () => {
		if (why) return;
		setReading(true);
		await loadPipelinePlan(pipelineId).then(set, () => setKnown((was) => ({ ...was, [pipelineId]: was[pipelineId] ?? "failed" })));
		setReading(false);
	}, [why, pipelineId, set]);
	useEffect(() => void load(), [load]);
	const now = known[pipelineId];
	return { why, state: now === "failed" ? null : (now ?? null), failed: now === "failed", reading, load, set };
}
type Loaded = ReturnType<typeof usePipelinePlan>;

function CopyLink({ name, className }: { name: string; className: string }) {
	const t = useTranslations("pipelineSources.drawer.planLink");
	const [copied, setCopied] = useState(false);
	return (
		<button
			type="button"
			className={`flex items-center gap-1 ${className}`}
			onClick={() =>
				void navigator.clipboard.writeText(urlOf(name)).then(
					() => setCopied(true),
					() => undefined,
				)
			}
		>
			<Copy size={11} aria-hidden />
			<span aria-live="polite">{t(copied ? "copied" : "copy")}</span>
		</button>
	);
}

export function PlanLinkBox({
	pipelineId,
	name,
	mayEdit,
	loaded,
	steers,
	onMade,
}: {
	pipelineId: string;
	/** The pipeline's. */
	name: string;
	mayEdit: boolean;
	loaded: Loaded;
	/** The pipeline's clip ideas follow this plan. */
	steers: boolean;
	/** An analysis was made. `steerId`: what a pipeline that follows it holds. */
	onMade: (steerId: string) => void;
}) {
	const t = useTranslations("pipelineSources.drawer.planLink");
	const [open, setOpen] = useState(false);
	const { why, state, failed, load } = loaded;
	const plan = state?.plan;
	const show = () => {
		setOpen(true);
		void load();
	};

	return (
		<section aria-label={t("title")} data-plan-link-box className="space-y-1.5 rounded-md border border-border bg-background-tertiary/60 p-2">
			<h3 className="text-10px font-semibold uppercase tracking-wide text-text-muted">{t("title")}</h3>
			{why === "account" ? (
				<>
					<p className="text-10px leading-relaxed text-text-secondary">{t("about")}</p>
					<button type="button" className={SMALL} onClick={() => requestSignup("cloud_compute", "cloud", undefined, t("signUpName"))}>
						{t("signUp")}
					</button>
				</>
			) : why === "device" ? (
				<p className="text-10px leading-relaxed text-text-secondary">{t("device")}</p>
			) : failed ? (
				<p role="alert" className="text-10px text-text-secondary">
					{t("loadFailed")}{" "}
					<button type="button" className="text-primary hover:underline" onClick={() => void load()}>
						{t("retry")}
					</button>
				</p>
			) : !state ? (
				<p role="status" className="text-10px text-text-muted">
					{t("loading")}
				</p>
			) : plan ? (
				<>
					<a href={urlOf(plan.name)} target="_blank" rel="noopener" className={`flex items-start gap-1 text-11px ${LINK}`}>
						{urlOf(plan.name).replace(/^https?:\/\//, "")}
						<ExternalLink size={11} aria-hidden className="mt-0.5 shrink-0" />
					</a>
					<div className="flex flex-wrap items-center gap-1.5">
						<CopyLink name={plan.name} className={SMALL} />
						<button type="button" className={SMALL} onClick={show}>
							{t("manage")}
						</button>
						<span className="text-10px text-text-secondary">{plan.on ? t("answers", { count: state.said.length }) : t("off")}</span>
					</div>
				</>
			) : (
				<>
					<p className="text-10px leading-relaxed text-text-secondary">{t(mayEdit ? "about" : "none")}</p>
					{mayEdit ? (
						<button type="button" className={SMALL} onClick={show}>
							{t("create")}
						</button>
					) : null}
				</>
			)}
			{open && state ? (
				<Dialog open onOpenChange={setOpen}>
					<DialogContent hideCloseButton aria-describedby={undefined} data-plan-window className="top-[8vh] flex max-h-[84vh] w-[92vw] max-w-2xl translate-y-0 flex-col gap-0 overflow-hidden rounded-2xl border-border bg-background-secondary p-0">
						<div className="flex shrink-0 items-start justify-between gap-3 border-b border-border px-5 py-4">
							<DialogTitle className="text-2 font-bold text-text-primary">{t("title")}</DialogTitle>
							<button type="button" onClick={() => setOpen(false)} aria-label={t("close")} className="shrink-0 rounded-lg p-1.5 text-text-secondary hover:bg-background-elevated">
								<X size={16} aria-hidden />
							</button>
						</div>
						{plan ? (
							<Manage key={plan.steerId} pipelineId={pipelineId} plan={plan} state={state} mayEdit={mayEdit} loaded={loaded} steers={steers} onMade={onMade} onClose={() => setOpen(false)} />
						) : (
							<Create pipelineId={pipelineId} name={name} free={state.free} onPlan={loaded.set} />
						)}
					</DialogContent>
				</Dialog>
			) : null}
		</section>
	);
}

const LETTERS = "abcdefghijkmnpqrstuvwxyz23456789";
/** The pipeline's name, and letters nobody guesses. */
const suggested = (name: string): string => `${planName(name).slice(0, 40).replace(/-+$/, "") || "plan"}-${Array.from(crypto.getRandomValues(new Uint8Array(5)), (b) => LETTERS[b % LETTERS.length]).join("")}`;

function Create({ pipelineId, name, free, onPlan }: { pipelineId: string; name: string; free: PipelinePlan["free"]; onPlan: (plan: PipelinePlan) => void }) {
	const t = useTranslations("pipelineSources.drawer.planLink");
	const id = useId();
	const [typed, setTyped] = useState(() => suggested(name));
	const [picked, setPicked] = useState("");
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState("");
	const wanted = planName(typed);

	async function put(plan: string) {
		setBusy(true);
		setProblem("");
		try {
			onPlan(await connectPlan(pipelineId, plan));
		} catch (err) {
			setProblem(t(err instanceof PlanRefused && err.problem ? `problems.${err.problem}` : "failed"));
			setBusy(false);
		}
	}
	const send = (plan: string) => (e: FormEvent) => {
		e.preventDefault();
		if (plan) void put(plan);
	};

	return (
		<div className="flex flex-col gap-5 overflow-y-auto px-5 py-4 text-2 text-text-primary">
			<form onSubmit={send(wanted)} className="flex flex-col gap-3">
				<p>{t("about")}</p>
				<div className="flex flex-col gap-1">
					<label htmlFor={`${id}-name`}>{t("name")}</label>
					<Input id={`${id}-name`} aria-describedby={`${id}-help`} value={typed} maxLength={80} autoCapitalize="none" spellCheck={false} disabled={busy} onChange={(e) => setTyped(e.target.value)} />
					<p id={`${id}-help`} className="text-1 text-text-secondary">
						<span className="break-all">{urlOf(wanted)}</span>
						<br />
						{t("nameHelp")}
					</p>
				</div>
				<p>{t("seen")}</p>
				<Button type="submit" size="sm" className="self-start" disabled={busy || wanted.length < 3}>
					{t("createButton")}
				</Button>
			</form>
			{free.length ? (
				<form onSubmit={send(picked)} className="flex flex-col gap-2 border-t border-border pt-4">
					<label htmlFor={`${id}-pick`}>{t("existing")}</label>
					<div className="flex flex-wrap gap-2">
						<select id={`${id}-pick`} value={picked} disabled={busy} onChange={(e) => setPicked(e.target.value)} className="min-w-0 flex-1 basis-48 rounded-md border border-border bg-background px-2 py-1.5 text-2 text-text-primary">
							<option value="">{t("pick")}</option>
							{free.map((p) => (
								<option key={p.id} value={p.id}>
									{p.title && p.title !== p.id ? `${p.title} (${p.id})` : p.id}
								</option>
							))}
						</select>
						<Button type="submit" size="sm" variant="outline" disabled={busy || !picked}>
							{t("connect")}
						</Button>
					</div>
					<p className="text-1 text-text-secondary">{t("existingAbout")}</p>
				</form>
			) : null}
			{problem ? (
				<p role="alert" className="text-red-11">
					{problem}
				</p>
			) : null}
		</div>
	);
}

type Part = "said" | "research" | "link";

function Manage({
	pipelineId,
	plan,
	state,
	mayEdit,
	loaded: { reading, load, set },
	steers,
	onMade,
	onClose,
}: {
	pipelineId: string;
	plan: NonNullable<PipelinePlan["plan"]>;
	state: PipelinePlan;
	mayEdit: boolean;
	loaded: Loaded;
	steers: boolean;
	onMade: (steerId: string) => void;
	onClose: () => void;
}) {
	const t = useTranslations("pipelineSources.drawer.planLink");
	const panels = useTranslations("publicPages.planClient.page.panels");
	const [chosen, setChosen] = useState<Part | null>(null);
	// Where nobody answered yet, what there is to do is the analysis. That is known once what was said is read again.
	const nothing = mayEdit && !state.said.length && !state.links.length && !state.ideas.length;
	const part = chosen ?? (nothing ? (reading ? null : "research") : "said");
	const parts: Array<[Part, string]> = [["said", t("said")], ...(mayEdit ? ([["research", panels("research")], ["link", panels("link")]] as Array<[Part, string]>) : [])];
	const read = useCallback(() => {
		setChosen("research");
		void load();
	}, [load]);
	const made = useCallback(() => {
		read();
		onMade(plan.steerId);
	}, [read, onMade, plan.steerId]);

	return (
		<>
			<div className="flex shrink-0 flex-col gap-3 border-b border-border px-5 py-3">
				<div className="flex flex-wrap items-center gap-2">
					<a href={urlOf(plan.name)} target="_blank" rel="noopener" className={`min-w-0 flex-1 basis-60 text-2 ${LINK}`}>
						{urlOf(plan.name)}
					</a>
					<CopyLink name={plan.name} className={SMALL} />
				</div>
				{parts.length > 1 ? (
					<div className="flex flex-wrap gap-1.5">
						{parts.map(([p, words]) => (
							<button key={p} type="button" aria-pressed={part === p} onClick={() => setChosen(p)} className={`rounded-lg px-3 py-1.5 text-1 font-medium ${part === p ? "bg-primary text-primary-foreground" : "text-text-secondary hover:bg-background-elevated"}`}>
								{words}
							</button>
						))}
					</div>
				) : null}
			</div>
			<div className="flex flex-col gap-4 overflow-y-auto px-5 py-4 text-2 text-text-primary">
				{part === null ? (
					<p role="status">{t("loading")}</p>
				) : part === "said" ? (
					<Answers state={state} />
				) : part === "research" ? (
					<>
						<PlanResearch
							plan={plan.name}
							own
							href={urlOf(plan.name)}
							onMade={made}
							onRead={read}
							onKeys={() => {
								onClose();
								openKeysFor("anthropic");
							}}
						/>
						{steers ? <p className="border-t border-border pt-4 text-1 text-text-secondary">{t("follows")}</p> : null}
					</>
				) : (
					<>
						<PlanLinkSettings
							plan={plan.name}
							on={plan.on}
							hasPassword={plan.hasPassword}
							approvers={plan.approvers}
							owner={plan.owner}
							hasPipeline
							onChanged={({ name = plan.name, on = plan.on, hasPassword = plan.hasPassword, approvers = plan.approvers }) => set({ ...state, plan: { ...plan, name, on, hasPassword, approvers } })}
							onRemoved={() => {
								onClose();
								void load();
							}}
						/>
						<Disconnect
							run={async () => {
								const now = await disconnectPlan(pipelineId);
								onClose();
								set(now);
							}}
						/>
					</>
				)}
			</div>
		</>
	);
}

function Answers({ state: { said, links } }: { state: PipelinePlan }) {
	const t = useTranslations("pipelineSources.drawer.planLink");
	const part = (title: ReactNode, list: ReactNode) => (
		<section className="flex flex-col gap-2">
			<h3 className="font-semibold">{title}</h3>
			<ul className="flex flex-col gap-2">{list}</ul>
		</section>
	);
	return (
		<>
			<p className="text-text-secondary">{t(said.length || links.length ? "saidAbout" : "saidNone")}</p>
			{said.length
				? part(
						t("said"),
						said.map((s) => (
							<li key={s.key} className="space-y-1 rounded-lg border border-border p-3">
								<p className="break-words font-medium">{s.title}</p>
								<PlanSaid said={s} />
							</li>
						)),
					)
				: null}
			{links.length
				? part(
						t("links"),
						links.map((l) => (
							<li key={l.id}>
								<a href={l.url} target="_blank" rel="noopener noreferrer nofollow" className={LINK}>
									{l.note || l.url}
								</a>{" "}
								<span className="text-1 text-text-secondary">{l.by}</span>
							</li>
						)),
					)
				: null}
		</>
	);
}

function Disconnect({ run }: { run: () => Promise<void> }) {
	const t = useTranslations("pipelineSources.drawer.planLink");
	const [state, setState] = useState<"idle" | "busy" | "failed">("idle");
	return (
		<div className="flex flex-col items-start gap-2 border-t border-border pt-4">
			<p className="text-1 text-text-secondary">{t("disconnectAbout")}</p>
			<Button
				type="button"
				size="sm"
				variant="outline"
				disabled={state === "busy"}
				onClick={() => {
					setState("busy");
					void run().catch(() => setState("failed"));
				}}
			>
				{t("disconnect")}
			</Button>
			{state === "failed" ? (
				<p role="alert" className="text-red-11">
					{t("failed")}
				</p>
			) : null}
		</div>
	);
}
