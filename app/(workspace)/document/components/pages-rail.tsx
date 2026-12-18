"use client";

import { useTranslations } from "use-intl";
import type { DocumentPage } from "../lib/model/types";

type Props = {
	pages: DocumentPage[];
	activePageId: string | null;
	onSelect: (pageId: string) => void;
	onAdd: () => void;
	onDelete: (pageId: string) => void;
	onMove: (pageId: string, direction: -1 | 1) => void;
};

export function PagesRail({
	pages,
	activePageId,
	onSelect,
	onAdd,
	onDelete,
	onMove,
}: Props) {
	const t = useTranslations("editorMisc.pagesRail");
	const sorted = [...pages].sort((a, b) => a.order - b.order);
	return (
		<aside className="document-rail" aria-label={t("pages")}>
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
				{t("pages")}
			</div>
			<div className="document-actions" style={{ marginBottom: "0.65rem" }}>
				<button type="button" className="document-btn" onClick={onAdd}>
					{t("addPage")}
				</button>
			</div>
			{sorted.length === 0 ? (
				<p className="document-muted">{t("empty")}</p>
			) : (
				sorted.map((page, index) => (
					<div key={page.id} className="document-page-block">
						<button
							type="button"
							className={`document-page-item${page.id === activePageId ? " active" : ""}`}
							onClick={() => onSelect(page.id)}
						>
							<div style={{ fontWeight: 650 }}>
								{t("page", { number: index + 1 })}
							</div>
							<div className="document-muted">
								{page.underlay ? t("underlay") : t("blank")}
								{page.pageGroupId ? t("grouped") : ""}
							</div>
						</button>
						{page.id === activePageId ? (
							<div className="document-page-ops">
								<button
									type="button"
									className="document-btn"
									onClick={() => onMove(page.id, -1)}
									aria-label={t("moveUp")}
									disabled={index === 0}
								>
									↑
								</button>
								<button
									type="button"
									className="document-btn"
									onClick={() => onMove(page.id, 1)}
									aria-label={t("moveDown")}
									disabled={index === sorted.length - 1}
								>
									↓
								</button>
								<button
									type="button"
									className="document-btn"
									onClick={() => onDelete(page.id)}
									disabled={sorted.length <= 1}
								>
									{t("delete")}
								</button>
							</div>
						) : null}
					</div>
				))
			)}
		</aside>
	);
}
