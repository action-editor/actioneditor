import { createFileRoute, redirect } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useTranslations } from "use-intl";
import { TeamInviteAcceptClient } from "@/app/(invites)/team/invite/[token]/invite-client";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * /team/invite/<token>: join a team. Only for a signed-in account; anyone
 * else signs in first and comes back. The page says which state the invite
 * is in and, for a live one, who it was written for.
 */
const getTeamInvite = createServerFn({ method: "GET" })
	.validator((data: { token: string }) => data)
	.handler(async ({ data }) => {
		const { token } = data;
		const userId = await getCookieUserId();
		if (!userId) {
			throw redirect({ href: `/login?next=${encodeURIComponent(`/team/invite/${token}`)}` });
		}

		const supabase = getServiceSupabase();
		const { data: invite } = await supabase
			.from("team_invites")
			.select("id, expires_at, used_at, revoked_at, identifier_hint")
			.eq("token", token)
			.maybeSingle();

		if (!invite) return { state: "notFound" as const, identifierHint: null };
		if (invite.revoked_at) return { state: "revoked" as const, identifierHint: null };
		if (invite.used_at) return { state: "used" as const, identifierHint: null };
		if (invite.expires_at && new Date(invite.expires_at as string).getTime() < Date.now()) {
			return { state: "expired" as const, identifierHint: null };
		}
		return {
			state: "live" as const,
			identifierHint: typeof invite.identifier_hint === "string" ? invite.identifier_hint : null,
		};
	});

export const Route = createFileRoute("/team/invite/$token")({
	loader: ({ params }) => getTeamInvite({ data: { token: params.token } }),
	component: TeamInvitePage,
});

function TeamInvitePage() {
	const { token } = Route.useParams();
	const { state, identifierHint } = Route.useLoaderData();
	const t = useTranslations("publicPages.inviteTeam");
	const signIn = t("signIn");

	if (state === "notFound") {
		return <InviteState title={t("notFoundTitle")} detail={t("notFoundDetail")} signIn={signIn} />;
	}
	if (state === "revoked") {
		return <InviteState title={t("revokedTitle")} detail={t("revokedDetail")} signIn={signIn} />;
	}
	if (state === "used") {
		return <InviteState title={t("usedTitle")} detail={t("usedDetail")} signIn={signIn} />;
	}
	if (state === "expired") {
		return <InviteState title={t("expiredTitle")} detail={t("expiredDetail")} signIn={signIn} />;
	}

	return (
		<div className="min-h-screen bg-gray-1 flex items-center justify-center px-4">
			<div className="max-w-md w-full rounded-2xl border border-gray-6 bg-gray-1 p-8 flex flex-col gap-4">
				<h1 className="text-6 font-bold text-gray-12">{t("title")}</h1>
				<p className="text-2 text-gray-11">{t("body")}</p>
				{identifierHint ? <p className="text-1 text-gray-11">{t("inviteFor", { who: identifierHint })}</p> : null}
				<TeamInviteAcceptClient token={token} />
			</div>
		</div>
	);
}

function InviteState({ title, detail, signIn }: { title: string; detail: string; signIn: string }) {
	return (
		<div className="min-h-screen bg-gray-1 flex items-center justify-center px-4">
			<div className="max-w-md w-full rounded-2xl border border-gray-6 bg-gray-1 p-8 flex flex-col gap-3">
				<h1 className="text-6 font-bold text-gray-12">{title}</h1>
				<p className="text-2 text-gray-11">{detail}</p>
				<a href="/login?next=/app" className="text-2 text-indigo-11 font-semibold">
					{signIn}
				</a>
			</div>
		</div>
	);
}
