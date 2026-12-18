import { createFileRoute } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import { InspirationInviteAcceptClient } from "@/app/(invites)/inspiration-invite/[token]/inspiration-invite-accept-client";

/** /inspiration-invite/<token>: accept a shared inspiration library. The button sends the token to the API, which checks it. */
export const Route = createFileRoute("/inspiration-invite/$token")({
	component: InspirationInvitePage,
});

function InspirationInvitePage() {
	const { token } = Route.useParams();
	const t = useTranslations("appPages.shareInvite.inspiration");
	return (
		<main className="min-h-screen flex items-center justify-center p-6 bg-gray-1">
			<div className="max-w-md w-full flex flex-col gap-4">
				<h1 className="text-5 font-semibold text-gray-12">{t("title")}</h1>
				<p className="text-3 text-gray-11">{t("body")}</p>
				<InspirationInviteAcceptClient token={token} />
			</div>
		</main>
	);
}
