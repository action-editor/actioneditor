"use client";

import dynamic from "@/src/web/dynamic";
import { useTranslations } from "use-intl";

function LoadingLibrary() {
	const t = useTranslations("documentEditor.indexLoader");
	return (
		<div data-document-root>
			<div className="document-index">
				<p className="document-muted">{t("loading")}</p>
			</div>
		</div>
	);
}

const DocumentIndexClient = dynamic(
	() => import("./document-index-client").then((m) => m.DocumentIndexClient),
	{
		ssr: false,
		loading: () => <LoadingLibrary />,
	},
);

export function DocumentIndexLoader() {
	return <DocumentIndexClient />;
}
