"use client";

import dynamic from "@/src/web/dynamic";
import { useTranslations } from "use-intl";
import { useEffect, useState } from "react";
import { loadLocalDocument } from "../lib/local/document-idb";

function LoadingNote({ which }: { which: "document" | "spreadsheet" | "editor" }) {
	const t = useTranslations("editorMisc.documentLoader");
	return (
		<div data-document-root>
			<div className="document-index">
				<p className="document-muted">{t(which)}</p>
			</div>
		</div>
	);
}

const DocumentEditorClient = dynamic(
	() =>
		import("./document-editor-client").then((m) => m.DocumentEditorClient),
	{
		ssr: false,
		loading: () => <LoadingNote which="document" />,
	},
);

const SheetEditorClient = dynamic(
	() => import("./sheet-editor-client").then((m) => m.SheetEditorClient),
	{
		ssr: false,
		loading: () => <LoadingNote which="spreadsheet" />,
	},
);

export function DocumentEditorLoader({ documentId }: { documentId: string }) {
	const [kind, setKind] = useState<"pages" | "workbook" | null>(null);

	useEffect(() => {
		let cancelled = false;
		void (async () => {
			const rec = await loadLocalDocument(documentId);
			if (cancelled) return;
			if (rec && "kind" in rec && rec.kind === "workbook") {
				setKind("workbook");
			} else {
				setKind("pages");
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [documentId]);

	if (!kind) {
		return <LoadingNote which="editor" />;
	}

	if (kind === "workbook") {
		return <SheetEditorClient documentId={documentId} />;
	}
	return <DocumentEditorClient documentId={documentId} />;
}
