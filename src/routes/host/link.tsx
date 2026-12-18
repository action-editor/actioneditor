import { createFileRoute, redirect } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import type { ReactNode } from "react";
import { useTranslations } from "use-intl";
import { readFirstPartyInternalUserId } from "@/lib/auth/first-party-session";
import { signState, verifyState } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import { LINK_COOKIE, prepareLinkConfirm, supabaseLinkDeps } from "@/integrations/hosts";
import { cookies } from "@/src/web/request";
import { getTranslations } from "@/src/web/intl-server";

/**
 * Step c of own-account linking (integrations/hosts/link.ts): asks the signed-in
 * account whether to link the WordPress user named in this browser's link
 * request. The request is the ae_host_link cookie (HttpOnly, Path=/host/link) set
 * by POST /api/hosts/link/start; the URL carries nothing, and an old
 * `?t=` ticket is ignored. The form posts to /api/hosts/link/confirm with
 * `ticket` (signed for this account and this cookie), `site` (the host the
 * person types) and `decision`. Must never be framed: the frame rule lives in
 * lib/supabase/middleware.ts (same as /oauth/).
 *
 * The server function reads the cookie and the session itself, and answers
 * with which of the page's states to show and only what that state shows.
 */
const getWordpressLinkPage = createServerFn({ method: "GET" }).handler(async () => {
	const tabTitle = (await getTranslations("publicPages.wpLink"))("tabTitle");
	const linkCookie = (await cookies()).get(LINK_COOKIE)?.value ?? "";
	if (!linkCookie) return { tabTitle, view: "nothing" as const };

	const userId = await readFirstPartyInternalUserId();
	if (!userId) throw redirect({ href: `/login?next=${encodeURIComponent("/host/link")}` });

	let result: Awaited<ReturnType<typeof prepareLinkConfirm>>;
	try {
		result = await prepareLinkConfirm(supabaseLinkDeps(), {
			linkCookie,
			userId,
			nowMs: Date.now(),
			sign: signState,
			verify: verifyState,
		});
	} catch {
		return { tabTitle, view: "unavailable" as const };
	}
	if (!result.ok) return { tabTitle, view: "refused" as const, message: result.message };

	const { site, hostUser: wpUser, alreadyLinked, replacesOtherAccount, typeToConfirm, confirmTicket } = result.value;
	return {
		tabTitle,
		view: "confirm" as const,
		site: { url: site.url, name: site.name },
		wpUser: { id: wpUser.id, role: wpUser.role, name: wpUser.name },
		alreadyLinked,
		replacesOtherAccount,
		typeToConfirm,
		confirmTicket,
		email: await accountEmail(userId),
	};
});

async function accountEmail(userId: string): Promise<string | null> {
	try {
		const { data } = await getServiceSupabase().from("users").select("email").eq("id", userId).maybeSingle();
		return typeof data?.email === "string" ? data.email : null;
	} catch {
		return null;
	}
}

export const Route = createFileRoute("/host/link")({
	// Only whether an old `?t=` ticket is in the address matters: it changes one sentence.
	validateSearch: (search: Record<string, unknown>) => ({
		t: search.t === undefined ? undefined : String(search.t),
	}),
	loader: () => getWordpressLinkPage(),
	head: ({ loaderData }) => ({
		meta: [
			...(loaderData ? [{ title: loaderData.tabTitle }] : []),
			{ name: "robots", content: "noindex, nofollow" },
			{ name: "referrer", content: "no-referrer" },
		],
	}),
	component: WordpressLinkPage,
});

function WordpressLinkPage() {
	const t = useTranslations("publicPages.wpLink");
	const page = Route.useLoaderData();
	const search = Route.useSearch();

	if (page.view === "nothing") {
		return (
			<Shell>
				<h1 className="text-5 font-semibold mb-2">{t("nothingTitle")}</h1>
				<p className="text-gray-11">
					{search.t !== undefined ? t("oldLink") : t("noRequest")} {t("pressAgain")}
				</p>
			</Shell>
		);
	}

	if (page.view === "unavailable") {
		return (
			<Shell>
				<h1 className="text-5 font-semibold mb-2">{t("unavailableTitle")}</h1>
				<p className="text-gray-11">{t("tryLater")}</p>
			</Shell>
		);
	}

	if (page.view === "refused") {
		return (
			<Shell>
				<h1 className="text-5 font-semibold mb-2">{t("couldNotLink")}</h1>
				<p className="text-gray-11">{page.message}</p>
			</Shell>
		);
	}

	const { site, wpUser, alreadyLinked, replacesOtherAccount, typeToConfirm, confirmTicket, email } = page;
	const wpName = wpUser.name ?? t("wpUserNumber", { id: String(wpUser.id) });

	if (alreadyLinked || !confirmTicket) {
		return (
			<Shell>
				<h1 className="text-5 font-semibold mb-2">{t("alreadyTitle")}</h1>
				<p className="text-gray-11">
					{t.rich(email ? "alreadyBodyEmail" : "alreadyBody", {
						name: wpName,
						site: site.url,
						email: email ?? "",
						b: (chunks) => <strong>{chunks}</strong>,
						url: (chunks) => <strong className="break-all">{chunks}</strong>,
					})}
				</p>
			</Shell>
		);
	}

	return (
		<Shell>
			<h1 className="text-5 font-semibold mb-4">{t("askTitle")}</h1>
			<p className="text-2 text-red-12 bg-red-2 border border-red-6 rounded-lg px-3 py-2 mb-4">
				{t.rich(email ? "warningEmail" : "warning", {
					name: wpName,
					site: site.url,
					email: email ?? "",
					user: (chunks) => <strong className="break-words">{chunks}</strong>,
					url: (chunks) => <strong className="break-all">{chunks}</strong>,
					b: (chunks) => <strong>{chunks}</strong>,
				})}
			</p>
			<dl className="text-2 mb-5 space-y-3">
				<div>
					<dt className="text-gray-11">{t("wpSite")}</dt>
					<dd className="font-medium break-all">
						{site.url}
						{site.name ? <span className="text-gray-11 font-normal"> ({site.name})</span> : null}
					</dd>
				</div>
				<div>
					<dt className="text-gray-11">{t("wpUser")}</dt>
					<dd className="font-medium break-words">
						{wpName} <span className="text-gray-11 font-normal">· {wpUser.role}</span>
					</dd>
				</div>
				<div>
					<dt className="text-gray-11">{t("aeAccount")}</dt>
					<dd className="font-medium break-all">{email ?? t("thisAccount")}</dd>
				</div>
			</dl>
			{replacesOtherAccount ? (
				<p className="text-2 text-amber-12 bg-amber-2 border border-amber-6 rounded-lg px-3 py-2 mb-3">
					{t("replaces")}
				</p>
			) : null}
			<p className="text-1 text-gray-11 mb-4">{t("onlyIf")}</p>
			<form method="post" action="/api/hosts/link/confirm">
				<input type="hidden" name="ticket" value={confirmTicket} />
				<label className="block text-2 mb-4">
					<span className="block mb-1">
						{t.rich("typeAddress", {
							address: typeToConfirm,
							b: (chunks) => <strong className="break-all">{chunks}</strong>,
						})}
					</span>
					<input
						name="site"
						type="text"
						autoComplete="off"
						autoCapitalize="none"
						spellCheck={false}
						className="w-full rounded-lg border border-gray-6 px-3 py-2 text-2"
					/>
				</label>
				<div className="flex gap-3">
					<button
						type="submit"
						name="decision"
						value="cancel"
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
						{t("link")}
					</button>
				</div>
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
