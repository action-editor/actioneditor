import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useTranslations } from "use-intl";
import { UgcClient } from "@/app/(shared)/ugc/[ugcId]/ugc-client";
import { ugcPageView } from "@/lib/pages/entries";
import ugcCss from "@/app/(shared)/ugc/ugc.css?url";
import { translateIdError } from "@/lib/social/id-error-key";
import { getUgcPlan, parseUgcId } from "@/lib/social/ugc-plan";
import { getServiceSupabase } from "@/lib/supabase/service";
import { headFromMetadata } from "@/src/web/metadata";
import { getTranslations } from "@/src/web/intl-server";
import { requestBrandName } from "@/src/screens/shared-brand";

/**
 * Public, link-shareable UGC distribution plan page.
 *
 *   /ugc/<slug>
 *
 * Fully open document — anyone who knows the slug can create the plan
 * (if it doesn't exist yet) and edit every field. There is no login
 * and no admin concept.
 */
const getUgcPage = createServerFn({ method: "GET" })
	.validator((data: { ugcId: string }) => data)
	.handler(async ({ data }) => {
		const brand = requestBrandName();
		const t = await getTranslations("appPages.sharedPlan");
		const titleFallback = t("ugcTitleFallback", { brand });

		const parsed = parseUgcId(data.ugcId);
		if (!parsed.ok) return { ok: false as const, title: titleFallback, error: parsed.error };

		let initialPlan: Awaited<ReturnType<typeof getUgcPlan>> = null;
		try {
			const supabase = getServiceSupabase();
			initialPlan = await getUgcPlan(supabase, parsed.id);
		} catch (err) {
			console.error("[/ugc/[ugcId]] failed to load plan:", err);
		}

		// The browser tab's title: the plan's own, after the product name.
		const planTitle = typeof initialPlan?.title === "string" ? initialPlan.title.trim() : "";
		return {
			ok: true as const,
			title: planTitle ? `${brand} - ${planTitle}` : titleFallback,
			ugcId: parsed.id,
			initialPlan,
			// A UGC plan takes no visitor blocks: only the section order travels.
			view: { ...(await ugcPageView()), entries: [] as never[] },
		};
	});

export const Route = createFileRoute("/ugc/$ugcId")({
	loader: ({ params }) => getUgcPage({ data: { ugcId: params.ugcId } }),
	head: ({ loaderData }) => {
		const head = headFromMetadata(loaderData ? { title: loaderData.title } : null);
		return { ...head, links: [...head.links, { rel: "stylesheet", href: ugcCss }] };
	},
	component: UgcPage,
});

function UgcPage() {
	const data = Route.useLoaderData();
	if (!data.ok) return <UgcIdError message={data.error} />;
	return <UgcClient ugcId={data.ugcId} initialPlan={data.initialPlan} view={data.view} />;
}

function UgcIdError({ message }: { message: string }) {
	const t = useTranslations("appPages.sharedPlan");
	const tErr = useTranslations("appPages.idErrors");
	return (
		<div data-ugc-root className="min-h-screen bg-gray-2 flex items-center justify-center p-8">
			<div className="max-w-md w-full bg-gray-1 rounded-2xl shadow-sm border border-gray-6 p-8 text-center">
				<h1 className="text-5 font-bold text-gray-12 mb-2">{t("ugcInvalidLink")}</h1>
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
