/**
 * A saved-template render loads that template into the page's one project
 * store (loadTemplateForRender → loadTemplateIntoStore → loadProject). In a tab
 * where a person has the editor open, that replaced the project on screen with
 * the rendered one: their unsaved edits were gone from the editor, its next
 * save was refused ("the open project belongs to template …", shown as "Save
 * failed"), and later edits landed on the wrong project. An agent rendering
 * stills of its own templates did this to the user's open tab.
 *
 * So a tab with the editor open does not take these jobs, and says so in its
 * presence (`capabilities.editorOpen`) so the server sends them to a cloud
 * editor instead of waiting for it; nor does a page holding an editor session,
 * unless it is that session's own template saved as it stands (below; presence
 * `capabilities.sessionSaved`). Both renderers, the tab's and a box's, render
 * the template as saved, and before either is asked the pages holding a
 * session of that template save it (lib/mcp/save-first.ts): the saved copy is
 * then the session's work, and its own page may take the render. The in-app
 * Director saves the template on screen through the editor's own save and
 * renders it with the editor's own export (directorRenderPlace).
 */

import { savedFirstFields } from "./save-first";

/** Tools whose handler loads a saved template into the page's project store. */
export const TEMPLATE_LOADING_RENDER_TOOLS: ReadonlySet<string> = new Set([
	"template_render_image",
	"template_render_video",
	"template_render_gif",
	"template_render_audio",
]);

/** True in a page where the editor host is mounted (a person's editor tab). */
export function visibleEditorOpen(): boolean {
	if (typeof window === "undefined") return false;
	return typeof (window as unknown as { __mediaEditorHostSave?: unknown }).__mediaEditorHostSave === "function";
}

/** The claim rule, as the tab applies it. */
export function renderWouldReplaceOpenEditor(tool: string, editorOpen: boolean, boxPage: boolean): boolean {
	return editorOpen && !boxPage && TEMPLATE_LOADING_RENDER_TOOLS.has(tool);
}

/**
 * Whether the editor session a page holds is saved as it stands: it has a
 * template, and autosave's hash of the project matches the last one saved or
 * loaded there (auto-save.ts hasUnsavedProjectChanges; null, cannot tell,
 * counts as unsaved). `unsaved` is called only for a session with a template:
 * it hashes the whole project.
 */
export function heldSessionSaved(held: { templateId: string | null } | null, unsaved: () => boolean | null): boolean {
	return !!held?.templateId && unsaved() === false;
}

/**
 * The same store holds an editor session's project in a page with no editor
 * on screen: a dashboard tab that ran editor_begin or woke a session in place.
 * (A hidden realm and a box's session page hold one too but take no unpinned
 * work; a box's main page is not meant to hold one.) Loading a saved template
 * over that project is safe only when it is the session's own template and the
 * session is saved as it stands: then the project loaded is the one it held.
 * Any other load loses work: another template made the session's next edits
 * land on the rendered one, and the session's own template with edits not
 * saved dropped them. A loaded copy also starts the undo history again.
 *
 * Not done: putting the session's project back after a render, since the
 * title, graphics, speed and scene engines hold state outside the store and a
 * park or autosave during the render would save the rendered copy. Such a
 * render runs in another page of the user's or on a cloud editor.
 *
 * `held` is the session this page holds (editor-session-realm.ts), `templateId`
 * the template the render loads.
 */
export function savedCopyWouldReplaceSession(
	held: { templateId: string | null } | null,
	templateId: unknown,
	unsaved: () => boolean | null,
): boolean {
	if (held === null) return false;
	return held.templateId !== templateId || !heldSessionSaved(held, unsaved);
}

/** The claim rule for a page holding a session, as the tab applies it. */
export function renderWouldReplaceHeldSession(
	tool: string,
	held: { sessionId: string; templateId: string | null } | null,
	templateId: unknown,
	unsaved: () => boolean | null,
): boolean {
	return TEMPLATE_LOADING_RENDER_TOOLS.has(tool) && savedCopyWouldReplaceSession(held, templateId, unsaved);
}

/**
 * What a render says when it ran over the session its page holds (allowed
 * above: that session's own template, saved as it stands, as a render saves it
 * first): the session now holds the saved copy it loaded, with its undo steps
 * put back from the edit history saved with it (restoreSavedEditHistory), so
 * its next save keeps them.
 */
export function sessionReloadFields(sessionId: string | null): { sessionReloaded?: string; sessionNote?: string } {
	if (!sessionId) return {};
	return {
		sessionReloaded: sessionId,
		sessionNote: `Rendered in the tab holding editor session ${sessionId}, saved as it stood: the session now holds the saved copy it loaded, still bound to this template at the version rendered, with its undo steps restored from the edit history saved with it.`,
	};
}

/** The editor's own render of the project on screen, for each saved-template render. */
export const ON_SCREEN_RENDER_TOOLS: Readonly<Record<string, string>> = {
	template_render_video: "editor_export_video",
	template_render_image: "editor_render_preview",
	template_render_gif: "editor_render_gif",
	template_render_audio: "editor_export_audio",
};

/** Said with a render of the project on screen, in the chat and the result. */
export const ON_SCREEN_RENDER_NOTE =
	"Rendered what is on screen with the editor's own export: the project open in the editor as it stands. The saved template was not loaded over it, so nothing on screen changed and its undo history is kept.";

/**
 * Where the in-app Director runs a saved-template render
 * (lib/ai-director/run-mcp-tool.ts), once the template is saved first (the
 * editor's own save on screen, the page's session save otherwise):
 * - "screen": the template is the one open in the editor on screen, so the tab
 *   renders that project as it stands with the editor's own export (the
 *   Export button's engine): the copy just saved, with nothing loaded over it,
 *   where loading the saved copy would replace the project on screen and
 *   start its undo history again;
 * - "server": this tab must not load it (another template over the editor on
 *   screen, or one the session this page holds would lose work to), so the
 *   relay places it, as for any agent;
 * - "tab": this tab may load it (its own handler, or the relay for a video).
 */
export function directorRenderPlace(input: {
	templateId: unknown;
	editorOpen: boolean;
	/** The template the project on screen is saved as, when the editor is open. */
	openTemplateId: string | null;
	held: { templateId: string | null } | null;
	unsaved: () => boolean | null;
}): "screen" | "server" | "tab" {
	if (input.editorOpen) {
		const named = typeof input.templateId === "string" && input.templateId !== "";
		return named && input.templateId === input.openTemplateId ? "screen" : "server";
	}
	return savedCopyWouldReplaceSession(input.held, input.templateId, input.unsaved) ? "server" : "tab";
}

/**
 * A finished render of a saved template says what it rendered: the template as
 * last saved, whichever renderer ran it (a tab or a cloud editor), and what
 * saving its sessions first came to (`savedFirst`, from the relay's stamp:
 * lib/mcp/save-first.ts). With no stamp and `openSessionId` (a live editor
 * session of that template no page answered for), it says that edits the
 * session has not saved are not in the render, unless it ran in that
 * session's own page, which had none (`sessionReloaded`).
 */
export function markRenderedFromSaved(
	tool: string,
	result: unknown,
	openSessionId?: string | null,
	savedFirst?: unknown,
): unknown {
	if (!TEMPLATE_LOADING_RENDER_TOOLS.has(tool)) return result;
	if (!result || typeof result !== "object" || Array.isArray(result)) return result;
	const out: Record<string, unknown> = { ...(result as Record<string, unknown>), fromSaved: true };
	const stamped = savedFirstFields(savedFirst);
	if (stamped) return { ...out, ...stamped };
	if (openSessionId && out.sessionReloaded !== openSessionId) {
		out.savedCopyNote = `Rendered the template as last saved. Editor session ${openSessionId} has it open, and it was not saved first (no page holding it answered), so edits that session has not saved are not in this render: call editor_save_template with that sessionId and render again to include them, or render the session itself (editor_render_preview for a still, editor_export_video).`;
	}
	return out;
}
