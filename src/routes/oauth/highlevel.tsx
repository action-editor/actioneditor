import { createFileRoute, redirect } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { cookies } from "@/src/web/request";
import type { ReactNode } from "react";
import { useTranslations } from "use-intl";
import { CONSENT_POST_PATH } from "@/lib/ghl/external-auth-consent";
import { type HighLevelConsentView, highLevelConsentView } from "@/lib/ghl/external-auth-consent-page";
import { SESSION_COOKIE } from "@/lib/ghl/sso";
import { addressQuery } from "@/src/address-query";
import { headFromMetadata } from "@/src/web/metadata";
import { getTranslations } from "@/src/web/intl-server";

/**
 * The HighLevel External Authentication consent screen. It renders
 * lib/ghl/external-auth-consent-page.ts.
 * GET /api/ext-auth/authorize sends people here with a signed request token; Allow and
 * Cancel post to /api/ext-auth/consent (lib/ghl/external-auth-consent.ts).
 */
const getHighLevelConsentPage = createServerFn({ method: "GET" })
	.validator((data: { query: string }) => data)
	.handler(async ({ data }): Promise<{ tabTitle: string } & Exclude<HighLevelConsentView, { view: "signIn" }>> => {
		const jar = await cookies();
		const view = await highLevelConsentView({
			query: data.query,
			cookie: jar.get(SESSION_COOKIE)?.value,
			postTo: CONSENT_POST_PATH,
		});
		if (view.view === "signIn") throw redirect({ href: view.href });
		const t = await getTranslations("publicPages.ghlExtAuthConsent");
		return { tabTitle: t("tabTitle", { site: view.site }), ...view };
	});

export const Route = createFileRoute("/oauth/highlevel")({
	// A change to the request in the address is a new request to check and sign.
	loaderDeps: ({ search }) => ({ search }),
	// The signed request token is read from the address as written (src/address-query.ts).
	loader: ({ location }) => getHighLevelConsentPage({ data: { query: addressQuery(location) } }),
	// A ticket is signed for one visit. A page kept from an earlier one is not shown again.
	gcTime: 0,
	head: ({ loaderData }) =>
		headFromMetadata({ title: loaderData?.tabTitle, robots: { index: false, follow: false } }),
	component: HighLevelConsentPage,
});

function HighLevelConsentPage() {
	const t = useTranslations("publicPages.ghlExtAuthConsent");
	const data = Route.useLoaderData();

	if (data.view === "expired") {
		return (
			<Shell>
				<h1 className="text-5 font-semibold mb-2">{t("expiredTitle")}</h1>
				<p className="text-gray-11">{t("expired")}</p>
			</Shell>
		);
	}

	if (data.view === "notConfigured") {
		return (
			<Shell>
				<h1 className="text-5 font-semibold mb-2">{t("notConfigured")}</h1>
				<p className="text-gray-11">{t("cannotSign")}</p>
			</Shell>
		);
	}

	if (data.view === "signInAgain") {
		return (
			<Shell>
				<h1 className="text-5 font-semibold mb-2">{t("signInAgainTitle", { site: data.site })}</h1>
				<p className="text-gray-11 mb-6">{t("signInAgain")}</p>
				<a
					href={data.href}
					className="block w-full rounded-lg bg-gray-2 px-4 py-2 text-center text-2 font-medium text-gray-12 hover:bg-gray-3"
				>
					{t("signInAgainButton")}
				</a>
			</Shell>
		);
	}

	return (
		<Shell>
			<h1 className="text-5 font-semibold mb-1">{t("title", { site: data.site })}</h1>
			<p className="text-2 text-gray-11 mb-5">
				{t.rich("intro", {
					site: data.site,
					host: data.redirectHost,
					strong: (chunks) => <strong className="text-gray-11 break-all">{chunks}</strong>,
				})}
			</p>
			{data.account ? (
				<p className="text-2 text-gray-11 mb-4">
					{t.rich("signedInAs", {
						account: data.account,
						strong: (chunks) => <strong className="break-all">{chunks}</strong>,
					})}
				</p>
			) : null}
			<p className="text-2 font-medium mb-2">{t("willBeAbleTo")}</p>
			<ul className="list-disc pl-5 space-y-2 text-2 text-gray-11 mb-6">
				<li>{t("seeAccount")}</li>
			</ul>
			<p className="text-1 text-gray-11 mb-6">{t("trustNote")}</p>
			<form method="post" action={data.postTo} className="flex gap-3">
				<input type="hidden" name="request" value={data.request} />
				<input type="hidden" name="ticket" value={data.ticket} />
				<button
					type="submit"
					name="decision"
					value="deny"
					className="flex-1 rounded-lg border border-gray-6 bg-gray-1 px-4 py-2 text-2 font-medium hover:bg-gray-2"
				>
					{t("cancel")}
				</button>
				<button
					type="submit"
					name="decision"
					value="approve"
					className="flex-1 rounded-lg bg-gray-2 px-4 py-2 text-2 font-medium text-gray-12 hover:bg-gray-3"
				>
					{t("allow")}
				</button>
			</form>
		</Shell>
	);
}

function Shell({ children }: { children: ReactNode }) {
	return (
		<main className="min-h-screen bg-gray-1 text-gray-12 antialiased">
			<div className="mx-auto max-w-md px-4 py-16">
				<div className="rounded-2xl border border-gray-6 bg-gray-1 p-6 shadow-sm">{children}</div>
			</div>
		</main>
	);
}
