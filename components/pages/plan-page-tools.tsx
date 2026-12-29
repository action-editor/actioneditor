"use client";

/**
 * What whoever may edit a plan (/plan/<name>) does with its page: lay it out with blocks, choose the
 * research it shows, and keep it to themselves. The page itself is drawn beside it by plan-client.tsx.
 */

import { useLocale, useTranslations } from "use-intl";
import { useEffect, useId, useState } from "react";
import { ClientRefused, loadClients, runClientStep } from "@/lib/business/client";
import { CLIENT_STEPS, type ClientPlans, type ClientStep, type SharedPlan } from "@/lib/business/client-plan";
import { guestSignInHref } from "@/lib/editor/session";
import { PROMOTION_KIND } from "@/lib/pages/kinds";
import type { PageBlock } from "@/lib/pages/types";
import type { PlanPageData } from "@/src/screens/shared-plan-server";
import { PageEditor } from "./page-editor";
import { usePageEditorLabels } from "./page-editor-labels";

const BUTTON = "rounded-lg border border-gray-7 bg-gray-1 px-4 py-2 text-2 font-semibold text-gray-12 hover:bg-gray-3 disabled:opacity-50";
const MAIN = "rounded-lg bg-emerald-700 px-4 py-2 text-2 font-semibold text-white hover:bg-emerald-800 disabled:opacity-50";

type Saved = { blocks?: PageBlock[] | null; locked?: boolean; research?: string | null; plan?: SharedPlan | null };

export function PlanPageTools({
	planId,
	page,
	draft,
	usual,
	saved,
	onDraft,
	onSaved,
}: {
	planId: string;
	page: PlanPageData;
	/** The blocks being edited; null: not editing. */
	draft: PageBlock[] | null;
	/** What the page shows without blocks of its own. */
	usual: PageBlock[];
	/** Say that the last change is kept. Held by the page, since saving can change where this is drawn. */
	saved: boolean;
	onDraft: (blocks: PageBlock[] | null) => void;
	onSaved: (change: Saved) => void;
}) {
	const t = useTranslations("publicPages.planClient.page");
	const { labels, translate } = usePageEditorLabels();
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState("");
	const id = useId();

	async function send(change: Record<string, unknown>): Promise<Saved | null> {
		setBusy(true);
		setProblem("");
		try {
			const resp = await fetch(`/api/plan/${planId}/page`, { method: "PUT", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify(change) });
			const out = (await resp.json().catch(() => ({}))) as Saved & { error?: string; conflict?: boolean };
			if (resp.ok) return out;
			// What a block says is wrong with it is worth more than "try again".
			setProblem(out.conflict ? t("conflict") : resp.status === 400 && out.error ? out.error : t("failed"));
		} catch {
			setProblem(t("failed"));
		} finally {
			setBusy(false);
		}
		return null;
	}

	async function save() {
		// Unchanged from the usual layout: the page keeps following that.
		const blocks = JSON.stringify(draft) === JSON.stringify(usual) ? null : draft;
		const out = await send({ blocks, before: page.blocks });
		if (!out) return;
		onSaved({ blocks: out.blocks });
		onDraft(null);
	}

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
				) : page.build ? (
					<button type="button" className={MAIN} onClick={() => onDraft(page.blocks ?? usual)}>
						{t("edit")}
					</button>
				) : (
					<a className={BUTTON} href={guestSignInHref({ next: `/plan/${planId}` })}>
						{t("signInToEdit")}
					</a>
				)}
				{page.mine && !page.client ? (
					<label className="flex items-center gap-2 text-2" title={t("onlyMeHelp")}>
						<input
							type="checkbox"
							checked={page.locked}
							disabled={busy}
							aria-describedby={`${id}-only`}
							onChange={(e) => void send({ locked: e.target.checked }).then((out) => out && onSaved({ locked: out.locked }))}
						/>
						{t("onlyMe")}
						<span id={`${id}-only`} className="text-1 text-gray-11">
							{t("onlyMeHelp")}
						</span>
					</label>
				) : null}
			</div>
			{draft ? null : page.signedIn ? (
				<Research page={page} busy={busy} onPick={(research) => void send({ research }).then((out) => out && onSaved({ research: out.research, plan: out.plan ?? null }))} />
			) : (
				<p className="text-2">
					<a className="underline" href={guestSignInHref({ next: `/plan/${planId}` })}>
						{t("researchSignIn")}
					</a>
				</p>
			)}
			<p role="status" className="text-2 text-gray-12 empty:hidden">
				{saved ? t("saved") : ""}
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

/** Whose research the page shows, and making it anew: on the person's own keys, when they press the button. */
function Research({ page, busy, onPick }: { page: PlanPageData; busy: boolean; onPick: (client: string | null) => void }) {
	const t = useTranslations("publicPages.planClient.page");
	const clients = useTranslations("clientPlans");
	const locale = useLocale();
	const [mine, setMine] = useState<ClientPlans | null>(null);
	const [step, setStep] = useState<ClientStep | null>(null);
	const [problem, setProblem] = useState("");
	const id = useId();
	useEffect(() => void loadClients().then(setMine, () => undefined), []);
	if (!mine) return null;
	const ready = mine.clients.filter((c) => c.report);
	const picked = mine.clients.find((c) => c.id === page.researchId);

	async function update(client: string) {
		setProblem("");
		for (const next of CLIENT_STEPS) {
			if (next === "posts" && !mine?.hasApify) continue;
			setStep(next);
			try {
				await runClientStep(client, next, locale);
			} catch (err) {
				const key = err instanceof ClientRefused && err.key;
				// Without new accounts or posts a plan can still be made; without a working key nothing can.
				if (!key && next !== "plan") continue;
				setProblem(key ? clients("keyProblem", { problem: err.problem }) : clients("failed"));
				setStep(null);
				return;
			}
		}
		window.location.reload();
	}

	return (
		<div className="flex flex-wrap items-center gap-3 border-t border-gray-5 pt-4 text-2">
			{page.client ? null : (
				<>
					<label htmlFor={id}>{t("research")}</label>
					<select id={id} className="rounded-lg border border-gray-7 bg-gray-1 p-2 text-2" value={picked?.id ?? (page.research ? "other" : "")} disabled={busy || step !== null} onChange={(e) => onPick(e.target.value || null)}>
						<option value="">{t("researchNone")}</option>
						{page.research && !picked ? (
							<option value="other" disabled>
								{page.research.name}
							</option>
						) : null}
						{ready.map((c) => (
							<option key={c.id} value={c.id}>
								{c.name}
							</option>
						))}
					</select>
				</>
			)}
			{picked ? (
				<button type="button" className={BUTTON} disabled={step !== null || picked.running || !mine.hasClaude} onClick={() => void update(picked.id)}>
					{t("update")}
				</button>
			) : null}
			<span className="text-1 text-gray-11">{picked ? clients(mine.hasClaude ? (mine.siteKey ? "costSite" : "cost") : "needClaude") : t("researchHelp")}</span>
			<p role="status" className="basis-full empty:hidden">
				{step ? clients(`steps.${step}`) : ""}
			</p>
			{problem ? (
				<p role="alert" className="basis-full text-red-11">
					{problem}
				</p>
			) : null}
		</div>
	);
}
