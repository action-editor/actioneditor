import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { DocumentEditorLoader } from "@/app/(workspace)/document/[documentId]/document-editor-loader";
import documentCss from "@/app/(workspace)/document/document.css?url";
import { getTranslations } from "@/src/web/intl-server";

/**
 * /document/<document id>: the editor on a document kept in this browser. The
 * page reads the document itself; the server only gives the tab's title and
 * description in the reader's language.
 */
const getDocumentHead = createServerFn({ method: "GET" })
	.validator((data: { documentId: string }) => data)
	.handler(async ({ data }) => {
		const t = await getTranslations("documentEditor.documentPage");
		return { title: t("title", { id: data.documentId }), description: t("description") };
	});

export const Route = createFileRoute("/document/$documentId")({
	loader: ({ params }) => getDocumentHead({ data: { documentId: params.documentId } }),
	head: ({ loaderData }) => ({
		meta: loaderData ? [{ title: loaderData.title }, { name: "description", content: loaderData.description }] : [],
		links: [{ rel: "stylesheet", href: documentCss }],
	}),
	component: DocumentEditorPage,
});

function DocumentEditorPage() {
	const { documentId } = Route.useParams();
	return <DocumentEditorLoader documentId={documentId} />;
}
