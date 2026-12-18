"use client";

import { Canvas, type FabricObject } from "fabric";
import { useTranslations } from "use-intl";
import { useEffect, useRef } from "react";
import {
	collectElementUpdatesFromCanvas,
	enterEditingPdfTextUnderShape,
	revealImportedPdfShape,
	revealImportedPdfText,
	syncPageToFabric,
} from "../lib/canvas/sync-page-to-fabric";
import { loadLocalAssetBlob } from "../lib/local/document-idb";
import { resolvePageSizePt } from "../lib/model/page-sizes";
import type { DocElement, DocumentModel } from "../lib/model/types";

type Props = {
	document: DocumentModel;
	activePageId: string;
	/** Bumps when the page structure changes (import, OCR, delete, page switch). */
	canvasEpoch: number;
	onElementsCommit: (elements: DocElement[]) => void;
	onSelectionChange: (elementIds: string[]) => void;
};

const DISPLAY_MAX_WIDTH = 900;

export function FabricStage({
	document,
	activePageId,
	canvasEpoch,
	onElementsCommit,
	onSelectionChange,
}: Props) {
	const t = useTranslations("documentEditor.fabricStage");
	const canvasElRef = useRef<HTMLCanvasElement | null>(null);
	const fabricRef = useRef<Canvas | null>(null);
	const objectUrlsRef = useRef<string[]>([]);
	const commitRef = useRef(onElementsCommit);
	const selectionRef = useRef(onSelectionChange);
	const documentRef = useRef(document);
	commitRef.current = onElementsCommit;
	selectionRef.current = onSelectionChange;
	documentRef.current = document;

	const page = document.pages.find((p) => p.id === activePageId);
	const underlay = page?.underlay;
	const pageSizePt = resolvePageSizePt(document.pageSize);
	const logicalWidth = pageSizePt.widthPt;
	const logicalHeight = pageSizePt.heightPt;
	const scale = DISPLAY_MAX_WIDTH / Math.max(1, logicalWidth);
	const displayWidth = Math.round(logicalWidth * scale);
	const displayHeight = Math.round(logicalHeight * scale);

	// Structural resync only — drag commits update the store without remounting Fabric.
	// biome-ignore lint/correctness/useExhaustiveDependencies: canvasEpoch gates intentional resyncs
	useEffect(() => {
		if (!canvasElRef.current || !page) return;

		const canvas = new Canvas(canvasElRef.current, {
			preserveObjectStacking: true,
			selection: true,
		});
		fabricRef.current = canvas;
		canvas.setDimensions({ width: displayWidth, height: displayHeight });
		canvas.setZoom(scale);

		const revokeUrls = () => {
			for (const url of objectUrlsRef.current) URL.revokeObjectURL(url);
			objectUrlsRef.current = [];
		};

		const loadAssetUrl = async (assetId: string) => {
			const doc = documentRef.current;
			const meta = doc.assets.find((a) => a.id === assetId);
			const blob = await loadLocalAssetBlob(
				doc.id,
				assetId,
				meta?.mime ?? "application/octet-stream",
			);
			if (!blob) return null;
			const url = URL.createObjectURL(blob);
			objectUrlsRef.current.push(url);
			return url;
		};

		let cancelled = false;
		const pageElements = documentRef.current.elements.filter(
			(el) => el.pageId === activePageId,
		);

		void (async () => {
			await syncPageToFabric(canvas, {
				documentId: documentRef.current.id,
				page,
				elements: pageElements,
				width: logicalWidth,
				height: logicalHeight,
				loadAssetUrl,
			});
			if (cancelled) return;
			canvas.requestRenderAll();
		})();

		const commit = () => {
			const doc = documentRef.current;
			const existing = doc.elements.filter((el) => el.pageId === activePageId);
			const updates = collectElementUpdatesFromCanvas(
				canvas,
				activePageId,
				existing,
			);
			commitRef.current(updates);
		};

		const onSel = () => {
			const selected = canvas.getActiveObjects();
			const ids = selected
				.map((obj: FabricObject) => {
					const data = obj.get("data") as { elementId?: string } | undefined;
					return data?.elementId;
				})
				.filter((id): id is string => Boolean(id));
			selectionRef.current(ids);
		};

		const onModified = (e: { target?: FabricObject }) => {
			if (e.target && revealImportedPdfShape(e.target))
				canvas.requestRenderAll();
			commit();
		};
		const onEditingEntered = (e: { target?: FabricObject }) => {
			if (e.target && revealImportedPdfText(e.target))
				canvas.requestRenderAll();
		};
		const onDblClick = (e: { target?: FabricObject }) => {
			if (e.target && enterEditingPdfTextUnderShape(canvas, e.target))
				canvas.requestRenderAll();
		};

		canvas.on("object:modified", onModified);
		canvas.on("text:editing:entered", onEditingEntered);
		canvas.on("mouse:dblclick", onDblClick);
		canvas.on("selection:created", onSel);
		canvas.on("selection:updated", onSel);
		canvas.on("selection:cleared", () => selectionRef.current([]));

		return () => {
			cancelled = true;
			canvas.off("object:modified", onModified);
			canvas.off("text:editing:entered", onEditingEntered);
			canvas.off("mouse:dblclick", onDblClick);
			canvas.dispose();
			fabricRef.current = null;
			revokeUrls();
		};
	}, [
		activePageId,
		canvasEpoch,
		logicalWidth,
		logicalHeight,
		displayWidth,
		displayHeight,
		scale,
		page?.id,
		underlay?.assetId,
	]);

	if (!page) {
		return (
			<div className="document-stage-scroll">
				<p className="document-muted">{t("selectPage")}</p>
			</div>
		);
	}

	return (
		<div className="document-stage-scroll">
			<div
				className="document-stage-frame"
				style={{ width: displayWidth, height: displayHeight }}
			>
				<canvas ref={canvasElRef} />
			</div>
		</div>
	);
}
