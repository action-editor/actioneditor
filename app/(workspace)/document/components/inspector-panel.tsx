"use client";

import { useTranslations } from "use-intl";
import {
	formatPageSizeLabel,
	fromPoints,
	resolvePageSizePt,
} from "../lib/model/page-sizes";
import type { DocElement, DocumentPageSize, TextElement } from "../lib/model/types";
import { DOCUMENT_INK, DOCUMENT_SHAPE_FILL, DOCUMENT_SHAPE_STROKE } from "../lib/model/default-colors";

type Props = {
	pageSize: DocumentPageSize;
	selected: DocElement[];
	onToggleFlow: (id: string) => void;
	onRemove: (ids: string[]) => void;
	onUpdate: (id: string, patch: Partial<DocElement>) => void;
};

const FONTS = [
	"Helvetica, Arial, sans-serif",
	"Times New Roman, Times, serif",
	"Courier New, Courier, monospace",
	"Georgia, serif",
];

/**
 * `formatPageSizeLabel` in the page's language: the preset name from
 * `documentEditor.pageSize.presets`, the rest from its own keys. The English
 * function stays as is for its other callers.
 */
function pageSizeLabel(
	size: DocumentPageSize,
	t: ReturnType<typeof useTranslations<"documentEditor.pageSize">>,
): string {
	if (size.kind === "preset") {
		const key = `presets.${size.name}`;
		if (!t.has(key as never)) return formatPageSizeLabel(size);
		const name = t(key as never);
		return size.orientation === "landscape"
			? t("landscapeLabel", { size: name })
			: name;
	}
	const { widthPt, heightPt } = resolvePageSizePt(size);
	const round = (n: number) =>
		Math.abs(n - Math.round(n)) < 1e-6 ? String(Math.round(n)) : n.toFixed(2);
	return t("customLabel", {
		width: round(fromPoints(widthPt, size.unit)),
		height: round(fromPoints(heightPt, size.unit)),
		unit: size.unit,
	});
}

export function InspectorPanel({
	pageSize,
	selected,
	onToggleFlow,
	onRemove,
	onUpdate,
}: Props) {
	const t = useTranslations("editorMisc.documentInspector");
	const tSize = useTranslations("documentEditor.pageSize");
	const first = selected[0];
	return (
		<aside className="document-inspector" aria-label={t("title")}>
			<div
				style={{
					fontSize: "var(--font-size-1)",
					fontWeight: 700,
					letterSpacing: "0.04em",
					textTransform: "uppercase",
					color: "var(--gray-11)",
					marginBottom: "0.65rem",
				}}
			>
				{t("title")}
			</div>

			<div className="document-field">
				<span>{t("pageSize")}</span>
				<div>{pageSizeLabel(pageSize, tSize)}</div>
			</div>

			{!first ? (
				<p className="document-muted">
					{t("empty")}
				</p>
			) : (
				<>
					<div className="document-field">
						<span>{t("type")}</span>
						<div>{t(`types.${first.type}` as never)}</div>
					</div>
					<div className="document-field">
						<span>{t("position")}</span>
						<div>
							{Math.round(first.x)}, {Math.round(first.y)} ·{" "}
							{Math.round(first.width)}×{Math.round(first.height)}
						</div>
					</div>

					{first.type === "text" ? (
						<>
							<label className="document-field">
								<span>{t("font")}</span>
								<select
									value={first.fontFamily}
									onChange={(e) =>
										onUpdate(first.id, { fontFamily: e.target.value })
									}
								>
									{FONTS.map((f) => (
										<option key={f} value={f}>
											{f.split(",")[0]}
										</option>
									))}
								</select>
							</label>
							<label className="document-field">
								<span>{t("size")}</span>
								<input
									type="number"
									min={6}
									max={200}
									value={first.fontSize}
									onChange={(e) =>
										onUpdate(first.id, {
											fontSize: Number(e.target.value) || 12,
										})
									}
								/>
							</label>
							<label className="document-field">
								<span>{t("color")}</span>
								<input
									type="color"
									value={/^#/.test(first.fill) ? first.fill : DOCUMENT_INK}
									onChange={(e) => onUpdate(first.id, { fill: e.target.value })}
								/>
							</label>
							<div className="document-actions">
								<button
									type="button"
									className="document-btn"
									onClick={() =>
										onUpdate(first.id, {
											fontWeight:
												first.fontWeight === "bold" ? "normal" : "bold",
										})
									}
								>
									{first.fontWeight === "bold" ? t("unbold") : t("bold")}
								</button>
								<button
									type="button"
									className="document-btn"
									onClick={() =>
										onUpdate(first.id, {
											fontStyle:
												first.fontStyle === "italic" ? "normal" : "italic",
										})
									}
								>
									{t("italic")}
								</button>
								<button
									type="button"
									className="document-btn"
									onClick={() =>
										onUpdate(first.id, { underline: !first.underline })
									}
								>
									{t("underline")}
								</button>
							</div>
							<label className="document-field">
								<span>{t("text")}</span>
								<textarea
									rows={4}
									value={first.text}
									onChange={(e) => onUpdate(first.id, { text: e.target.value })}
									style={{
										width: "100%",
										border: "1px solid var(--gray-8)",
										borderRadius: "var(--radius-2)",
										padding: "0.35rem",
									}}
								/>
							</label>
						</>
					) : null}

					{first.type === "shape" ? (
						<>
							<label className="document-field">
								<span>{t("fill")}</span>
								<input
									type="color"
									value={
										first.fill && first.fill !== "transparent"
											? first.fill
											: DOCUMENT_SHAPE_FILL
									}
									onChange={(e) => onUpdate(first.id, { fill: e.target.value })}
								/>
							</label>
							<label className="document-field">
								<span>{t("stroke")}</span>
								<input
									type="color"
									value={first.stroke || DOCUMENT_SHAPE_STROKE}
									onChange={(e) =>
										onUpdate(first.id, { stroke: e.target.value })
									}
								/>
							</label>
							<label className="document-field">
								<span>{t("strokeWidth")}</span>
								<input
									type="number"
									min={0}
									max={40}
									value={first.strokeWidth}
									onChange={(e) =>
										onUpdate(first.id, {
											strokeWidth: Number(e.target.value) || 1,
										})
									}
								/>
							</label>
						</>
					) : null}

					{first.type === "form" ? (
						<>
							{first.control === "checkbox" ? (
								<>
									<label className="sheet-check">
										<input
											type="checkbox"
											checked={Boolean(first.checked)}
											onChange={(e) =>
												onUpdate(first.id, { checked: e.target.checked })
											}
										/>
										{t("checked")}
									</label>
									<label className="document-field">
										<span>{t("label")}</span>
										<input
											value={first.label ?? ""}
											onChange={(e) =>
												onUpdate(first.id, { label: e.target.value })
											}
											style={{
												border: "1px solid var(--gray-8)",
												borderRadius: "var(--radius-2)",
												padding: "0.3rem",
											}}
										/>
									</label>
								</>
							) : null}
							{first.control === "textfield" ? (
								<label className="document-field">
									<span>{t("value")}</span>
									<input
										value={first.value ?? ""}
										onChange={(e) =>
											onUpdate(first.id, { value: e.target.value })
										}
										style={{
											border: "1px solid var(--gray-8)",
											borderRadius: "var(--radius-2)",
											padding: "0.3rem",
										}}
									/>
								</label>
							) : null}
						</>
					) : null}

					<div className="document-field">
						<span>{t("flow")}</span>
						<div>
							{first.flow === "locked" ? t("locked") : t("mayFlow")}
						</div>
					</div>
					<div style={{ display: "flex", flexWrap: "wrap", gap: "0.4rem" }}>
						<button
							type="button"
							className="document-btn"
							onClick={() => onToggleFlow(first.id)}
						>
							{first.flow === "locked" ? t("unlockFlow") : t("lockFlow")}
						</button>
						<button
							type="button"
							className="document-btn"
							onClick={() => onRemove(selected.map((el) => el.id))}
						>
							{t("delete")}
						</button>
					</div>
					{selected.length > 1 ? (
						<p className="document-muted">
							{t("selected", { count: selected.length })}
						</p>
					) : null}
				</>
			)}
		</aside>
	);
}

void (null as unknown as TextElement);
