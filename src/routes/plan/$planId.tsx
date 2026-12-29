import { createFileRoute, notFound } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useTranslations } from "use-intl";
import { PlanClient } from "@/app/(shared)/plan/[planId]/plan-client";
import planCss from "@/app/(shared)/plan/plan.css?url";
import marketingCss from "@/app/theme/marketing.css?url";
import { SharedPlanMissing, SharedPlanPage } from "@/components/shared-plan-page";
import { isClientPlanToken } from "@/lib/pages/site-paths";
import { translateIdError } from "@/lib/social/id-error-key";
import { getPlanWithDetails, parsePlanId } from "@/lib/social/promotion-plan";
import { promotionPageView } from "@/lib/pages/entries";
import { getServiceSupabase } from "@/lib/supabase/service";
import { headFromMetadata } from "@/src/web/metadata";
import { getTranslations } from "@/src/web/intl-server";
import type { Json } from "@/src/json";
import { requestBrandName } from "@/src/screens/shared-brand";
import { sharedPlanHead } from "@/src/screens/shared-plan";
import { clientPlanPage } from "@/src/screens/shared-plan-server";

/**
 * Public, link-shareable promotion plan page.
 *
 *   /plan/<slug>
 *
 * A 32-character code in place of the slug is a client's content plan (Research → Clients), a page
 * of its own that only its maker can change: src/screens/shared-plan-server.ts.
 *
 * Fully open document — anyone who knows the slug can create the plan
 * (if it doesn't exist yet), edit every field, add platforms / content
 * / comments, approve or reject content, and choose a ShotStack
 * template for the Fabric.js canvas at the bottom. There is no login
 * and no admin concept; the only thing the API does NOT expose is a
 * delete-the-plan path.
 *
 * The server function does the initial fetch so the page is
 * SSR-friendly; the client component takes over for interaction.
 */
const getPlanPage = createServerFn({ method: "GET" })
	.validator((data: { planId: string }) => data)
	.handler(async ({ data }) => {
		if (isClientPlanToken(data.planId)) {
			const client = await clientPlanPage(data.planId);
			if (!client) throw notFound();
			return { ok: true as const, client };
		}

		const brand = requestBrandName();
		const t = await getTranslations("appPages.sharedPlan");
		const titleFallback = t("planTitleFallback", { brand });

		const parsed = parsePlanId(data.planId);
		if (!parsed.ok) return { ok: false as const, title: titleFallback, error: parsed.error };

		let detail: Awaited<ReturnType<typeof getPlanWithDetails>> = null;
		try {
			const supabase = getServiceSupabase();
			detail = await getPlanWithDetails(supabase, parsed.id);
		} catch (err) {
			// Supabase not configured locally → render the client shell anyway so
			// the developer sees a useful error rather than a server error page.
			console.error("[/plan/[planId]] failed to load plan:", err);
		}

		const view = await promotionPageView(parsed.id);

		// The browser tab's title: the plan's own, after the product name.
		const planTitle = typeof detail?.plan.title === "string" ? detail.plan.title.trim() : "";
		return {
			ok: true as const,
			title: planTitle ? `${brand} - ${planTitle}` : titleFallback,
			planId: parsed.id,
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
		if (isClientPlanToken(params.planId)) return { ...sharedPlanHead(loaderData && "client" in loaderData ? loaderData.client : undefined), links: [{ rel: "stylesheet", href: marketingCss }] };
		const head = headFromMetadata(loaderData && "title" in loaderData ? { title: loaderData.title } : null);
		return { ...head, links: [...head.links, { rel: "stylesheet", href: planCss }] };
	},
	component: PlanPage,
	notFoundComponent: SharedPlanMissing,
});

function PlanPage() {
	const data = Route.useLoaderData();
	if ("client" in data && data.client) return <SharedPlanPage data={data.client.plan} layout={data.client.layout} />;
	if (!data.ok) return <PlanIdError message={data.error} />;
	return <PlanClient planId={data.planId} initialDetail={data.initialDetail} view={data.view} />;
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
