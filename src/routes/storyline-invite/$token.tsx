import { createFileRoute } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import { StorylineInviteAcceptClient } from "@/app/(invites)/storyline-invite/[token]/storyline-invite-accept-client";

/** /storyline-invite/<token>: accept a shared storyline. The button sends the token to the API, which checks it. */
export const Route = createFileRoute("/storyline-invite/$token")({
	component: StorylineInvitePage,
});

function StorylineInvitePage() {
	const { token } = Route.useParams();
	const t = useTranslations("appPages.shareInvite.storyline");
	return (
		<main className="min-h-screen flex items-center justify-center p-6 bg-gray-1">
			<div className="max-w-md w-full flex flex-col gap-4">
				<h1 className="text-5 font-semibold text-gray-12">{t("title")}</h1>
				<p className="text-3 text-gray-11">{t("body")}</p>
				<StorylineInviteAcceptClient token={token} />
			</div>
		</main>
	);
}
