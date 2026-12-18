"use client";

/**
 * Add to timeline for a file listed under Sources, whatever its provider and
 * type, and the drag a Sources row starts: the button, the drop of the row on
 * the timeline, and the previewer's whole-file add all go through
 * addSourceFileToTimeline (services/source-timeline-add.ts), and a toast says
 * where the file went, or why it did not.
 *
 * Every file row is draggable where an editor is open. A file that cannot go
 * on the timeline (a type with no clip such as a PDF or a spreadsheet, or a
 * provider with no way there: sourceRowBlocked) shows no button, and its drop
 * is refused with a toast that says why.
 */

import { ListPlus, Loader2 } from "lucide-react";
import type React from "react";
import { useState } from "react";
import { useTranslations } from "use-intl";
import { getEditorHost } from "@/packages/editor-host";
import { libraryTextText } from "@/lib/i18n/page-text";
import { visibleEditorOpen } from "@/lib/mcp/visible-editor";
import { sourceAddKind } from "../services/source-file-kind";
import {
	addSourceFileToTimeline,
	describeSourceAdd,
	encodeSourceDrag,
	parseSourceDrag,
	SOURCE_FILE_DRAG_TYPE,
	type SourceFileRef,
	type SourceTimelineAdd,
	sourcePage,
	sourceRowBlocked,
} from "../services/source-timeline-add";
import { toast } from "../stores/notification-store";

/** Whether this page has an editor a file from This computer can be added to. */
export function editorTakesLocalFiles(): boolean {
	if (typeof window === "undefined") return false;
	return /\/media\/editor\/[^/]+/.test(window.location.pathname) || (!getEditorHost().storage.account && visibleEditorOpen());
}

/** Add the file; a toast says where it went, or why it did not. */
export async function addSourceWithToast(file: SourceFileRef, opts: SourceTimelineAdd = {}): Promise<boolean> {
	const added = await addSourceFileToTimeline(file, opts);
	if (!added.ok) {
		toast.error(libraryTextText("uploads.couldNotAdd", { name: file.name }), added.error);
		return false;
	}
	const { title, message } = describeSourceAdd(added);
	toast.success(title, message);
	if (added.warning) toast.warning(libraryTextText("sourceAdd.notStored"), added.warning);
	return true;
}

/**
 * A Sources row dropped on the timeline: `raw` is the drag's data under
 * SOURCE_FILE_DRAG_TYPE, read only now. Anything else is left alone.
 */
export function dropSourceFile(raw: string, opts: SourceTimelineAdd): void {
	const file = parseSourceDrag(raw);
	if (file) void addSourceWithToast(file, opts);
}

/** A Sources row's file, as the drag and the button carry it. */
export function sourceFileRef(
	provider: string | undefined,
	sourceId: string | undefined,
	item: { id: string; name: string; type?: string; url?: string; contentType?: string },
): SourceFileRef | null {
	if (!provider || (item.type && item.type !== "file")) return null;
	return {
		provider,
		fileId: item.id,
		...(sourceId ? { sourceId } : {}),
		name: item.name,
		...(item.contentType ? { contentType: item.contentType } : {}),
		...(item.url && provider !== "Local" ? { url: item.url } : {}),
	};
}

/**
 * The props that make a row draggable onto the timeline, or none when no
 * editor is open to drop it on. Nothing is read or imported when the drag
 * starts; a file that cannot be added is refused at the drop, with a toast.
 */
export function sourceRowDragProps(
	file: SourceFileRef | null,
): { draggable: true; onDragStart: (e: React.DragEvent) => void } | Record<string, never> {
	if (!file) return {};
	const page = sourcePage();
	if (!page.accountEditor && !page.guestEditor) return {};
	return {
		draggable: true,
		onDragStart: (e: React.DragEvent) => {
			e.dataTransfer.setData(SOURCE_FILE_DRAG_TYPE, encodeSourceDrag(file));
			e.dataTransfer.effectAllowed = "copy";
		},
	};
}

export const SourceAddToTimelineButton: React.FC<{
	file: SourceFileRef | null;
	/** An icon for a row of Sources, or an icon with its label for the previewer's header. */
	variant?: "icon" | "label";
}> = ({ file, variant = "icon" }) => {
	const t = useTranslations("pipelineSources.addToTimeline");
	const [adding, setAdding] = useState(false);
	if (!file || sourceRowBlocked(file, sourcePage())) return null;
	// A file this editor has no clip for shows no button (its drop says why).
	if (!sourceAddKind(file.name, file.contentType, file.provider === "Local" ? null : file.url).ok) return null;
	const size = variant === "label" ? 13 : 12;
	const icon = adding ? <Loader2 size={size} className="animate-spin" /> : <ListPlus size={size} />;
	return (
		<button
			type="button"
			onClick={(e) => {
				e.stopPropagation();
				if (adding) return;
				setAdding(true);
				void addSourceWithToast(file).finally(() => setAdding(false));
			}}
			disabled={adding}
			title={t("title")}
			aria-label={t("ariaLabel", { name: file.name })}
			data-testid="source-add-to-timeline"
			className={
				variant === "label"
					? "flex items-center gap-1.5 px-2.5 h-8 mr-1 rounded-lg text-1 font-medium text-text-primary hover:bg-background-elevated transition-colors shrink-0 disabled:opacity-60"
					: "p-1.5 rounded text-text-muted hover:text-primary hover:bg-primary/10 transition-colors shrink-0 disabled:opacity-60"
			}
		>
			{icon}
			{variant === "label" ? t("label") : null}
		</button>
	);
};
