"use client";

/**
 * What whoever may edit a plan (/plan/<name>) does with its page: lay it out with blocks, have it
 * researched, say who opens it, and give it a pipeline. The page itself is drawn beside it by
 * plan-client.tsx.
 */

import { type ReactNode, useEffect, useId, useState } from "react";
import { useTranslations } from "use-intl";
import { PlanDealSettings } from "@/components/plans/plan-deal";
import { PlanLinkSettings } from "@/components/plans/plan-link-settings";
import { PlanResearch } from "@/components/plans/plan-research";
import { guestSignInHref } from "@/lib/editor/session";
import { PROMOTION_KIND } from "@/lib/pages/kinds";
import type { MyPlans } from "@/lib/pages/my-plans";
import { changePlan, claimOf, connectPlan, loadMyPlans, type PlanChange, type PlanKept, PlanRefused, pipelineForPlan, pipelineHref, planSignUpHref } from "@/lib/pages/plan-browser";
import { offerBlocks } from "@/lib/pages/plan-stage";
import type { PageBlock } from "@/lib/pages/types";
import type { PlanPageData } from "@/src/screens/shared-plan-server";
import { PageEditor } from "./page-editor";
import { usePageEditorLabels } from "./page-editor-labels";

const BUTTON = "rounded-lg border border-gray-7 bg-gray-1 px-4 py-2 text-2 font-semibold text-gray-12 hover:bg-gray-3 disabled:opacity-50 aria-expanded:border-gray-12";
const MAIN = "rounded-lg bg-emerald-700 px-4 py-2 text-2 font-semibold text-white hover:bg-emerald-800 disabled:opacity-50";

type Panel = "research" | "deal" | "link" | "pipeline";

/** Who may do what is the server's to say again, for all of the page. */
const reload = () => window.location.reload();
/** Where plan-client.tsx draws the plan itself. */
export const PLAN_ANCHOR = "plan";

export function PlanPageTools({
	planId,
	page,
	draft,
	usual,
	withResearch,
	saved,
	onDraft,
	onSaved,
	onNews,
	onScripts,
}: {
	planId: string;
	page: PlanPageData;
	/** The blocks being edited; null: not editing. */
	draft: PageBlock[] | null;
	/** What the page shows without blocks of its own. */
	usual: PageBlock[];
	/** Its own blocks with the research in them, while they show none of the research it has. */
	withResearch: PageBlock[] | null;
	/** Say that the last change is kept. Held by the page, since saving can change where this is drawn. */
	saved: boolean;
	onDraft: (blocks: PageBlock[] | null) => void;
	onSaved: (change: PlanKept) => void;
	/** Its research was made, its numbers read or whom it is for changed: the page takes that up, with what is going on in it. */
	onNews: () => void;
	onScripts: () => void;
}) {
	const t = useTranslations("publicPages.planClient.page");
	const { labels, translate } = usePageEditorLabels();
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState("");
	const [open, setOpen] = useState<Panel | null>(page.research ? null : "research");
	const id = useId();

	async function send(change: PlanChange) {
		setBusy(true);
		setProblem("");
		try {
			return await changePlan(planId, change);
		} catch (err) {
			// What a block says is wrong with it is worth more than "try again".
			setProblem(err instanceof PlanRefused && err.conflict ? t("conflict") : err instanceof PlanRefused && err.status === 400 ? err.message : t("failed"));
			return null;
		} finally {
			setBusy(false);
		}
	}

	async function save() {
		// Unchanged from the usual layout: the page keeps following that.
		const blocks = JSON.stringify(draft) === JSON.stringify(usual) ? null : draft;
		const out = await send({ blocks, before: page.blocks });
		if (!out) return;
		onSaved({ blocks: out.blocks });
		onDraft(null);
	}

	// A plan started here before its maker had an account is theirs once they do.
	const { signedIn, unclaimed } = page;
	useEffect(() => {
		const claim = signedIn && unclaimed ? claimOf(planId) : undefined;
		if (claim) void changePlan(planId, { claim }).then(reload, () => undefined);
	}, [signedIn, unclaimed, planId]);

	const panels: Panel[] = ["research", ...(page.deal ? (["deal"] as const) : []), ...(page.mine ? (["link", ...(page.hasPipeline ? [] : ["pipeline" as const])] as const) : [])];

	return (
		<section data-plan-tools aria-label={t("tools")} className="space-y-4 rounded-2xl border border-gray-6 bg-gray-1 p-4 shadow-sm">
			<div className="flex flex-wrap items-center gap-3">
				{draft ? (
					<>
						<button type="button" className={MAIN} disabled={busy} onClick={() => void save()}>
							{t("save")}
						</button>
						<button type="button" className={BUTTON} disabled={busy} onClick={() => onDraft(null)}>
							{t("cancel")}
						</button>
						<button type="button" className={BUTTON} disabled={busy} onClick={() => onDraft(usual)}>
							{t("usual")}
						</button>
					</>
				) : (
					<>
						{page.build ? (
							<button type="button" className={MAIN} onClick={() => onDraft(page.blocks ?? usual)}>
								{t("edit")}
							</button>
						) : (
							<a className={BUTTON} href={guestSignInHref({ next: `/plan/${planId}` })}>
								{t("signInToEdit")}
							</a>
						)}
						{panels.map((panel) => (
							<button key={panel} type="button" className={BUTTON} aria-expanded={open === panel} aria-controls={open === panel ? `${id}-${panel}` : undefined} onClick={() => setOpen(open === panel ? null : panel)}>
								{t(`panels.${panel}`)}
							</button>
						))}
						{page.mine && !page.hasPipeline ? (
							<div className="flex flex-wrap items-center gap-x-2 text-2">
								<label className="flex items-center gap-2">
									<input
										type="checkbox"
										checked={page.locked}
										disabled={busy}
										aria-describedby={`${id}-only`}
										onChange={(e) => void send({ locked: e.target.checked }).then((out) => out && onSaved({ locked: out.locked }))}
									/>
									{t("onlyMe")}
								</label>
								<span id={`${id}-only`} className="text-1 text-gray-11">
									{t("onlyMeHelp")}
								</span>
							</div>
						) : null}
					</>
				)}
			</div>
			{draft ? null : (
				<>
					{/* The research form offers it itself. */}
					{signedIn || open === "research" ? null : (
						<div className="flex flex-wrap items-center gap-3 rounded-xl bg-emerald-2 p-4 text-2 text-gray-12">
							<p className="min-w-0 flex-1 basis-64">{t("signUp")}</p>
							<a className={MAIN} href={planSignUpHref(`/plan/${planId}`)}>
								{t("signUpButton")}
							</a>
						</div>
					)}
					{withResearch ? (
						<div className="flex flex-wrap items-center gap-3 text-2">
							<p>{t("notShown")}</p>
							<button type="button" className={BUTTON} onClick={() => onDraft(withResearch)}>
								{t("addResearch")}
							</button>
						</div>
					) : null}
					{open ? (
						// The pickers and buttons of the editor, in its colours.
						<div id={`${id}-${open}`} className="openreel-editor max-w-2xl border-t border-gray-5 pt-4">
							{open === "research" ? <PlanResearch plan={planId} own={page.mine} href={`#${PLAN_ANCHOR}`} onMade={onNews} onScripts={onScripts} onRead={onNews} /> : open === "deal" && page.deal ? <PlanDealSettings plan={planId} deal={page.deal} offers={offerBlocks(page.blocks ?? usual)} onChanged={onNews} /> : open === "link" ? <PlanLinkSettings plan={planId} on={page.on} hasPassword={page.hasPassword} approvers={page.approvers} owner={page.owner} hasPipeline={page.hasPipeline} onChanged={(kept) => (kept.name ? window.location.replace(`/plan/${kept.name}`) : onSaved(kept))} onRemoved={() => window.location.assign("/plan")} /> : <PipelineOf plan={planId} />}
						</div>
					) : null}
				</>
			)}
			<p role="status" className="text-2 text-gray-12 empty:hidden">
				{/* These panels say it themselves. */}
				{saved && open !== "link" && open !== "deal" ? t("saved") : ""}
			</p>
			{problem ? (
				<p role="alert" className="text-2 text-red-11">
					{problem}
				</p>
			) : null}
			{draft ? <PageEditor kind={PROMOTION_KIND} blocks={draft} onChange={onDraft} labels={labels} translate={translate} /> : null}
		</section>
	);
}

/** Gives a plan to one of its maker's pipelines, or makes a pipeline for it. */
function PipelineOf({ plan }: { plan: string }) {
	const t = useTranslations("publicPages.planClient.pipeline");
	const [mine, setMine] = useState<MyPlans | null>(null);
	const [picked, setPicked] = useState("");
	const [state, setState] = useState<"idle" | "busy" | "failed">("idle");
	const id = useId();
	useEffect(() => void loadMyPlans().then(setMine, () => setState("failed")), []);
	const run = (work: () => Promise<void>) => {
		setState("busy");
		void work().catch(() => setState("failed"));
	};
	const button = (words: ReactNode, disabled: boolean, work: () => Promise<void>) => (
		<button type="button" className={BUTTON} disabled={disabled || state === "busy"} onClick={() => run(work)}>
			{words}
		</button>
	);
	return (
		<div className="flex flex-col gap-3 text-2 text-gray-12" data-plan-pipeline>
			<p>{t("about")}</p>
			{mine?.pipelines.length ? (
				<div className="flex flex-wrap items-end gap-3">
					<div className="flex min-w-0 flex-1 basis-48 flex-col gap-1">
						<label htmlFor={id}>{t("pick")}</label>
						<select id={id} className="rounded-lg border border-gray-7 bg-gray-1 p-2 text-2" value={picked} onChange={(e) => setPicked(e.target.value)}>
							<option value="">{t("none")}</option>
							{mine.pipelines.map((p) => (
								<option key={p.id} value={p.id}>
									{p.name || t("untitled")}
								</option>
							))}
						</select>
					</div>
					{button(t("connect"), !picked, async () => {
						await connectPlan(picked, plan);
						reload();
					})}
				</div>
			) : null}
			<div className="flex flex-wrap items-center gap-3">
				{button(t("make"), false, async () => window.location.assign(pipelineHref((await pipelineForPlan(plan)).pipelineId)))}
				<p className="text-1 text-gray-11">{t("makeAbout")}</p>
			</div>
			{state === "failed" ? (
				<p role="alert" className="text-red-11">
					{t("failed")}
				</p>
			) : null}
		</div>
	);
}
