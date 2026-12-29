import { createFileRoute, notFound } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useTranslations } from "use-intl";
import { PlanClient } from "@/app/(shared)/plan/[planId]/plan-client";
import planCss from "@/app/(shared)/plan/plan.css?url";
import marketingCss from "@/app/theme/marketing.css?url";
import { SharedPlanMissing, SharedPlanPage } from "@/components/shared-plan-page";
import type { ClientPlanLayout } from "@/lib/pages/site";
import { isClientPlanToken } from "@/lib/pages/site-paths";
import { translateIdError } from "@/lib/social/id-error-key";
import { parsePlanId } from "@/lib/social/promotion-plan";
import { headFromMetadata } from "@/src/web/metadata";
import { getTranslations } from "@/src/web/intl-server";
import type { Json } from "@/src/json";
import { requestBrandName } from "@/src/screens/shared-brand";
import { sharedPlanHead } from "@/src/screens/shared-plan";
import { type PlanPageData, planPage, planView, samplePlanPage } from "@/src/screens/shared-plan-server";

/**
 * Public, link-shareable promotion plan page.
 *
 *   /plan/<slug>
 *
 * A 32-character code in place of the slug is a client's content plan (Research → Clients), a page
 * of its own that only its maker can change, though anyone with the link comments and answers
 * (lib/pages/plan-access.ts).
 *
 * Any other is a fully open document unless its maker keeps it to themselves — anyone who knows the slug can create the plan
 * (if it doesn't exist yet), edit every field, add platforms / content
 * / comments, approve or reject content, and choose a ShotStack
 * template for the Fabric.js canvas at the bottom. The only thing the API does NOT expose is a
 * delete-the-plan path.
 *
 * The server function does the initial fetch so the page is
 * SSR-friendly; the client component takes over for interaction.
 */
const getPlanPage = createServerFn({ method: "GET" })
	.validator((data: { planId: string }) => data)
	.handler(async ({ data }) => {
		const sample = await samplePlanPage(data.planId);
		if (sample) return { ok: true as const, client: sample };

		const brand = requestBrandName();
		const t = await getTranslations("appPages.sharedPlan");
		const titleFallback = t("planTitleFallback", { brand });

		const parsed = parsePlanId(data.planId);
		if (!parsed.ok) return { ok: false as const, title: titleFallback, error: parsed.error };

		let found: Awaited<ReturnType<typeof planPage>> = null;
		try {
			found = await planPage(parsed.id);
		} catch (err) {
			if (isClientPlanToken(parsed.id)) throw err;
			// Supabase not configured locally → render the client shell anyway so
			// the developer sees a useful error rather than a server error page.
			console.error("[/plan/[planId]] failed to load plan:", err);
		}

		if (!found && isClientPlanToken(parsed.id)) throw notFound();
		const { detail = null, page = null } = found ?? {};
		const view = await planView(parsed.id, page?.edit ?? true);

		// The browser tab's title: the plan's own, after the product name.
		const planTitle = typeof detail?.plan.title === "string" ? detail.plan.title.trim() : "";
		return {
			ok: true as const,
			title: planTitle ? `${brand} - ${planTitle}` : titleFallback,
			planId: parsed.id,
			page: page && { ...page, blocks: page.blocks as Json, client: page.client as Json },
			view: {
				...view,
				entries: view.entries.map((e) => ({ ...e, block: { ...e.block, props: e.block.props as { [key: string]: Json } } })),
			},
			initialDetail: detail && {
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
	head: ({ loaderData, params }) => {
		const links = [planCss, marketingCss].map((href) => ({ rel: "stylesheet", href }));
		if (isClientPlanToken(params.planId)) {
			const page = loaderData && "page" in loaderData ? loaderData.page : null;
			const client = page?.research && page.client ? { plan: page.research, layout: page.client as unknown as ClientPlanLayout } : undefined;
			return { ...sharedPlanHead(loaderData && "client" in loaderData ? loaderData.client : client), links };
		}
		// Anyone can make one: a plan is for whoever is given its link, not for search engines.
		const head = headFromMetadata({ title: loaderData && "title" in loaderData ? loaderData.title : undefined, robots: { index: false, follow: false } });
		return { ...head, links: [...head.links, ...links] };
	},
	component: PlanPage,
	notFoundComponent: SharedPlanMissing,
});

function PlanPage() {
	const data = Route.useLoaderData();
	if ("client" in data && data.client) return <SharedPlanPage data={data.client.plan} layout={data.client.layout} />;
	if (!data.ok) return <PlanIdError message={data.error} />;
	return <PlanClient planId={data.planId} initialDetail={data.initialDetail} view={data.view} page={data.page as PlanPageData | null} />;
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
