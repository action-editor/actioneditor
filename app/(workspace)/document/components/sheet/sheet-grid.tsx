"use client";

import { useTranslations } from "use-intl";
import { type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import { colIndexToLetters, toA1 } from "../../lib/sheet/a1";
import { displayCell } from "../../lib/sheet/formula/evaluate";
import {
	HEADER_W,
	buildOffsets,
	colWidth,
	rowHeight,
	scrollingBodyRows,
	visibleRangeForOffsets,
} from "../../lib/sheet/grid-geometry";
import type { SheetGrid as SheetGridModel } from "../../lib/sheet/types";

type Selection = { r0: number; c0: number; r1: number; c1: number };

type Props = {
	sheet: SheetGridModel;
	selection: Selection;
	onSelect: (sel: Selection) => void;
	onCommit: (row: number, col: number, value: string) => void;
	onColResize: (col: number, widthPx: number) => void;
	onRowResize: (row: number, heightPx: number) => void;
};

export function SheetGrid({
	sheet,
	selection,
	onSelect,
	onCommit,
	onColResize,
	onRowResize,
}: Props) {
	const t = useTranslations("documentEditor.sheetGrid");
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const [scrollTop, setScrollTop] = useState(0);
	const [scrollLeft, setScrollLeft] = useState(0);
	const [viewH, setViewH] = useState(28 * 24);
	const [viewW, setViewW] = useState(96 * 12);

	const freezeFirstRow = Boolean(sheet.freezeFirstRow);
	const rows = Math.max(sheet.rowCount, selection.r1 + 1, 1);
	const cols = Math.max(sheet.colCount, selection.c1 + 1, 1);

	const colOffsets = useMemo(
		() => buildOffsets(cols, (c) => colWidth(sheet.colWidths, c)),
		[cols, sheet.colWidths],
	);
	const rowOffsets = useMemo(
		() => buildOffsets(rows, (r) => rowHeight(sheet.rowHeights, r)),
		[rows, sheet.rowHeights],
	);

	const bodyWidth = colOffsets[cols] ?? 0;
	const bodyHeight = rowOffsets[rows] ?? 0;
	const headerH = 28;
	const frozenRowH = freezeFirstRow ? rowHeight(sheet.rowHeights, 0) : 0;

	useEffect(() => {
		const el = scrollRef.current;
		if (!el) return;
		const measure = () => {
			setViewH(el.clientHeight || 28 * 24);
			setViewW(el.clientWidth || 96 * 12);
		};
		measure();
		const ro = new ResizeObserver(measure);
		ro.observe(el);
		return () => ro.disconnect();
	}, []);

	const colWin = visibleRangeForOffsets(
		colOffsets,
		scrollLeft,
		viewW - HEADER_W,
	);
	const rowWin = visibleRangeForOffsets(
		rowOffsets,
		scrollTop,
		viewH - headerH,
	);

	const visibleCols = useMemo(() => {
		const out: number[] = [];
		for (let c = colWin.start; c <= colWin.end; c++) out.push(c);
		return out;
	}, [colWin.start, colWin.end]);

	const visibleRows = useMemo(
		() => scrollingBodyRows(rowWin, freezeFirstRow),
		[rowWin.start, rowWin.end, freezeFirstRow],
	);

	const startColResize = (col: number, startX: number, startW: number) => {
		const onMove = (ev: PointerEvent) => {
			onColResize(col, startW + (ev.clientX - startX));
		};
		const onUp = () => {
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
	};

	const startRowResize = (row: number, startY: number, startH: number) => {
		const onMove = (ev: PointerEvent) => {
			onRowResize(row, startH + (ev.clientY - startY));
		};
		const onUp = () => {
			window.removeEventListener("pointermove", onMove);
			window.removeEventListener("pointerup", onUp);
		};
		window.addEventListener("pointermove", onMove);
		window.addEventListener("pointerup", onUp);
	};

	const editCell = (r: number, c: number) => {
		const a1 = toA1(r, c);
		const next = window.prompt(`Edit ${a1}`, sheet.cells[a1]?.input ?? "");
		if (next !== null) onCommit(r, c, next);
	};

	// Keyboard twin of clicking a cell: arrows move the active cell (and scroll
	// it into view), Enter or F2 edits it like a double-click.
	const onGridKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
		if (e.target !== e.currentTarget) return;
		if (e.key === "Enter" || e.key === "F2") {
			e.preventDefault();
			editCell(selection.r0, selection.c0);
			return;
		}
		const delta: Record<string, [number, number]> = {
			ArrowUp: [-1, 0],
			ArrowDown: [1, 0],
			ArrowLeft: [0, -1],
			ArrowRight: [0, 1],
		};
		const move = delta[e.key];
		if (!move) return;
		e.preventDefault();
		const r = Math.min(rows - 1, Math.max(0, selection.r0 + move[0]));
		const c = Math.min(cols - 1, Math.max(0, selection.c0 + move[1]));
		onSelect({ r0: r, c0: c, r1: r, c1: c });
		const el = scrollRef.current;
		if (!el) return;
		const cellTop = headerH + (rowOffsets[r] ?? 0);
		const cellBottom = cellTop + rowHeight(sheet.rowHeights, r);
		const topInset = headerH + (freezeFirstRow && r > 0 ? frozenRowH : 0);
		if (cellTop - topInset < el.scrollTop) el.scrollTop = cellTop - topInset;
		else if (cellBottom > el.scrollTop + el.clientHeight) el.scrollTop = cellBottom - el.clientHeight;
		const cellLeft = HEADER_W + (colOffsets[c] ?? 0);
		const cellRight = cellLeft + colWidth(sheet.colWidths, c);
		if (cellLeft - HEADER_W < el.scrollLeft) el.scrollLeft = cellLeft - HEADER_W;
		else if (cellRight > el.scrollLeft + el.clientWidth) el.scrollLeft = cellRight - el.clientWidth;
	};

	const renderDataCell = (r: number, c: number, top: number, left: number, width: number, height: number, extraClass = "") => {
		const a1 = toA1(r, c);
		const cell = sheet.cells[a1];
		const selected =
			r >= selection.r0 &&
			r <= selection.r1 &&
			c >= selection.c0 &&
			c <= selection.c1;
		const active = r === selection.r0 && c === selection.c0;
		return (
			// biome-ignore lint/a11y/noStaticElementInteractions: mouse selection of one cell; the focusable grid wrapper's arrow keys select cells and Enter/F2 edits, like this double-click
			// biome-ignore lint/a11y/noNoninteractiveElementInteractions: mouse selection of one cell; the focusable grid wrapper's arrow keys select cells and Enter/F2 edits, like this double-click
			<div
				key={a1}
				className={`sheet-cell ${selected ? "selected" : ""} ${
					active ? "active" : ""
				} ${cell?.error ? "error" : ""} ${extraClass}`}
				style={{
					position: "absolute",
					top,
					left,
					width,
					height,
				}}
				onMouseDown={(e) => {
					e.preventDefault();
					if (e.shiftKey) {
						onSelect({
							r0: Math.min(selection.r0, r),
							c0: Math.min(selection.c0, c),
							r1: Math.max(selection.r0, r),
							c1: Math.max(selection.c0, c),
						});
					} else {
						onSelect({ r0: r, c0: c, r1: r, c1: c });
					}
				}}
				onDoubleClick={() => editCell(r, c)}
				title={cell?.input || a1}
			>
				{displayCell(cell)}
			</div>
		);
	};

	return (
		// biome-ignore lint/a11y/noNoninteractiveElementInteractions: role=application widget; the scroll wrapper is the grid's single Tab stop and handles arrows/Enter/F2 itself (onGridKeyDown)
		<div
			className="sheet-grid-wrap"
			ref={scrollRef}
			role="application"
			// biome-ignore lint/a11y/noNoninteractiveTabindex: role=application widget; the scroll wrapper is the grid's single Tab stop and handles arrows/Enter/F2 itself (onGridKeyDown)
			tabIndex={0}
			aria-label={t("cells", { cell: toA1(selection.r0, selection.c0) })}
			onKeyDown={onGridKeyDown}
			onScroll={(e) => {
				setScrollTop(e.currentTarget.scrollTop);
				setScrollLeft(e.currentTarget.scrollLeft);
			}}
		>
			<div
				className="sheet-grid-virtual"
				style={{
					width: HEADER_W + bodyWidth,
					height: headerH + bodyHeight,
					position: "relative",
				}}
			>
				<div
					className="sheet-grid-corner"
					style={{
						position: "sticky",
						top: 0,
						left: 0,
						width: HEADER_W,
						height: headerH,
						zIndex: 6,
					}}
				/>

				{visibleCols.map((c) => {
					const left = HEADER_W + (colOffsets[c] ?? 0);
					const width = colWidth(sheet.colWidths, c);
					return (
						<div
							key={`h-${c}`}
							className={`sheet-col-h ${
								c >= selection.c0 && c <= selection.c1 ? "active" : ""
							}`}
							style={{
								position: "absolute",
								top: scrollTop,
								left,
								width,
								height: headerH,
								zIndex: 5,
							}}
						>
							{colIndexToLetters(c)}
							<button
								type="button"
								className="sheet-resize-col"
								aria-label={t("resizeColumn", { column: colIndexToLetters(c) })}
								onPointerDown={(e) => {
									e.preventDefault();
									e.stopPropagation();
									startColResize(c, e.clientX, width);
								}}
							/>
						</div>
					);
				})}

				{/* Frozen first data row (row index 0) */}
				{freezeFirstRow && rows > 0 ? (
					<>
						<div
							className={`sheet-row-h sheet-row-h-frozen ${
								0 >= selection.r0 && 0 <= selection.r1 ? "active" : ""
							}`}
							style={{
								position: "absolute",
								top: scrollTop + headerH,
								left: scrollLeft,
								width: HEADER_W,
								height: frozenRowH,
								zIndex: 4,
							}}
						>
							1
							<button
								type="button"
								className="sheet-resize-row"
								aria-label={t("resizeRow", { row: 1 })}
								onPointerDown={(e) => {
									e.preventDefault();
									e.stopPropagation();
									startRowResize(0, e.clientY, frozenRowH);
								}}
							/>
						</div>
						{visibleCols.map((c) =>
							renderDataCell(
								0,
								c,
								scrollTop + headerH,
								HEADER_W + (colOffsets[c] ?? 0),
								colWidth(sheet.colWidths, c),
								frozenRowH,
								"sheet-cell-frozen",
							),
						)}
						<div
							className="sheet-freeze-line"
							style={{
								position: "absolute",
								top: scrollTop + headerH + frozenRowH - 1,
								left: scrollLeft,
								width: HEADER_W + bodyWidth,
								height: 2,
								zIndex: 4,
								pointerEvents: "none",
							}}
						/>
					</>
				) : null}

				{visibleRows.map((r) => {
					const top = headerH + (rowOffsets[r] ?? 0);
					const height = rowHeight(sheet.rowHeights, r);
					return (
						<div key={`r-${r}`}>
							<div
								className={`sheet-row-h ${
									r >= selection.r0 && r <= selection.r1 ? "active" : ""
								}`}
								style={{
									position: "absolute",
									top,
									left: scrollLeft,
									width: HEADER_W,
									height,
									zIndex: 3,
								}}
							>
								{r + 1}
								<button
									type="button"
									className="sheet-resize-row"
									aria-label={t("resizeRow", { row: r + 1 })}
									onPointerDown={(e) => {
										e.preventDefault();
										e.stopPropagation();
										startRowResize(r, e.clientY, height);
									}}
								/>
							</div>
							{visibleCols.map((c) =>
								renderDataCell(
									r,
									c,
									top,
									HEADER_W + (colOffsets[c] ?? 0),
									colWidth(sheet.colWidths, c),
									height,
								),
							)}
						</div>
					);
				})}
			</div>
		</div>
	);
}
