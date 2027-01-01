"use client";

import { useEffect, useState } from "react";
import {
	BLANK_TEMPLATE_EDIT,
	GUEST_EDITOR_CONTEXT,
	GUEST_EDITOR_PATH,
	openEditorAddress,
	setEditorSessionMode,
} from "@/lib/editor/session";
import { savesEnded } from "@/lib/template/save-turn";
import {
	latestLocalTemplate,
	newLocalTemplateId,
	readLocalTemplate,
} from "@/packages/actioneditor-editor/services/local-projects";
import { unsavedCopyOnThisDevice } from "@/packages/actioneditor-editor/services/unsaved-copy";

type HostModule = typeof import("@/app/(workspace)/workspace/media/editor/[templateId]/editor-host");

interface Opened {
	id: string;
	name: string;
	edit: Record<string, unknown>;
}

/**
 * Loads the editor bundle and the template to open from this browser: the one
 * in the URL, else the last one worked on here, else a fresh blank one (which
 * is not written until the first save). Mounted by the guest page only.
 */
export default function GuestEditor({ templateId }: { templateId: string | null }) {
	// Before the editor's first effects run: the host sets the store's copy on
	// mount, but children's effects run first, and the ones that look an
	// account up on the server must already see a guest.
	setEditorSessionMode("guest");
	const [opened, setOpened] = useState<Opened | null>(null);
	const [Host, setHost] = useState<HostModule["OpenReelEditorHost"] | null>(null);

	useEffect(() => {
		let cancelled = false;
		void Promise.all([
			openTemplate(templateId),
			import("@/app/(workspace)/workspace/media/editor/[templateId]/editor-host"),
		])
			.then(([row, mod]) => {
				if (cancelled) return;
				if (!row) {
					// The URL names a template this browser does not have.
					openEditorAddress(GUEST_EDITOR_PATH, { replace: true });
					return;
				}
				setOpened(row);
				setHost(() => mod.OpenReelEditorHost);
				// Dev only: window.__openreelDev for scripts/render-graphic-previews.ts --local.
				void import("@/packages/actioneditor-editor/editor/dev-hooks").then((m) => m.installEditorDevHooks());
			})
			.catch((err) => console.error("[GuestEditor] failed to open", err));
		return () => {
			cancelled = true;
		};
	}, [templateId]);

	if (!Host || !opened) {
		return (
			<div className="flex h-full min-h-0 flex-1 items-center justify-center">
				<div className="h-6 w-6 animate-spin rounded-full border-2 border-gray-8 border-t-transparent" />
			</div>
		);
	}
	return (
		<div className="flex h-full min-h-0 flex-1 flex-col">
			<Host
				templateId={opened.id}
				templateName={opened.name}
				isBuiltin={false}
				isOwned
				initialEdit={opened.edit}
				context={GUEST_EDITOR_CONTEXT}
				capabilities={{ features: [], enforced: true }}
				guest
			/>
		</div>
	);
}

async function openTemplate(templateId: string | null): Promise<Opened | null> {
	// Left and opened again within the page: its last save may still be on the way.
	await savesEnded();
	if (templateId) {
		const row = await readLocalTemplate(templateId);
		return row ? { id: row.id, name: row.name, edit: row.edit } : null;
	}
	const [latest, unsaved] = await Promise.all([latestLocalTemplate(), unsavedCopyOnThisDevice()]);
	if (unsaved && unsaved.savedAt > (latest?.updatedAt ?? 0)) {
		// Left before its last changes were saved, maybe before its first save: the editor offers them.
		const row = await readLocalTemplate(unsaved.projectId);
		return { id: unsaved.projectId, name: row?.name ?? unsaved.name, edit: row?.edit ?? BLANK_TEMPLATE_EDIT };
	}
	if (latest) return { id: latest.id, name: latest.name, edit: latest.edit };
	return { id: newLocalTemplateId(), name: "Untitled template", edit: BLANK_TEMPLATE_EDIT };
}
