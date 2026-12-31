"use client";

/**
 * What /plan/<name> shows in place of the plan (app/(shared)/plan/[planId]/plan-client.tsx): that it is not
 * there, that it asks for a password, or the made-up plan the site's owner sees their layout with.
 */

import { type FormEvent, useId, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import type { PlanPackage, PlanResearch } from "@/lib/business/client-plan";
import { SAMPLE_ON_PAGE } from "@/lib/business/client-plan-sample";
import { guestSignInHref } from "@/lib/editor/session";
import { clientPlanSeed, fillWords, usualPipelineBlocks } from "@/lib/pages/client-plan-seed";
import { PlanRefused, unlockPlan } from "@/lib/pages/plan-browser";
import { withPipelineBlocks } from "@/lib/pages/plan-items";
import type { PlanStage } from "@/lib/pages/plan-stage";
import type { ClientPlanLayout } from "@/lib/pages/site";
import { PLAN_LAYOUT_PATHS } from "@/lib/pages/site-paths";
import { SitePage } from "./pages/site-page";

export function SharedPlanMissing() {
	const t = useTranslations("clientPlans.page");
	return (
		<div className="cra-container min-h-screen antialiased">
			<main className="mx-auto flex min-h-screen max-w-md flex-col justify-center gap-2 px-5 text-center">
				<h1 className="text-6 font-extrabold text-gray-12">{t("missingTitle")}</h1>
				<p className="text-3 text-gray-11">{t("missing")}</p>
			</main>
		</div>
	);
}

/** Asks for the password a plan has (lib/pages/plan-passes.ts); its own people sign in instead. */
export function PlanPassword({ planId }: { planId: string }) {
	const t = useTranslations("publicPages.planClient.password");
	const [password, setPassword] = useState("");
	const [state, setState] = useState<"idle" | "busy" | "wrong" | "many" | "failed">("idle");
	const id = useId();
	async function open(e: FormEvent) {
		e.preventDefault();
		setState("busy");
		try {
			await unlockPlan(planId, password);
			window.location.reload();
		} catch (err) {
			const status = err instanceof PlanRefused ? err.status : 0;
			setState(status === 403 ? "wrong" : status === 429 ? "many" : "failed");
		}
	}
	return (
		<div data-plan-root className="flex min-h-screen items-center justify-center bg-gray-2 p-6">
			<main className="w-full max-w-md rounded-2xl border border-gray-6 bg-gray-1 p-8 shadow-sm">
				<h1 className="mb-4 text-5 font-bold text-gray-12">{t("title")}</h1>
				<form onSubmit={(e) => void open(e)} className="flex flex-col gap-3">
					<label htmlFor={id} className="text-2 font-semibold text-gray-12">
						{t("label")}
					</label>
					<input id={id} type="password" autoComplete="current-password" maxLength={200} value={password} onChange={(e) => setPassword(e.target.value)} aria-invalid={state === "wrong"} aria-describedby={`${id}-problem`} className="rounded-lg border border-gray-7 bg-gray-1 p-3 text-3 text-gray-12" />
					<button type="submit" disabled={state === "busy" || !password.trim()} className="rounded-lg bg-emerald-700 px-5 py-2.5 font-semibold text-white hover:bg-emerald-800 disabled:opacity-50">
						{t(state === "busy" ? "opening" : "open")}
					</button>
					<p id={`${id}-problem`} role="alert" className="text-2 text-red-11 empty:hidden">
						{state === "wrong" || state === "many" || state === "failed" ? t(state) : null}
					</p>
				</form>
				<p className="mt-4 text-2 text-gray-11">
					{t.rich("yours", {
						signIn: (words) => (
							<a className="text-gray-12 underline underline-offset-2" href={guestSignInHref({ next: `/plan/${planId}` })}>
								{words}
							</a>
						),
					})}
				</p>
			</main>
		</div>
	);
}

/** One of the site owner's layouts for their pipelines' plans, with a made-up plan in it. */
export function SamplePlanPage({ plan, stage, packages, layout }: { plan: PlanResearch; stage: PlanStage; packages: PlanPackage[]; layout: ClientPlanLayout }) {
	const t = useTranslations("clientPlans.page");
	const format = useFormatter();
	const words = { name: plan.name, date: format.dateTime(new Date(plan.madeAt), { dateStyle: "long" }) };
	const say = (key: string, values?: Record<string, string>) => t(key as never, values as never);
	return (
		<SitePage
			path={`/${PLAN_LAYOUT_PATHS[stage]}`}
			title={fillWords(layout.title || t("title", { name: plan.name }), words)}
			blocks={fillWords(withPipelineBlocks(layout.blocks ?? clientPlanSeed(say, { stage }), usualPipelineBlocks(say)), words)}
			header={layout.header}
			footer={layout.footer}
			draft={layout.draft}
			openHref={layout.links.openHref}
			mcpUrl={layout.links.mcpUrl}
			clientPlan={plan}
			packages={packages}
			plan={SAMPLE_ON_PAGE}
			wide
		/>
	);
}
