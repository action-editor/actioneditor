/**
 * A person's own word edits over a transcript. An account keeps them on the
 * server (`transcript_edits`); a file on This computer, or any transcript a
 * guest edits, keeps them in this browser on the local-sources record.
 * Browser-safe: the editor bundle imports this.
 */

import { getEditorHost } from "@/packages/editor-host";

export type TranscriptEditSourceType = "external" | "local";

export interface EditedWord {
	text: string;
	start: number;
	end: number;
}

/** Where edits for a file from this provider live. */
export function transcriptEditSourceType(provider: string | null | undefined): TranscriptEditSourceType {
	return provider === "Local" ? "local" : "external";
}

function keptHere(sourceType: string): boolean {
	return sourceType === "local" || !getEditorHost().storage.account;
}

async function localStore() {
	return import("@/packages/actioneditor-editor/services/local-sources");
}

/** The saved edits, or null when the transcript stands as heard. Never throws. */
export async function loadTranscriptEdits(sourceType: string, sourceId: string): Promise<EditedWord[] | null> {
	if (!sourceType || !sourceId) return null;
	if (keptHere(sourceType)) {
		if (sourceType !== "local") return null;
		const { readLocalSource } = await localStore();
		const row = await readLocalSource(sourceId).catch(() => null);
		return Array.isArray(row?.transcriptEdits) && row.transcriptEdits.length ? row.transcriptEdits : null;
	}
	try {
		const res = await fetch(
			`/api/transcript-edits?sourceType=${encodeURIComponent(sourceType)}&sourceId=${encodeURIComponent(sourceId)}`,
			{ credentials: "same-origin" },
		);
		const data = (await res.json()) as { edit?: { editedWords?: EditedWord[] } };
		return Array.isArray(data.edit?.editedWords) ? data.edit.editedWords : null;
	} catch {
		return null;
	}
}

/** Keep the edits. Never throws. */
export async function saveTranscriptEdits(sourceType: string, sourceId: string, editedWords: EditedWord[]): Promise<void> {
	if (!sourceType || !sourceId) return;
	if (keptHere(sourceType)) {
		if (sourceType !== "local") return;
		const { setLocalSourceTranscriptEdits } = await localStore();
		await setLocalSourceTranscriptEdits(sourceId, editedWords).catch(() => {});
		return;
	}
	try {
		await fetch("/api/transcript-edits", {
			method: "PUT",
			credentials: "same-origin",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				sourceType,
				sourceId,
				editedWords,
				editedText: editedWords.map((w) => w.text).join(" "),
			}),
		});
	} catch {
		/* non-critical */
	}
}

/** Drop the edits: the transcript stands as heard again. Never throws. */
export async function deleteTranscriptEdits(sourceType: string, sourceId: string): Promise<void> {
	if (!sourceType || !sourceId) return;
	if (keptHere(sourceType)) {
		if (sourceType !== "local") return;
		const { setLocalSourceTranscriptEdits } = await localStore();
		await setLocalSourceTranscriptEdits(sourceId, null).catch(() => {});
		return;
	}
	try {
		await fetch(
			`/api/transcript-edits?sourceType=${encodeURIComponent(sourceType)}&sourceId=${encodeURIComponent(sourceId)}`,
			{ method: "DELETE", credentials: "same-origin" },
		);
	} catch {
		/* non-critical */
	}
}
