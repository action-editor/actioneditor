import { createFileRoute, Outlet } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useTranslations } from "use-intl";
import { UpgradePlanGrid } from "@/components/upgrade-plan-grid";
import { plansOnSale } from "@/lib/plan/tiers";
import { hostedPostingEnabled, POSTING_KEYS_PATH } from "@/lib/posting/hosted";
import { canConnectSocialAccounts } from "@/lib/posting/connect-entitlement";
import { readSocialConnectToken } from "@/lib/posting/connect-token";
import { getServiceSupabase } from "@/lib/supabase/service";
import { headFromMetadata } from "@/src/web/metadata";
import { getTranslations } from "@/src/web/intl-server";

/**
 * Around /connect/<token>. Accounts are connected with the person's own key or
 * HighLevel, in Settings, unless this install offers its shared HighLevel
 * location (lib/posting/hosted.ts): when it does not, the page says so before
 * the link is read. The segment (still called userId) is a signed,
 * expiring connect token naming the owner (lib/posting/connect-token.ts); old
 * links with a bare account id, forged and expired ones show "this link no
 * longer works". Then whether the owner's plan lets it connect social
 * accounts: the page under it is shown when it does, the plans when it does
 * not. The address is shared with people who have no account, so nobody is
 * asked to sign in.
 */
const getConnectLayout = createServerFn({ method: "GET" })
	.validator((data: { userId: string }) => data)
	.handler(async ({ data }) => {
		const t = await getTranslations("publicPages.connectLayout");
		const head = {
			title: t("tabTitle"),
			description: (await getTranslations("appPages.metadata"))("connectDescription"),
		};
		if (!hostedPostingEnabled()) return { ...head, ended: true, linkValid: false, canConnect: false };
		const link = readSocialConnectToken(data.userId);
		return {
			...head,
			ended: false,
			linkValid: Boolean(link),
			canConnect: link ? await canConnectSocialAccounts(getServiceSupabase(), link.ownerId) : false,
		};
	});

export const Route = createFileRoute("/connect/$userId")({
	loader: ({ params }) => getConnectLayout({ data: { userId: params.userId } }),
	head: ({ loaderData }) => headFromMetadata({ title: loaderData?.title, description: loaderData?.description }),
	component: ConnectLayout,
});

function ConnectLayout() {
	const t = useTranslations("publicPages.connectLayout");
	const gone = useTranslations("publicPages.connectOwn");
	const { canConnect, ended, linkValid } = Route.useLoaderData();
	if (ended) {
		return (
			<div className="min-h-screen bg-gray-2 text-gray-12 px-4 py-16">
				<div className="max-w-xl mx-auto text-center">
					<h1 className="text-6 font-bold mb-2">{t("endedTitle")}</h1>
					<p className="text-gray-11 mb-6">{t("endedBody")}</p>
					<a href={POSTING_KEYS_PATH} className="text-3 px-4 py-2 rounded-md bg-gray-12 text-gray-1 no-underline inline-block">
						{t("endedLink")}
					</a>
				</div>
			</div>
		);
	}
	if (!linkValid) {
		return (
			<div className="min-h-screen bg-gray-2 text-gray-12 px-4 py-16">
				<div className="max-w-md mx-auto text-center">
					<h1 className="text-6 font-bold mb-2">{gone("goneTitle")}</h1>
					<p className="text-gray-11">{gone("goneBody")}</p>
				</div>
			</div>
		);
	}
	if (!canConnect) {
		return (
			<div className="min-h-screen bg-gray-2 text-gray-12 px-4 py-16">
				<div className="max-w-7xl mx-auto">
					<h1 className="text-6 font-bold text-center mb-2">{t(plansOnSale() ? "upgradeTitle" : "fullTitle")}</h1>
					<p className="text-gray-11 text-center mb-8">{t("upgradeBody")}</p>
					{plansOnSale() ? <UpgradePlanGrid tone="marketing" /> : null}
				</div>
			</div>
		);
	}
	return <Outlet />;
}
