import { createFileRoute, redirect } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import type { ReactNode } from "react";
import { useTranslations } from "use-intl";
import { readFirstPartyInternalUserId } from "@/lib/auth/first-party-session";
import { signState } from "@/lib/ghl/sso";
import { makeConsentTicket, pickAuthorizeParams } from "@/lib/oauth/consent";
import { isOAuthScope, type PublicOAuthScope } from "@/lib/oauth/scopes";
import { appOAuthServer } from "@/lib/oauth/server-instance";
import { getServiceSupabase } from "@/lib/supabase/service";
import { addressQuery } from "@/src/address-query";
import { headFromMetadata } from "@/src/web/metadata";
import { getTranslations } from "@/src/web/intl-server";

/** The consent copy for each scope; lib/oauth/scopes.ts keeps the English. */
const SCOPE_KEYS = {
	mcp: "scopeMcp",
	"host:connect": "scopeHostConnect",
	"account:read": "scopeAccountRead",
	learn: "scopeLearn",
} as const satisfies Record<PublicOAuthScope, string>;

type ConsentView =
	/** The request cannot be honoured; `description` is the OAuth server's reason, null when it could not be asked. */
	| { view: "cannotConnect"; description: string | null }
	/** No signing key: a ticket cannot be made. */
	| { view: "notConfigured" }
	| {
			view: "consent";
			clientName: string;
			redirectHost: string;
			email: string | null;
			scopes: PublicOAuthScope[];
			/** The authorization request, posted back as it was asked. */
			params: [string, string][];
			/** Signed for this user and exactly these parameters. */
			ticket: string;
	  };

/**
 * The OAuth consent screen. GET /api/oauth/authorize sends people here with the
 * authorization request; the form posts back to /api/oauth/authorize with a
 * ticket signed for this user and exactly these parameters. Every client is
 * dynamically registered, so consent is always asked, never assumed.
 */
const getConsentPage = createServerFn({ method: "GET" })
	.validator((data: { query: string }) => data)
	.handler(async ({ data }): Promise<{ tabTitle: string } & ConsentView> => {
		const t = await getTranslations("publicPages.oauthConsent");
		const tabTitle = t("tabTitle");
		// A parameter given once is read; one given several times is left out.
		const raw = new URLSearchParams(data.query);
		const incoming = new URLSearchParams();
		for (const k of new Set(raw.keys())) {
			const values = raw.getAll(k);
			if (values.length === 1) incoming.set(k, values[0]);
		}
		const params = pickAuthorizeParams(incoming);

		const userId = await readFirstPartyInternalUserId();
		if (!userId) {
			throw redirect({ href: `/login?next=${encodeURIComponent(`/oauth/consent?${params.toString()}`)}` });
		}

		let check: Awaited<ReturnType<ReturnType<typeof appOAuthServer>["checkAuthorizeRequest"]>> | null = null;
		try {
			check = await appOAuthServer().checkAuthorizeRequest(params);
		} catch {
			check = null;
		}
		if (!check || !check.ok) {
			return { tabTitle, view: "cannotConnect", description: check ? check.description : null };
		}

		let ticket: string;
		try {
			ticket = makeConsentTicket(signState, userId, params);
		} catch {
			return { tabTitle, view: "notConfigured" };
		}

		const { client, redirectUri, scopes } = check.request;
		let email: string | null = null;
		try {
			const { data: account } = await getServiceSupabase().from("users").select("email").eq("id", userId).maybeSingle();
			email = typeof account?.email === "string" ? account.email : null;
		} catch {
			email = null;
		}
		return {
			tabTitle,
			view: "consent",
			clientName: client.clientName,
			redirectHost: new URL(redirectUri).host,
			email,
			scopes: scopes.filter(isOAuthScope),
			params: [...params.entries()],
			ticket,
		};
	});

export const Route = createFileRoute("/oauth/consent")({
	// A change to the request in the address is a new request to check and sign.
	loaderDeps: ({ search }) => ({ search }),
	// The request is read from the address as written (src/address-query.ts):
	// `state` and the PKCE challenge go back to the client exactly as it sent them.
	loader: ({ location }) => getConsentPage({ data: { query: addressQuery(location) } }),
	// A ticket is signed for one visit. A page kept from an earlier one is not shown again.
	gcTime: 0,
	head: ({ loaderData }) =>
		headFromMetadata({ title: loaderData?.tabTitle, robots: { index: false, follow: false } }),
	component: OAuthConsentPage,
});

function OAuthConsentPage() {
	const t = useTranslations("publicPages.oauthConsent");
	const data = Route.useLoaderData();

	if (data.view === "cannotConnect") {
		return (
			<Shell>
				<h1 className="text-5 font-semibold mb-2">{t("cannotConnect")}</h1>
				<p className="text-gray-11">{data.description ?? t("serverUnavailable")}</p>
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

	const { clientName, redirectHost, email, scopes, params, ticket } = data;
	return (
		<Shell>
			<h1 className="text-5 font-semibold mb-1">
				{t.rich("allowTitle", {
					client: clientName,
					name: (chunks) => <span className="break-words">{chunks}</span>,
				})}
			</h1>
			<p className="text-2 text-gray-11 mb-5">
				{/* A site connection (host:connect) has its address checked once allowed (docs/hosts/PROTOCOL.md);
				    no client's maker can be checked, so neither text calls the app verified. */}
				{t.rich(scopes.includes("host:connect") ? "selfNamedSite" : "selfNamed", {
					host: redirectHost,
					strong: (chunks) => <strong className="text-gray-11 break-all">{chunks}</strong>,
				})}
			</p>
			{email ? (
				<p className="text-2 text-gray-11 mb-4">
					{t.rich("signedInAs", { email, strong: (chunks) => <strong>{chunks}</strong> })}
				</p>
			) : null}
			<p className="text-2 font-medium mb-2">{t("willBeAbleTo")}</p>
			<ul className="list-disc pl-5 space-y-2 text-2 text-gray-11 mb-6">
				{scopes.map((s) => (
					<li key={s}>{t(SCOPE_KEYS[s])}</li>
				))}
			</ul>
			<p className="text-1 text-gray-11 mb-6">{t("trustNote")}</p>
			<form method="post" action="/api/oauth/authorize" className="flex gap-3">
				{params.map(([k, v]) => (
					<input key={k} type="hidden" name={k} value={v} />
				))}
				<input type="hidden" name="ticket" value={ticket} />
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
