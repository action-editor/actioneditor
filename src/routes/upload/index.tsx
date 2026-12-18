import { createFileRoute } from "@tanstack/react-router";
import { Suspense } from "react";
import { useTranslations } from "use-intl";
import { UploadClient } from "@/src/browser-only";

/**
 * /upload?ut=<token>
 *
 * Standalone drop-off page behind a hosted upload link. Reached through
 * /upload/authorize, which verifies the signed token (and sets no session
 * cookie) — this page carries the token forward so its uploads can be charged
 * against that link's budget.
 *
 * Deliberately login-free: the whole point is that someone in a chat client can
 * be handed a URL and add footage to their account from any browser.
 */
export const Route = createFileRoute("/upload/")({
	component: UploadPage,
});

function UploadPage() {
	const t = useTranslations("appPages.common");
	return (
		<Suspense
			fallback={
				<div className="dark min-h-screen bg-gray-1 text-gray-11 flex items-center justify-center text-2">
					{t("loading")}
				</div>
			}
		>
			<UploadClient />
		</Suspense>
	);
}
