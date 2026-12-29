"use client";

import { Button } from "@actioneditor/ui";
import { ArrowDown, ArrowUp } from "lucide-react";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { PlanWeekly } from "@/components/plans/plan-weekly";
import { joinNewsletter } from "@/lib/onboarding/client";
import { EMAILED_MAX, type MyPlan, type MyPlans } from "@/lib/pages/my-plans";
import { KEYS_HREF, loadMyPlans, saveEmailPlans } from "@/lib/pages/plan-browser";

const keys = (words: ReactNode) => (
	<a className="text-(--brand-text) underline underline-offset-2" href={KEYS_HREF} target="_blank" rel="noopener">
		{words}
	</a>
);

/** Research → Email updates: which of the person's plan pages their emails tell about, first to last (lib/pages/my-plans.ts), and whose numbers are read for them each week. */
export function EmailPlansTab() {
	const t = useTranslations("research.updates");
	const plan = useTranslations("publicPages.planIndex");
	const [mine, setMine] = useState<MyPlans | null>(null);
	const [failed, setFailed] = useState<"loadFailed" | "failed" | null>(null);
	const saving = useRef<Promise<unknown>>(Promise.resolve());
	const load = useCallback(() => loadMyPlans().then(setMine, () => setFailed("loadFailed")), []);
	useEffect(() => void load(), [load]);

	const problem = failed ? (
		<p role="alert" className="text-2 text-red-11">
			{t(failed)}
		</p>
	) : null;
	if (!mine) return <div className="px-5 py-4">{problem ?? <p className="text-2 text-text-secondary">{t("loading")}</p>}</div>;

	const { emailed } = mine;
	/** Shown at once; saved one after the other, so the last order is the one that stays. */
	const choose = (next: string[]) => {
		setMine({ ...mine, emailed: next });
		setFailed(null);
		saving.current = saving.current
			.then(() => saveEmailPlans(next))
			.catch(async () => {
				await load();
				setFailed("failed");
			});
	};
	const move = (id: string, by: 1 | -1) => {
		const at = emailed.indexOf(id);
		const to = at + by;
		if (to < 0 || to >= emailed.length) return;
		choose(emailed.map((e, i) => (i === at ? emailed[to] : i === to ? id : e)));
	};
	const nameOf = (p: MyPlan) => p.title || p.id;
	const row = (p: MyPlan, buttons: ReactNode, place?: number) => (
		<li key={p.pageId} data-email-plan={p.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-background px-3 py-2">
			{place ? <span className="w-5 shrink-0 text-2 font-semibold text-text-secondary">{place}</span> : null}
			<div className="min-w-0 flex-1 basis-40">
				<a href={`/plan/${p.id}`} target="_blank" rel="noopener" className="break-words text-2 font-medium text-text-primary underline underline-offset-2">
					{nameOf(p)}
				</a>
				{p.pipeline ? <p className="break-words text-1 text-text-secondary">{plan("pipeline", { name: p.pipeline })}</p> : null}
			</div>
			<div className="flex shrink-0 items-center gap-1">{buttons}</div>
			{place && p.edit ? <Weekly plan={p} onSwitch={load} /> : null}
		</li>
	);
	const chosen = emailed.flatMap((id) => mine.plans.find((p) => p.pageId === id) ?? []);
	const others = mine.plans.filter((p) => !emailed.includes(p.pageId));
	const full = emailed.length >= EMAILED_MAX;

	return (
		<div data-email-plans className="flex-1 space-y-4 overflow-y-auto px-5 py-4 text-2">
			<div className="space-y-1">
				<h2 className="text-3 font-semibold text-text-primary">{t("title")}</h2>
				<p className="text-2 text-text-secondary">{mine.plans.length ? t("about", { max: EMAILED_MAX }) : t("none")}</p>
			</div>
			{mine.newsletter ? null : (
				<div className="flex flex-wrap items-center gap-3 rounded-lg border border-border p-3 text-2 text-text-primary">
					<p className="min-w-0 flex-1 basis-60">{t("newsletter")}</p>
					<Button size="sm" onClick={() => void joinNewsletter().then(load, () => setFailed("failed"))}>
						{t("join")}
					</Button>
				</div>
			)}
			{problem}
			{chosen.length ? (
				<ol className="space-y-2">
					{chosen.map((p, i) =>
						row(
							p,
							chosen.length > 1 ? (
								<>
									<Button size="sm" variant="outline" aria-label={t("up", { name: nameOf(p) })} aria-disabled={i === 0} className="aria-disabled:opacity-40" onClick={() => move(p.pageId, -1)}>
										<ArrowUp size={14} aria-hidden />
									</Button>
									<Button size="sm" variant="outline" aria-label={t("down", { name: nameOf(p) })} aria-disabled={i === chosen.length - 1} className="aria-disabled:opacity-40" onClick={() => move(p.pageId, 1)}>
										<ArrowDown size={14} aria-hidden />
									</Button>
									<Button size="sm" variant="outline" aria-label={t("takeName", { name: nameOf(p) })} onClick={() => choose(emailed.filter((e) => e !== p.pageId))}>
										{t("take")}
									</Button>
								</>
							) : null,
							i + 1,
						),
					)}
				</ol>
			) : null}
			{others.length ? (
				<section className="space-y-2">
					<h3 className="text-2 font-semibold text-text-primary">{t("others")}</h3>
					{full ? <p className="text-1 text-text-secondary">{t("full", { max: EMAILED_MAX })}</p> : null}
					<ul className="space-y-2">
						{others.map((p) =>
							row(
								p,
								<Button size="sm" variant="outline" disabled={full} aria-label={t("addName", { name: nameOf(p) })} onClick={() => choose([...emailed, p.pageId])}>
									{t("add")}
								</Button>,
							),
						)}
					</ul>
				</section>
			) : null}
		</div>
	);
}

/** The weekly numbers of one of their own plans; read once it is opened. */
function Weekly({ plan, onSwitch }: { plan: MyPlan; onSwitch: () => void }) {
	const t = useTranslations("research.updates");
	const [open, setOpen] = useState(false);
	return (
		<details className="basis-full text-2" onToggle={(e) => setOpen(e.currentTarget.open)}>
			<summary className="cursor-pointer text-1 text-text-secondary">{t(plan.weekly ? "weeklyOn" : "weeklyOff")}</summary>
			{open ? (
				<div className="pt-3">
					<PlanWeekly plan={plan.id} keys={keys} onSwitch={onSwitch} />
				</div>
			) : null}
		</details>
	);
}
