"use client";

import type React from "react";
import {
	LibraryFilePicker,
	type LibraryFileKind,
	type LibraryPickedFile,
} from "./LibraryFilePicker";
import { timelineLibraryAccept } from "./library-file-kind";

export type TimelineLibraryKind = Extract<
	LibraryFileKind,
	"video" | "image" | "audio"
>;

export interface TimelineLibraryDialogProps {
	kind: TimelineLibraryKind;
	onClose: () => void;
	onPickFiles: (files: LibraryPickedFile[]) => void | Promise<void>;
}

const KIND_LABEL: Record<TimelineLibraryKind, string> = {
	video: "video",
	image: "image",
	audio: "audio",
};

/**
 * **From library** — pick from the user's media library (My Files /
 * HighLevel), not the project's already-imported items.
 *
 * Row footage lives on the Merge Data table and is never in the project. The
 * file chosen here is the authored default: the canvas shows it while you
 * design, and generate keeps it when a row's clip is blank or unreadable.
 */
export const TimelineLibraryDialog: React.FC<TimelineLibraryDialogProps> = ({
	kind,
	onClose,
	onPickFiles,
}) => {
	const label = KIND_LABEL[kind];
	return (
		<LibraryFilePicker
			title={`Default ${label} — used if a row’s clip is missing or fails`}
			accept={timelineLibraryAccept(kind)}
			multiple
			onClose={onClose}
			onPick={onPickFiles}
		/>
	);
};

export default TimelineLibraryDialog;
