import { createFileRoute, notFound, redirect, useRouter } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useCallback } from "react";
import { useTranslations } from "use-intl";
import { PlanClient } from "@/app/(shared)/plan/[planId]/plan-client";
import planCss from "@/app/(shared)/plan/plan.css?url";
import marketingCss from "@/app/theme/marketing.css?url";
import { PlanPassword, SamplePlanPage, SharedPlanMissing } from "@/components/shared-plan-page";
import { dayOfPlan } from "@/lib/business/client-plan";
import { fillWords } from "@/lib/pages/client-plan-seed";
import { translateIdError } from "@/lib/social/id-error-key";
import { parsePlanId } from "@/lib/social/promotion-plan";
import { getTranslations } from "@/src/web/intl-server";
import type { Json } from "@/src/json";
import { requestBrandName } from "@/src/screens/shared-brand";
import { sharedPlanHead } from "@/src/screens/shared-plan";
import { type PlanPageData, planPage, planView, samplePlanPage, startOffer } from "@/src/screens/shared-plan-server";

/**
 * A plan's page, for whoever has its link: /plan/<name>.
 *
 * It belongs to a pipeline, whose people alone change it, or to nobody but its link: anyone who opens
 * the address of a plan that is not there may start one, and whoever has the link then edits it unless
 * its maker keeps it to themselves (lib/pages/plan-access.ts). Everyone who sees one may comment and
 * answer.
 *
 * The server function does the first fetch, so the page is drawn on the server; the client component
 * takes over from there.
 */
const getPlanPage = createServerFn({ method: "GET" })
	.validator((data: { planId: string }) => data)
	.handler(async ({ data }) => {
		const sample = await samplePlanPage(data.planId);
		if (sample) return { is: "sample" as const, title: sample.plan.name, description: "", sample };

		const brand = requestBrandName();
		const t = await getTranslations("appPages.sharedPlan");
		const plain = { title: t("planTitleFallback", { brand }), description: "" };

		const parsed = parsePlanId(data.planId);
		if (!parsed.ok) return { is: "badName" as const, ...plain, error: parsed.error };
		const planId = parsed.id;

		const found = await planPage(planId);
		if (found === "off") throw notFound();
		if (found === "password") return { is: "password" as const, ...plain, planId };
		if (!found) return { is: "none" as const, ...plain, planId, offer: await startOffer() };

		const { detail, page } = found;
		// Asked for by a name it had before. Not for good (301): it may be given that name again.
		if (detail.plan.id !== planId) throw redirect({ href: `/plan/${detail.plan.id}`, statusCode: 302 });
		const view = await planView(planId, page.edit);
		const name = detail.plan.title.trim();
		const words = { name, date: (page.research ? dayOfPlan(page.research) : detail.plan.created_at).slice(0, 10) };
		// What the site's owner wrote for the preview of the link, else the plan's own title after the product name.
		const title = page.client ? fillWords(page.client.title, words) || name : name && `${brand} - ${name}`;
		return {
			is: "plan" as const,
			title: title || plain.title,
			description: page.client ? fillWords(page.client.description, words) : "",
			planId,
			page: { ...page, blocks: page.blocks as Json, client: page.client as Json },
			view: {
				...view,
				entries: view.entries.map((e) => ({ ...e, block: { ...e.block, props: e.block.props as { [key: string]: Json } } })),
			},
			initialDetail: {
				...detail,
				template: detail.template && {
					...detail.template,
					edit: detail.template.edit as { [key: string]: Json },
				},
			},
		};
	});

export const Route = createFileRoute("/plan/$planId")({
	loader: ({ params }) => getPlanPage({ data: { planId: params.planId } }),
	head: ({ loaderData }) => ({ ...sharedPlanHead(loaderData), links: [planCss, marketingCss].map((href) => ({ rel: "stylesheet", href })) }),
	component: PlanPage,
	notFoundComponent: SharedPlanMissing,
});

function PlanPage() {
	const data = Route.useLoaderData();
	const router = useRouter();
	const again = useCallback(() => void router.invalidate(), [router]);
	switch (data.is) {
		case "sample":
			return <SamplePlanPage {...data.sample} />;
		case "badName":
			return <PlanIdError message={data.error} />;
		case "password":
			return <PlanPassword planId={data.planId} />;
		case "none":
			return <PlanClient planId={data.planId} found={null} offer={data.offer} />;
		case "plan":
			return <PlanClient planId={data.planId} found={{ detail: data.initialDetail, view: data.view, page: data.page as unknown as PlanPageData }} onNews={again} />;
	}
}

function PlanIdError({ message }: { message: string }) {
	const t = useTranslations("appPages.sharedPlan");
	const tErr = useTranslations("appPages.idErrors");
	return (
		<div data-plan-root className="min-h-screen bg-gray-2 flex items-center justify-center p-8">
			<div className="max-w-md w-full bg-gray-1 rounded-2xl shadow-sm border border-gray-6 p-8 text-center">
				<h1 className="text-5 font-bold text-gray-12 mb-2">{t("planInvalidLink")}</h1>
				<p className="text-2 text-gray-11 mb-6">{translateIdError(message, tErr)}</p>
				{/* A plain link: what the root address shows is decided per host on the server. */}
				<a
					href="/"
					className="inline-block rounded-lg bg-emerald-9 hover:bg-emerald-10 text-white px-5 py-2 text-2 font-semibold transition-colors"
				>
					{t("backHome")}
				</a>
			</div>
		</div>
	);
}
