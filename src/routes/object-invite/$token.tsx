import { createFileRoute } from "@tanstack/react-router";
import { useTranslations } from "use-intl";
import { ObjectInviteAcceptClient } from "@/app/(invites)/object-invite/[token]/object-invite-accept-client";

/** /object-invite/<token>: accept a shared object. The button sends the token to the API, which checks it. */
export const Route = createFileRoute("/object-invite/$token")({
	component: ObjectInvitePage,
});

function ObjectInvitePage() {
	const { token } = Route.useParams();
	const t = useTranslations("appPages.shareInvite.object");
	return (
		<main className="min-h-screen flex items-center justify-center p-6 bg-gray-1">
			<div className="max-w-md w-full flex flex-col gap-4">
				<h1 className="text-5 font-semibold text-gray-12">{t("title")}</h1>
				<p className="text-3 text-gray-11">{t("body")}</p>
				<ObjectInviteAcceptClient token={token} />
			</div>
		</main>
	);
}
