import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import documentCss from "@/app/(workspace)/document/document.css?url";
import { DocumentIndexLoader } from "@/app/(workspace)/document/document-index-loader";
import { getTranslations } from "@/src/web/intl-server";

/**
 * /document: the documents kept in this browser. The page reads them itself;
 * the server only gives the tab's title and description in the reader's language.
 */
const getDocumentIndexHead = createServerFn({ method: "GET" }).handler(async () => {
	const t = await getTranslations("documentEditor.indexPage");
	return { title: t("title"), description: t("description") };
});

export const Route = createFileRoute("/document/")({
	loader: () => getDocumentIndexHead(),
	head: ({ loaderData }) => ({
		meta: loaderData ? [{ title: loaderData.title }, { name: "description", content: loaderData.description }] : [],
		links: [{ rel: "stylesheet", href: documentCss }],
	}),
	component: DocumentIndexLoader,
});
