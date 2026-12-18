"use client";

import Link from "@/src/web/link";
import { useRouter } from "@/src/web/navigation";
import { useTranslations } from "use-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { LocalPrivacyBanner } from "./components/local-privacy-banner";
import { openLocalOfficeFile } from "./lib/io/open-local-file";
import {
	deleteLocalDocument,
	listLocalDocuments,
	saveLocalDocument,
} from "./lib/local/document-idb";
import { createBlankDocument } from "./lib/model/create-document";
import { newId } from "./lib/model/ids";
import type { DocumentListItem } from "./lib/model/types";
import { createBlankWorkbook } from "./lib/sheet/create-workbook";

const ACCEPT =
	".pdf,.doc,.docx,.ppt,.pptx,.xls,.xlsx,.csv,.tsv,.tab,.txt,.md,.markdown,application/pdf,text/plain,text/markdown,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-powerpoint,application/vnd.openxmlformats-officedocument.presentationml.presentation,application/vnd.ms-excel,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv,text/tab-separated-values";

export function DocumentIndexClient() {
	const t = useTranslations("editorMisc.documentIndex");
	const router = useRouter();
	const fileInputRef = useRef<HTMLInputElement | null>(null);
	const [items, setItems] = useState<DocumentListItem[]>([]);
	const [status, setStatus] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);

	const refresh = useCallback(async () => {
		setItems(await listLocalDocuments());
	}, []);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	const onNewDoc = async () => {
		const doc = createBlankDocument({ id: newId("document") });
		await saveLocalDocument(doc);
		router.push(`/document/${doc.id}`);
	};

	const onNewSheet = async () => {
		const wb = createBlankWorkbook({ id: newId("workbook") });
		await saveLocalDocument(wb);
		router.push(`/document/${wb.id}`);
	};

	const onOpenLocal = async (file: File) => {
		setBusy(true);
		setStatus(t("opening", { name: file.name }));
		try {
			const result = await openLocalOfficeFile(file, {
				onProgress: (p) => setStatus(p.message),
			});
			if (result.kind === "workbook") {
				await saveLocalDocument(result.workbook);
				router.push(`/document/${result.workbook.id}`);
			} else {
				await saveLocalDocument(result.document);
				router.push(`/document/${result.document.id}`);
			}
		} catch (err) {
			console.error(err);
			setStatus(
				err instanceof Error
					? t("openFailedWith", { message: err.message })
					: t("openFailed"),
			);
			setBusy(false);
		}
	};

	return (
		<div data-document-root>
			<LocalPrivacyBanner />
			<main className="document-index">
				<h1>{t("title")}</h1>
				<p className="lede">
					{t("lede")}
				</p>

				<div className="document-actions">
					<button
						type="button"
						className="document-btn primary"
						disabled={busy}
						onClick={() => void onNewDoc()}
					>
						{t("newDocument")}
					</button>
					<button
						type="button"
						className="document-btn primary"
						disabled={busy}
						onClick={() => void onNewSheet()}
					>
						{t("newSheet")}
					</button>
					<button
						type="button"
						className="document-btn"
						disabled={busy}
						onClick={() => fileInputRef.current?.click()}
					>
						{t("openLocal")}
					</button>
					<input
						ref={fileInputRef}
						type="file"
						accept={ACCEPT}
						hidden
						onChange={(e) => {
							const file = e.target.files?.[0];
							e.target.value = "";
							if (file) void onOpenLocal(file);
						}}
					/>
				</div>

				{status ? <p className="document-muted">{status}</p> : null}

				<section aria-label={t("listLabel")}>
					<h2 style={{ fontSize: "var(--font-size-3)", margin: "1.5rem 0 0.35rem" }}>
						{t("onDevice")}
					</h2>
					{items.length === 0 ? (
						<p className="document-muted">
							{t("empty")}
						</p>
					) : (
						<div className="document-card-list">
							{items.map((item) => (
								<div key={item.id} className="document-card">
									<div
										style={{
											display: "flex",
											justifyContent: "space-between",
											gap: "0.75rem",
											alignItems: "start",
										}}
									>
										<div>
											<h2>
												<Link href={`/document/${item.id}`}>{item.title}</Link>
											</h2>
											<p>
												{item.kind === "workbook"
													? t("sheetCount", {
															count: item.unitCount ?? item.pageCount,
														})
													: t("pageCount", {
															count: item.unitCount ?? item.pageCount,
														})}
												{item.sourceName ? ` · ${item.sourceName}` : ""}
												{" · "}
												{new Date(item.updatedAt).toLocaleString()}
											</p>
										</div>
										<button
											type="button"
											className="document-btn"
											onClick={() =>
												void (async () => {
													await deleteLocalDocument(item.id);
													await refresh();
												})()
											}
										>
											{t("delete")}
										</button>
									</div>
								</div>
							))}
						</div>
					)}
				</section>
			</main>
		</div>
	);
}
