/**
 * In-place template switch from the editor host (saves, then loads).
 */

import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";

export type OpenTemplateMeta = {
	id: string;
	name: string;
	isBuiltin: boolean;
	isOwned: boolean;
};

export async function fetchOpenTemplateMeta(
	context: Pick<
		MediaEditorContext,
		"templatesApiBase" | "templatesApiQuery" | "userId"
	>,
	templateId: string,
): Promise<OpenTemplateMeta> {
	const qs = context.templatesApiQuery ? `?${context.templatesApiQuery}` : "";
	const res = await fetch(`${context.templatesApiBase}/${templateId}${qs}`, {
		credentials: "include",
	});
	if (!res.ok) {
		throw new Error(`Failed to load template (${res.status})`);
	}
	const data = (await res.json()) as {
		name?: unknown;
		is_builtin?: unknown;
		user_id?: unknown;
	};
	const userId = context.userId?.trim() ?? "";
	const owner =
		typeof data.user_id === "string" && data.user_id.trim()
			? data.user_id.trim()
			: "";
	const isBuiltin = !!data.is_builtin;
	return {
		id: templateId,
		name:
			typeof data.name === "string" && data.name.trim()
				? data.name
				: "Untitled",
		isBuiltin,
		isOwned: !!userId && owner === userId && !isBuiltin,
	};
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
