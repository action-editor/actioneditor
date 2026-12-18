import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { Suspense } from "react";
import { useTranslations } from "use-intl";
import documentCss from "@/app/(workspace)/document/document.css?url";
import { OpenRemoteClient } from "@/src/browser-only";
import { getTranslations } from "@/src/web/intl-server";

/**
 * /document/open?…: copies a document from another place into this browser and
 * opens it. The page does the work; the server only gives the tab's title and
 * description in the reader's language.
 */
const getOpenRemoteHead = createServerFn({ method: "GET" }).handler(async () => {
	const t = await getTranslations("documentEditor.openPage");
	return { title: t("title"), description: t("description") };
});

export const Route = createFileRoute("/document/open")({
	loader: () => getOpenRemoteHead(),
	head: ({ loaderData }) => ({
		meta: loaderData ? [{ title: loaderData.title }, { name: "description", content: loaderData.description }] : [],
		links: [{ rel: "stylesheet", href: documentCss }],
	}),
	component: OpenRemoteDocumentPage,
});

function OpenRemoteDocumentPage() {
	const t = useTranslations("documentEditor.openPage");
	return (
		<Suspense
			fallback={
				<div data-document-root>
					<div className="document-index">
						<p className="document-muted">{t("opening")}</p>
					</div>
				</div>
			}
		>
			<OpenRemoteClient />
		</Suspense>
	);
}
