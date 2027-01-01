/**
 * In-place template switch from the editor host (saves, then loads).
 */

export type OpenTemplateMeta = {
	id: string;
	name: string;
	isBuiltin: boolean;
	isOwned: boolean;
};

/** What the editor on screen goes by once this template is open in it, from its row as the route answers it. */
export function openTemplateMeta(
	templateId: string,
	row: { name?: unknown; is_builtin?: unknown; user_id?: unknown },
	userId: string | null | undefined,
): OpenTemplateMeta {
	const me = userId?.trim() ?? "";
	const owner = typeof row.user_id === "string" ? row.user_id.trim() : "";
	const isBuiltin = !!row.is_builtin;
	return {
		id: templateId,
		name: typeof row.name === "string" && row.name.trim() ? row.name : "Untitled",
		isBuiltin,
		isOwned: !!me && owner === me && !isBuiltin,
	};
}

/**
 * An account's editor on screen, for whoever puts another project in it: an
 * agent, or the chat that goes on with a deck it built. Its saves go to the
 * template it has open, so it has to hear of the next one in the step that
 * puts it there. A guest's has hooks of its own (services/guest-local-template.ts).
 */
export interface EditorOnScreen {
	/** The template its saves go to. */
	id(): string;
	/** Who is signed in: tells whose a template is. */
	readonly userId: string | null;
	/** Save what is open, before something else takes its place. Never throws: what could not be saved has its copy in this browser. */
	saveBeforeLeaving(): Promise<void>;
	/** The store holds this template's project now: saves go there, and the address names it. */
	follow(meta: OpenTemplateMeta): void;
}

export const EDITOR_ON_SCREEN_KEY = "__mediaEditorOnScreen";

/** The account's editor in this page, or null: none is open, or it is a guest's. */
export function editorOnScreen(): EditorOnScreen | null {
	if (typeof window === "undefined") return null;
	return ((window as unknown as Record<string, unknown>)[EDITOR_ON_SCREEN_KEY] as EditorOnScreen | undefined) ?? null;
}

export function getHostOpenTemplate():
	| ((id: string) => Promise<void>)
	| undefined {
	if (typeof window === "undefined") return undefined;
	const fn = (window as unknown as Record<string, unknown>)
		.__mediaEditorOpenTemplate;
	return typeof fn === "function"
		? (fn as (id: string) => Promise<void>)
		: undefined;
}

/** Load a template as a new editor tab, or navigate to it. */
export function openTemplateInEditor(
	templateId: string,
	editorUrlPrefix?: string | null,
	opts?: {
		pipelineId?: string | null;
		title?: string | null;
	},
): void {
	const id = templateId.trim();
	if (!id) return;
	// Dynamic import avoids a cycle: editor-tabs uses getHostOpenTemplate from here.
	void import("../services/editor-tabs")
		.then(({ openEditorTab }) =>
			openEditorTab({
				templateId: id,
				title: opts?.title ?? null,
				pipelineId: opts?.pipelineId ?? null,
			}),
		)
		.catch(() => {
			const host = getHostOpenTemplate();
			if (host) {
				void host(id);
				return;
			}
			if (!editorUrlPrefix) return;
			window.location.href = `${editorUrlPrefix}/${id}`;
		});
}
