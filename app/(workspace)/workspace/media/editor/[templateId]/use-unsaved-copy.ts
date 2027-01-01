"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { buildProjectEdit, hasFilesOnlyHere, holdsOwnProject, loadProjectEdit, takeRowOff } from "@/lib/editor/project-edit";
import { isLocalTemplateId } from "@/lib/editor/session";
import {
	contentFingerprint,
	editFingerprint,
	historyBaseFor,
	noteTemplateBasedOn,
	syncedTemplate,
} from "@/lib/template/sync";
import { autoSaveManager } from "@/packages/actioneditor-editor/services/auto-save";
import { noteTemplateVersion } from "@/packages/actioneditor-editor/services/editor-session-realm";
import { assignLocalMediaUrls, readLocalTemplate } from "@/packages/actioneditor-editor/services/local-projects";
import {
	decideOnUnsavedCopy,
	deleteUnsavedCopy,
	type OpenCopy,
	openUnsavedCopy,
	type SavedBase,
	type SavedNow,
	type UnsavedCopy,
	unsavedCopiesOf,
} from "@/packages/actioneditor-editor/services/unsaved-copy";

/** Changes an earlier opening of the project left unsaved, and what became of the project since. */
export interface OfferedCopy {
	copy: UnsavedCopy;
	/** The project was saved again after them: bringing them back replaces that. */
	movedOn: boolean;
	/** When this page found them. */
	foundAt: number;
}

/** The account's row as this tab has it; null for a project of this device, which has no versions. */
function savedBase(templateId: string): SavedBase | null {
	const held = isLocalTemplateId(templateId) ? null : syncedTemplate(templateId);
	return held && { version: held.updatedAt, print: held.fingerprint, history: historyBaseFor(templateId) };
}

/** The project as it is saved at this moment; null when it never was. */
async function savedNow(templateId: string, context: MediaEditorContext): Promise<SavedNow | null> {
	if (isLocalTemplateId(templateId)) {
		const row = await readLocalTemplate(templateId);
		return row && { print: editFingerprint(row.edit), content: contentFingerprint(row.edit), at: row.updatedAt };
	}
	const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";
	const row = await fetch(`${context.templatesApiBase}/${templateId}${qs}`, { credentials: "include" })
		.then((res) => (res.ok ? (res.json() as Promise<{ edit?: unknown }>) : null))
		.catch(() => null);
	if (row?.edit) return { print: editFingerprint(row.edit), content: contentFingerprint(row.edit) };
	// It cannot be read now: the row as this page opened it.
	return { print: syncedTemplate(templateId)?.fingerprint ?? "", content: "" };
}

/** The newest copy left behind that has something the saved project has not. Those it has are deleted. */
async function findOffer(
	templateId: string,
	context: MediaEditorContext,
	besides: string | undefined,
): Promise<OfferedCopy | null> {
	const copies = await unsavedCopiesOf(templateId, { userId: context.userId, besides });
	if (copies.length === 0) return null;
	const saved = await savedNow(templateId, context);
	for (const copy of copies) {
		const decision = decideOnUnsavedCopy(copy, contentFingerprint(JSON.parse(copy.edit)), saved);
		if (decision !== "saved") return { copy, movedOn: decision === "moved-on", foundAt: Date.now() };
		await deleteUnsavedCopy(copy.id);
	}
	return null;
}

/**
 * Keeps a copy of what is changed in the open project and not saved yet, and
 * offers what an earlier opening of it left behind
 * (packages/actioneditor-editor/services/unsaved-copy.ts). Call it before the
 * effect that sets auto-save's saver: leaving the editor saves once more, and
 * effects are cleaned up in the order they are written in.
 */
export function useUnsavedCopy({
	templateId,
	name,
	kept,
	ready,
	context,
}: {
	templateId: string;
	name: string;
	/** False for a project nothing is kept of: the demo behind the sign-up card. */
	kept: boolean;
	/** The editor holds the project. */
	ready: boolean;
	context: MediaEditorContext;
}) {
	const [offered, setOffered] = useState<OfferedCopy | null>(null);
	/** How often the template was opened over changes it had not got. */
	const [openedAgain, setOpenedAgain] = useState(0);
	const openRef = useRef<OpenCopy | null>(null);
	const nameRef = useRef(name);
	nameRef.current = name;
	const contextRef = useRef(context);
	contextRef.current = context;
	const userId = context.userId ?? null;

	// The tab is hidden, closed or reloaded, or the editor is left within the page.
	// A table row on the canvas stays there: the copy is made without it.
	useEffect(() => {
		const onLeaving = () => autoSaveManager.saveOnLeaving();
		const onHidden = () => {
			if (document.visibilityState === "hidden") onLeaving();
		};
		document.addEventListener("visibilitychange", onHidden);
		window.addEventListener("pagehide", onLeaving);
		return () => {
			document.removeEventListener("visibilitychange", onHidden);
			window.removeEventListener("pagehide", onLeaving);
			// The project outlives the editor, and a row on it does not. What was
			// changed under the row is offered when the template is opened again.
			if (takeRowOff()) autoSaveManager.keepCopyNow();
			else onLeaving();
		};
	}, []);

	useEffect(() => {
		if (!kept) return;
		// Loaded ahead: a page that closes cannot wait for a module.
		void loadProjectEdit().catch((err) => console.warn("[unsaved-copy] unsaved changes cannot be kept:", err));
		const opening = openUnsavedCopy({ id: templateId, userId });
		openRef.current = opening;
		const stored = new Set<string>();

		const write = (hash: string): boolean => {
			if (!opening.ready() || !holdsOwnProject(templateId)) return false;
			try {
				const { project, edit } = buildProjectEdit("device");
				if (!opening.write({ name: nameRef.current, edit, hash, base: savedBase(templateId) })) return false;
				// The files it names are in this browser since their import, but not
				// every one is: narration is made as a template opens.
				const named = new Set(opening.blobs());
				const files = project.mediaLibrary.items.filter((item) => named.has(item.id) && !stored.has(item.id));
				for (const { id } of files) stored.add(id);
				if (files.length > 0) void assignLocalMediaUrls(project.id, files);
				return true;
			} catch (err) {
				console.warn("[unsaved-copy] unsaved changes could not be copied:", err);
				return false;
			}
		};
		autoSaveManager.setCopyKeeper({
			write,
			saved(hash) {
				if (!holdsOwnProject(templateId)) return;
				// A file that is not uploaded yet is missing from the account's
				// template. The copy names it, so it stays until the file is up.
				if (!isLocalTemplateId(templateId) && hasFilesOnlyHere()) {
					if (opening.hash() !== hash) write(hash);
					return;
				}
				opening.done();
			},
			loaded() {
				// The same template, opened again by an agent: what it had not got is
				// offered as an earlier opening's, and not written over by the next copy.
				if (opening.hash() !== null && holdsOwnProject(templateId)) setOpenedAgain((times) => times + 1);
			},
		});
		return () => {
			autoSaveManager.setCopyKeeper(null);
			opening.close();
		};
	}, [templateId, userId, kept, openedAgain]);

	useEffect(() => {
		setOffered(null);
		if (!kept || !ready) return;
		let cancelled = false;
		// For the account that is signed in now (`userId`), should that change under an open page.
		void findOffer(templateId, { ...contextRef.current, userId: userId ?? undefined }, openRef.current?.opening)
			.then((next) => {
				if (!cancelled) setOffered(next);
			})
			.catch((err) => console.warn("[unsaved-copy] could not look for unsaved changes:", err));
		return () => {
			cancelled = true;
		};
	}, [templateId, userId, kept, ready, openedAgain]);

	/** The person has answered: offer the next one, if there is one. */
	const next = useCallback(async () => {
		setOffered(await findOffer(templateId, contextRef.current, openRef.current?.opening).catch(() => null));
	}, [templateId]);

	/** Whether bringing the changes back would replace something nobody has asked about yet. */
	const replacesChanges = useCallback(
		(offer: OfferedCopy) =>
			// An account's template saved again since asks by itself: the save is refused, and its banner has the choice.
			(offer.movedOn && isLocalTemplateId(templateId)) ||
			autoSaveManager.hasUnsavedProjectChanges() !== false ||
			(autoSaveManager.getLastProjectSavedAt() ?? 0) > offer.foundAt,
		[templateId],
	);

	/** Put the unsaved changes back in the editor. False when the editor holds something else now. */
	const bringBack = useCallback(
		async ({ copy, movedOn }: OfferedCopy): Promise<boolean> => {
			await loadProjectEdit();
			if (!holdsOwnProject(templateId)) return false;
			const { loadTemplateIntoStore } = await import("@/lib/ai-director/load-template-into-store");
			await loadTemplateIntoStore({
				templateId,
				context: contextRef.current,
				restore: { edit: JSON.parse(copy.edit), name: copy.name },
				onProjectLoaded: () => {
					if (!movedOn || !copy.base) return;
					// They were made on an older version: a save of them is refused, and the person is asked.
					noteTemplateBasedOn(templateId, copy.base);
					noteTemplateVersion(templateId, copy.base.version);
				},
			});
			// This opening's own copy first: the old one goes only when there is another, or nothing left to keep.
			autoSaveManager.keepCopyNow({ evenOff: true });
			if (openRef.current?.hash() || autoSaveManager.hasUnsavedProjectChanges() === false) {
				await deleteUnsavedCopy(copy.id);
			}
			if (!isLocalTemplateId(templateId)) await uploadFilesOnlyHere();
			await next();
			return true;
		},
		[templateId, next],
	);

	const discard = useCallback(
		async ({ copy }: OfferedCopy): Promise<void> => {
			await deleteUnsavedCopy(copy.id);
			await next();
		},
		[next],
	);

	/** A save of the open project goes out: what it sends, and the hash of the project it was made from ("" when it leaves something out). */
	const noteSaveSent = useCallback(
		(edit: unknown, hash: string) => openRef.current?.sending({ content: contentFingerprint(edit), hash }, savedBase(templateId)),
		[templateId],
	);

	/** The person let the unsaved changes go (they took the newer version). */
	const drop = useCallback(() => openRef.current?.done(), []);

	return { offered, replacesChanges, bringBack, discard, noteSaveSent, drop };
}

/** Files of the changes brought back that were never uploaded go the way of a file just added. */
async function uploadFilesOnlyHere(): Promise<void> {
	const [{ mediaOnlyInThisBrowser, persistImportedMedia }, { useProjectStore }] = await Promise.all([
		import("@/packages/actioneditor-editor/services/local-media-persist"),
		import("@/packages/actioneditor-editor/stores/project-store"),
	]);
	for (const { mediaId } of mediaOnlyInThisBrowser()) {
		const blob = useProjectStore.getState().getMediaItem(mediaId)?.blob;
		if (blob) void persistImportedMedia(mediaId, blob);
	}
}
