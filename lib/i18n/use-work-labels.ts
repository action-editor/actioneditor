"use client";

import { useTranslations } from "use-intl";
import { useMemo } from "react";
import { NOTHING_CAN_WRITE } from "@/lib/fleet/own-machine-language";
import { statusMessageLine, translateStatusLine, visionProgressLine } from "@/lib/i18n/status-messages";
import { jobToolLabel, MCP_JOB_TOOL_LABELS } from "@/lib/mcp/job-labels";

/**
 * Job labels in the reader's language. lib/mcp/job-labels.ts stays English
 * (the MCP and the server read it), so the UI translates at display: by tool
 * id where it has one, or by the English label it was handed (a row from
 * another tab, a server's waitingOnLabel), falling back to the English.
 */

/** English label → the tool whose key translates it (tools sharing a label share its words). */
const TOOL_BY_LABEL: Record<string, string> = {};
for (const [tool, label] of Object.entries(MCP_JOB_TOOL_LABELS)) {
	if (!(label in TOOL_BY_LABEL)) TOOL_BY_LABEL[label] = tool;
}

/** Labels services/local-work.ts gives this tab's own work (keys under workProgress.localWork). */
const LOCAL_WORK_KEYS: Record<string, string> = {
	"Describing scenes": "describingScenes",
	"Indexing video": "indexingVideo",
	"Voice dictation": "voiceDictation",
	"AI Director": "aiDirector",
	"Testing a model": "modelTest",
};

/** Server error strings shown under a job (keys under workProgress.errors). */
const ERROR_KEYS: Record<string, string> = {
	"Queue item not found": "queueItemNotFound",
	[NOTHING_CAN_WRITE]: "nothingCanWrite",
};

export interface WorkLabels {
	/** A job's label by its tool id; `english` (or jobToolLabel) when the tool has no translation. */
	tool: (tool: string, english?: string) => string;
	/** A label known only by its English words. */
	label: (english: string) => string;
	/** A known server error in the reader's language, else as given. */
	error: (english: string) => string;
	/**
	 * A progress or status line written in English by a box, the server, a
	 * relayed job or lib (lib/i18n/status-messages.ts), part by part around
	 * " · "; a part no template knows is kept as given.
	 */
	message: (english: string) => string;
}

export function useWorkLabels(): WorkLabels {
	const t = useTranslations("workProgress");
	const ts = useTranslations("statusText.messages");
	return useMemo(() => {
		const tool = (id: string, english?: string) => {
			const key = `jobs.${id}`;
			return t.has(key as never) ? t(key as never) : (english ?? jobToolLabel(id));
		};
		const part = (piece: string): string | null => {
			const line = statusMessageLine(piece);
			if (line) return ts(line.key as never, line.values as never);
			const vision = visionProgressLine(piece);
			return vision ? t(`vision.progress.${vision.key}` as never, vision.values as never) : null;
		};
		const message = (english: string) => (english ? translateStatusLine(english, part) : english);
		const label = (english: string) => {
			const id = TOOL_BY_LABEL[english];
			if (id) return tool(id, english);
			const local = LOCAL_WORK_KEYS[english];
			if (local) return t(`localWork.${local}` as never);
			const line = statusMessageLine(english);
			return line ? ts(line.key as never, line.values as never) : english;
		};
		const error = (english: string) => {
			const key = ERROR_KEYS[english.trim()];
			return key ? t(`errors.${key}` as never) : message(english);
		};
		return { tool, label, error, message };
	}, [t, ts]);
}
