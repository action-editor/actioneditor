"use client";

import Link from "@/src/web/link";
import { useTranslations } from "use-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ExportMenu } from "../components/export-menu";
import { FabricStage } from "../components/fabric-stage";
import { InsertToolbar } from "../components/insert-toolbar";
import { InspectorPanel } from "../components/inspector-panel";
import { LocalPrivacyBanner } from "../components/local-privacy-banner";
import { PageSizeControls } from "../components/page-size-controls";
import { PagesRail } from "../components/pages-rail";
import { exportDocumentToDocxBlob } from "../lib/docx/export-docx";
import { downloadBlob } from "../lib/io/download-blob";
import { openLocalOfficeFile } from "../lib/io/open-local-file";
import {
	canSaveRemoteSource,
	remoteSaveFileName,
} from "../lib/io/remote-source";
import { uploadEditedFileToRemoteSource } from "../lib/io/save-remote-source";
import {
	loadLocalAssetBlob,
	saveLocalDocument,
} from "../lib/local/document-idb";
import { runLocalOcr } from "../lib/ocr/run-local-ocr";
import { exportDocumentToPdfBlob } from "../lib/pdf/export-pdf";
import { exportDocumentToPptxBlob } from "../lib/pptx/export-pptx";
import { useDocumentStore } from "../lib/store/document-store";

type Props = {
	documentId: string;
};

const ACCEPT =
	".pdf,.doc,.docx,.ppt,.pptx,.txt,.md,.markdown,application/pdf,text/plain,text/markdown,application/msword,application/vnd.openxmlformats-officedocument.wordprocessingml.document,application/vnd.ms-powerpoint,application/vnd.openxmlformats-officedocument.presentationml.presentation";

export function DocumentEditorClient({ documentId }: Props) {
	const t = useTranslations("editorMisc.documentEditor");
	const fileInputRef = useRef<HTMLInputElement | null>(null);
	const [booting, setBooting] = useState(true);

	const document = useDocumentStore((s) => s.document);
	const activePageId = useDocumentStore((s) => s.activePageId);
	const selectedElementIds = useDocumentStore((s) => s.selectedElementIds);
	const statusMessage = useDocumentStore((s) => s.statusMessage);
	const busy = useDocumentStore((s) => s.busy);
	const dirty = useDocumentStore((s) => s.dirty);
	const canvasEpoch = useDocumentStore((s) => s.canvasEpoch);

	const setBusy = useDocumentStore((s) => s.setBusy);
	const setStatus = useDocumentStore((s) => s.setStatus);
	const setDocument = useDocumentStore((s) => s.setDocument);
	const newBlank = useDocumentStore((s) => s.newBlank);
	const loadFromIdb = useDocumentStore((s) => s.loadFromIdb);
	const persist = useDocumentStore((s) => s.persist);
	const setPageSize = useDocumentStore((s) => s.setPageSize);
	const setTitle = useDocumentStore((s) => s.setTitle);
	const setActivePageId = useDocumentStore((s) => s.setActivePageId);
	const setSelectedElementIds = useDocumentStore(
		(s) => s.setSelectedElementIds,
	);
	const upsertElements = useDocumentStore((s) => s.upsertElements);
	const updateElement = useDocumentStore((s) => s.updateElement);
	const removeElements = useDocumentStore((s) => s.removeElements);
	const toggleElementFlow = useDocumentStore((s) => s.toggleElementFlow);
	const duplicateSelected = useDocumentStore((s) => s.duplicateSelected);
	const addPage = useDocumentStore((s) => s.addPage);
	const deletePage = useDocumentStore((s) => s.deletePage);
	const movePage = useDocumentStore((s) => s.movePage);
	const addTextBox = useDocumentStore((s) => s.addTextBox);
	const addShape = useDocumentStore((s) => s.addShape);
	const addFormControl = useDocumentStore((s) => s.addFormControl);
	const addImageFile = useDocumentStore((s) => s.addImageFile);

	useEffect(() => {
		let cancelled = false;
		void (async () => {
			setBooting(true);
			const existing = await loadFromIdb(documentId);
			if (cancelled) return;
			if (!existing) {
				newBlank(documentId);
			}
			setBooting(false);
		})();
		return () => {
			cancelled = true;
		};
	}, [documentId, loadFromIdb, newBlank]);

	const selected = useMemo(() => {
		if (!document) return [];
		const set = new Set(selectedElementIds);
		return document.elements.filter((el) => set.has(el.id));
	}, [document, selectedElementIds]);

	const onOpenLocal = useCallback(
		async (file: File) => {
			setBusy(true, t("openingLocal"));
			try {
				const result = await openLocalOfficeFile(file, {
					documentId,
					onProgress: (p) => setStatus(p.message),
				});
				if (result.kind !== "pages") {
					setStatus(t("isSpreadsheet"));
					return;
				}
				setDocument(result.document, { dirty: true });
				await persist();
				setStatus(
					t("openedLocally", {
						name: file.name,
						count: result.document.pages.length,
					}),
				);
			} catch (err) {
				console.error(err);
				setStatus(
					err instanceof Error
						? t("openFailedWith", { message: err.message })
						: t("openFailed"),
				);
			} finally {
				setBusy(false);
			}
		},
		[documentId, persist, setBusy, setDocument, setStatus, t],
	);

	const onOcrActivePage = useCallback(async () => {
		if (!document || !activePageId) return;
		const page = document.pages.find((p) => p.id === activePageId);
		let blob: Blob | null = null;
		if (page?.underlay) {
			const meta = document.assets.find((a) => a.id === page.underlay?.assetId);
			blob = await loadLocalAssetBlob(
				document.id,
				page.underlay.assetId,
				meta?.mime ?? "image/png",
			);
		} else {
			// Rasterize the visible canvas as OCR source when no underlay exists.
			const canvasEl = globalThis.document.querySelector(
				"[data-document-root] .document-stage-frame canvas",
			) as HTMLCanvasElement | null;
			if (canvasEl) {
				blob = await new Promise<Blob | null>((resolve) =>
					canvasEl.toBlob((b) => resolve(b), "image/png"),
				);
			}
		}
		if (!blob) {
			setStatus(t("ocrNeedsImage"));
			return;
		}

		setBusy(true, t("ocrRunning"));
		try {
			const result = await runLocalOcr({
				image: blob,
				pageId: activePageId,
				onProgress: (p) =>
					setStatus(
						t("ocrProgress", {
								status: p.status,
								percent: Math.round(p.progress * 100),
							}),
					),
			});
			upsertElements(result.elements, { resync: true });
			await persist();
			setStatus(t("ocrAdded", { count: result.elements.length }));
		} catch (err) {
			console.error(err);
			setStatus(
				err instanceof Error
					? t("ocrFailedWith", { message: err.message })
					: t("ocrFailed"),
			);
		} finally {
			setBusy(false);
		}
	}, [activePageId, document, persist, setBusy, setStatus, t, upsertElements]);

	const onExport = useCallback(
		async (format: "pdf" | "docx" | "pptx") => {
			if (!document) return;
			setBusy(true, t("exporting", { format }));
			try {
				let blob: Blob;
				if (format === "pdf") blob = await exportDocumentToPdfBlob(document);
				else if (format === "docx")
					blob = await exportDocumentToDocxBlob(document);
				else blob = await exportDocumentToPptxBlob(document);
				downloadBlob(blob, `${document.title || "document"}.${format}`);
				setStatus(t("downloaded", { format }));
			} catch (err) {
				console.error(err);
				setStatus(
					err instanceof Error ? err.message : t("exportFailed", { format }),
				);
			} finally {
				setBusy(false);
			}
		},
		[document, setBusy, setStatus, t],
	);

	const onSaveToMyFiles = useCallback(async () => {
		if (
			!document?.remoteSource ||
			!canSaveRemoteSource(document.remoteSource)
		) {
			return;
		}
		setBusy(true, t("savingMyFiles"));
		try {
			await persist();
			const blob = await exportDocumentToDocxBlob(document);
			const name = remoteSaveFileName(
				document.remoteSource,
				document.title,
				"docx",
			);
			const file = new File([blob], name, {
				type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
			});
			let notice: string | undefined;
			const remoteSource = await uploadEditedFileToRemoteSource({
				file,
				remote: document.remoteSource,
				onNotice: (line) => {
					notice = line;
				},
			});
			const next = { ...document, remoteSource };
			setDocument(next, { dirty: false });
			await saveLocalDocument(next);
			setStatus(notice ?? t("savedMyFiles", { name }));
		} catch (err) {
			console.error(err);
			setStatus(
				err instanceof Error
					? err.message
					: t("saveMyFilesFailed"),
			);
		} finally {
			setBusy(false);
		}
	}, [document, persist, setBusy, setDocument, setStatus, t]);

	if (booting || !document || !activePageId) {
		return (
			<div data-document-root>
				<LocalPrivacyBanner />
				<div className="document-index">
					<p className="document-muted">{t("loading")}</p>
				</div>
			</div>
		);
	}

	return (
		<div data-document-root>
			<div className="document-shell">
				<LocalPrivacyBanner />
				<header className="document-toolbar">
					<Link href="/document" className="document-btn ghost">
						{t("backLibrary")}
					</Link>
					<input
						aria-label={t("titleLabel")}
						value={document.title}
						onChange={(e) => setTitle(e.target.value)}
						style={{
							border: "1px solid var(--gray-8)",
							borderRadius: "var(--radius-3)",
							padding: "0.35rem 0.55rem",
							minWidth: "12rem",
							background: "var(--gray-1)",
						}}
					/>
					<span className="grow" />
					<PageSizeControls
						value={document.pageSize}
						onChange={setPageSize}
						disabled={busy}
					/>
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
					<button
						type="button"
						className="document-btn"
						disabled={busy}
						onClick={() => fileInputRef.current?.click()}
					>
						{t("openLocalFile")}
					</button>
					<button
						type="button"
						className="document-btn"
						disabled={busy}
						onClick={() => void onOcrActivePage()}
					>
						{t("ocrPage")}
					</button>
					<ExportMenu disabled={busy} onExport={(f) => void onExport(f)} />
					{canSaveRemoteSource(document.remoteSource) ? (
						<button
							type="button"
							className="document-btn"
							disabled={busy}
							onClick={() => void onSaveToMyFiles()}
						>
							{t("saveMyFiles")}
						</button>
					) : null}
					<button
						type="button"
						className="document-btn primary"
						disabled={busy || !dirty}
						onClick={() => void persist()}
					>
						{t("saveOnDevice")}
					</button>
				</header>

				<InsertToolbar
					disabled={busy}
					onAddText={addTextBox}
					onAddImage={(file) => void addImageFile(file)}
					onAddCheckbox={() => addFormControl("checkbox")}
					onAddTextField={() => addFormControl("textfield")}
					onAddHLine={() => addFormControl("hline")}
					onAddRect={() => addShape("rect")}
					onAddEllipse={() => addShape("ellipse")}
					onAddLine={() => addShape("line")}
					onAddPath={() => addShape("path")}
					onDuplicate={duplicateSelected}
				/>

				<div className="document-workspace">
					<PagesRail
						pages={document.pages}
						activePageId={activePageId}
						onSelect={setActivePageId}
						onAdd={() => addPage(activePageId)}
						onDelete={deletePage}
						onMove={movePage}
					/>
					<div className="document-stage-wrap">
						<FabricStage
							document={document}
							activePageId={activePageId}
							canvasEpoch={canvasEpoch}
							onElementsCommit={(els) => upsertElements(els)}
							onSelectionChange={setSelectedElementIds}
						/>
						<p className="document-status" aria-live="polite">
							{busy ? t("working") : null}
							{statusMessage ??
								t("ready")}
							{document.processingLocale === "browser-local"
								? " · processingLocale=browser-local"
								: null}
						</p>
					</div>
					<InspectorPanel
						pageSize={document.pageSize}
						selected={selected}
						onToggleFlow={toggleElementFlow}
						onRemove={removeElements}
						onUpdate={(id, patch) => updateElement(id, patch)}
					/>
				</div>
			</div>
		</div>
	);
}
