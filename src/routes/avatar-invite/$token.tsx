import { createFileRoute } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import { AvatarInviteAcceptClient } from "@/app/(invites)/avatar-invite/[token]/avatar-invite-accept-client";

/** /avatar-invite/<token>: accept a shared avatar. The button sends the token to the API, which checks it. */
export const Route = createFileRoute("/avatar-invite/$token")({
	component: AvatarInvitePage,
});

function AvatarInvitePage() {
	const { token } = Route.useParams();
	const t = useTranslations("appPages.shareInvite.avatar");
	return (
		<main className="min-h-screen flex items-center justify-center p-6 bg-gray-1">
			<div className="max-w-md w-full flex flex-col gap-4">
				<h1 className="text-5 font-semibold text-gray-12">{t("title")}</h1>
				<p className="text-3 text-gray-11">{t("body")}</p>
				<AvatarInviteAcceptClient token={token} />
			</div>
		</main>
	);
}
