import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { SocialIndexClient } from "@/app/(shared)/social/social-index-client";
import socialCss from "@/app/(shared)/social/social.css?url";
import { socialEditorContext } from "@/lib/social/board-actions";
import { canImportSocialPlan } from "@/lib/social/pipeline";
import { headFromMetadata } from "@/src/web/metadata";
import { getTranslations } from "@/src/web/intl-server";
import { requestBrandName } from "@/src/screens/shared-brand";

/** /social: where a social plan is opened by its name; an account that may import plans gets that too. */
const getSocialIndex = createServerFn({ method: "GET" }).handler(async () => {
	const brand = requestBrandName();
	const t = await getTranslations("appPages.metadata");
	const { userId } = await socialEditorContext();
	return {
		brand,
		canImport: await canImportSocialPlan(userId),
		title: t("socialIndexTitle", { brand }),
		description: t("socialIndexDescription", { brand }),
	};
});

export const Route = createFileRoute("/social/")({
	loader: () => getSocialIndex(),
	head: ({ loaderData }) => {
		const head = headFromMetadata(
			loaderData ? { title: loaderData.title, description: loaderData.description } : null,
		);
		return { ...head, links: [...head.links, { rel: "stylesheet", href: socialCss }] };
	},
	component: SocialIndexPage,
});

function SocialIndexPage() {
	const { brand, canImport } = Route.useLoaderData();
	return <SocialIndexClient brand={brand} canImport={canImport} />;
}
