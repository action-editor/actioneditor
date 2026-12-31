"use client";

import { type FormEvent, useId, useState } from "react";
import { useFormatter, useTranslations } from "use-intl";
import { PlanOffer } from "@/components/plans/plan-offer";
import { planName } from "@/lib/pages/plan-browser";
import { parsePlanId } from "@/lib/social/promotion-plan";
import type { PlanInIndex, StartOffer } from "@/src/screens/shared-plan-server";
import { useRouter } from "@/src/web/navigation";

const CARD = "w-full rounded-2xl border border-gray-6 bg-gray-1 p-8 shadow-sm";

export function PlanIndexClient({ brand, offer, plans }: { brand: string; offer: StartOffer; plans: PlanInIndex[] }) {
	const t = useTranslations("publicPages.planIndex");
	const router = useRouter();
	const [typed, setTyped] = useState("");
	const [problem, setProblem] = useState(false);
	const id = useId();
	const name = planName(typed);

	function open(e: FormEvent) {
		e.preventDefault();
		if (parsePlanId(name).ok) router.push(`/plan/${name}`);
		else setProblem(true);
	}

	return (
		<div data-plan-root className="flex min-h-screen items-center justify-center bg-gray-2 p-4 md:p-8">
			<main className="flex w-full max-w-lg flex-col gap-6">
				<div className={CARD}>
					<h1 className="mb-2 text-center text-6 font-bold text-gray-12">{brand}</h1>
					<p className="mb-8 text-center text-2 text-gray-11">{t("intro")}</p>
					<form onSubmit={open}>
						<label htmlFor={id} className="mb-2 block text-2 font-semibold text-gray-12">
							{t("slugLabel")}
						</label>
						<div className="mb-1 flex items-stretch overflow-hidden rounded-lg border border-gray-7 transition-shadow focus-within:border-emerald-8 focus-within:ring-2 focus-within:ring-emerald-8">
							<span className="flex select-none items-center whitespace-nowrap border-r border-gray-7 bg-gray-3 px-3 text-2 text-gray-11">/plan/</span>
							<input
								id={id}
								type="text"
								value={typed}
								onChange={(e) => {
									setTyped(e.target.value);
									setProblem(false);
								}}
								placeholder="summer-campaign"
								autoComplete="off"
								autoCapitalize="none"
								spellCheck={false}
								aria-invalid={problem}
								aria-describedby={`${id}-about`}
								className="min-w-0 flex-1 bg-gray-1 px-3 py-3 text-2 text-gray-12 outline-none"
							/>
						</div>
						<div id={`${id}-about`} className="text-1">
							{name && name !== typed.trim() ? (
								<p className="text-gray-11">
									{t("savedAs")} <span className="font-mono">{name}</span>
								</p>
							) : null}
							{problem ? (
								<p role="alert" className="text-red-11">
									{t(name ? "errorInvalid" : "errorEmpty")}
								</p>
							) : null}
						</div>
						<button type="submit" className="mt-4 w-full rounded-lg bg-emerald-700 px-5 py-3 text-2 font-semibold text-white transition-colors hover:bg-emerald-800">
							{t("submit")}
						</button>
					</form>
					<PlanOffer offer={offer} path="/plan" />
				</div>
				{plans.length ? <YourPlans plans={plans} /> : null}
			</main>
		</div>
	);
}

function YourPlans({ plans }: { plans: PlanInIndex[] }) {
	const t = useTranslations("publicPages.planIndex");
	const format = useFormatter();
	return (
		<section className={CARD} aria-labelledby="your-plans">
			<h2 id="your-plans" className="mb-4 text-4 font-bold text-gray-12">
				{t("yours")}
			</h2>
			<ul className="divide-y divide-gray-5">
				{plans.map((plan) => (
					<li key={plan.id} className="py-3 text-2">
						<a href={`/plan/${plan.id}`} className="break-words font-semibold text-gray-12 underline underline-offset-2">
							{plan.title || plan.id}
						</a>
						<p className="break-words text-1 text-gray-11">
							{[`/plan/${plan.id}`, plan.held.length ? t("has", { names: plan.held.join(", ") }) : plan.terms.stage === "client" && t("client"), plan.pipeline && t("pipeline", { name: plan.pipeline }), plan.on ? "" : t("linkOff"), t("changed", { date: format.dateTime(new Date(plan.updatedAt), { dateStyle: "medium" }) })].filter(Boolean).join(" · ")}
						</p>
					</li>
				))}
			</ul>
		</section>
	);
}
