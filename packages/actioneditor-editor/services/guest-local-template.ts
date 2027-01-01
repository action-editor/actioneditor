/**
 * A guest's agent works on the projects kept on this device the way an
 * account's works on template rows, and neither calls a server:
 *
 * - editor_open reads the project from IndexedDB (`readTemplateOnThisDevice`,
 *   used by lib/ai-director/load-template-into-store.ts);
 * - editor_save_template writes the open project there (`saveGuestTemplate`,
 *   through saveProjectAsTemplate's guest branch in lib/editor/automation.ts).
 *
 * The guest editor on screen saves the store's project to the project it has
 * open (editor-host.tsx). So when an agent opens another project in
 * place, or names the open one, the editor is told (`adopt`): its next save
 * goes to that project under that name, and a reload of the page opens it.
 * Without that, the editor's next save would write the newly opened project
 * over the one it had open.
 */

import type { MediaEditorContext } from "@/app/(workspace)/workspace/media/media-editor-context";
import { isLocalTemplateId } from "@/lib/editor/session";
import { mcpRowShownMessage } from "@/lib/template/sync";
import type { LocalTemplateRow } from "./local-projects";

/** What the guest editor on screen puts on `window` (editor-host.tsx). */
export interface GuestEditorHostHooks {
	/** The project on this device that the editor saves to. */
	id(): string | null;
	/** Save to this project from now on, under this name; the page URL names it. */
	adopt(meta: { id: string; name: string }): void;
}

export const GUEST_EDITOR_HOST_KEY = "__mediaEditorLocalTemplate";

/** The guest editor on screen, or null (no editor in this page, or not a guest's). */
export function guestEditorHost(): GuestEditorHostHooks | null {
	if (typeof window === "undefined") return null;
	const hooks = (window as unknown as Record<string, unknown>)[GUEST_EDITOR_HOST_KEY] as
		| Partial<GuestEditorHostHooks>
		| undefined;
	return hooks && typeof hooks.id === "function" && typeof hooks.adopt === "function"
		? (hooks as GuestEditorHostHooks)
		: null;
}

/** A template that is not one of this device's projects, said to a guest's agent. */
export function notOnThisDeviceMessage(templateId: string): string {
	return `Template ${templateId} is not on this device. A guest's projects are kept in this browser: template_list shows them.`;
}

/** The fields loadTemplateIntoStore reads from a template row, for a project on this device. */
export interface DeviceTemplateRow {
	edit: Record<string, unknown>;
	name: string;
	updated_at: string;
	kind: "master";
}

type ReadRow = (id: string) => Promise<LocalTemplateRow | null>;

async function readRow(id: string): Promise<LocalTemplateRow | null> {
	const { readLocalTemplate } = await import("./local-projects");
	return readLocalTemplate(id);
}

/** A project saved on this device, shaped as the template route answers. No fetch. */
export async function readTemplateOnThisDevice(templateId: string, read: ReadRow = readRow): Promise<DeviceTemplateRow> {
	const row = isLocalTemplateId(templateId) ? await read(templateId) : null;
	if (!row) {
		throw new Error(
			isLocalTemplateId(templateId)
				? `No project ${templateId} is saved on this device. template_list shows the ones that are.`
				: notOnThisDeviceMessage(templateId),
		);
	}
	return {
		edit: row.edit,
		name: row.name,
		updated_at: new Date(row.updatedAt).toISOString(),
		kind: "master",
	};
}

export interface GuestSaveDeps {
	/** The project in the store. */
	project(): { id: string; name: string };
	/** The template the project was last loaded from or saved to (project-template-binding.ts). */
	boundTemplateFor(projectId: string): string | null;
	host(): GuestEditorHostHooks | null;
	/** Whether the project is shown as a Merge Data row fills it: what is in the store then is that row's, not every row's. */
	rowShown(): boolean;
	readRow: ReadRow;
	/** saveProjectAsTemplate: for a guest it writes this device's copy and returns its id. */
	save(name: string, opts: { templateId?: string; preserveName: boolean; markSaved?: boolean }): Promise<string>;
}

export interface GuestSaveResult {
	ok: true;
	templateId: string;
	name: string;
	saved: "created" | "overwrote";
	savedTo: "this device";
	note: string;
	nextStep: {
		workflow: "editor-authoring";
		step: number;
		label: string;
		args: Record<string, unknown>;
		alternatives: Array<{ tool: string; label: string; args: Record<string, unknown> }>;
	};
}

function str(v: unknown): string {
	return typeof v === "string" ? v.trim() : "";
}

function localOrNull(id: string | null | undefined): string | null {
	return id && isLocalTemplateId(id) ? id : null;
}

/**
 * editor_save_template for a guest. Saves onto the project the editor has
 * open (or a copy with `asNew`), on this device; a templateId naming any
 * other template is refused, since writing the open project over another of
 * this device's projects would lose that one. So is a save while a Merge Data
 * row is shown, as an account's is.
 */
export async function saveGuestTemplate(args: Record<string, unknown>, deps: GuestSaveDeps): Promise<GuestSaveResult> {
	if (deps.rowShown()) throw new Error(mcpRowShownMessage(false));
	const project = deps.project();
	const host = deps.host();
	const openId =
		localOrNull(host?.id()) ?? localOrNull(deps.boundTemplateFor(project.id)) ?? localOrNull(project.id);
	const explicitId = str(args.templateId);
	if (explicitId && explicitId !== openId) {
		throw new Error(
			isLocalTemplateId(explicitId)
				? `${explicitId} is not the project open in this editor${openId ? ` (${openId})` : ""}. Open it with editor_open first, or save without templateId to save the open project.`
				: notOnThisDeviceMessage(explicitId),
		);
	}
	const asNew = args.asNew === true;
	const saveId = asNew ? undefined : (openId ?? undefined);
	// As an account's save names it: a name given, else the project's own unless
	// it is the empty-project placeholder, which never renames a saved project.
	const explicitName = str(args.name);
	const projectName = project.name.trim();
	const placeholderName = !projectName || projectName === "Untitled" || projectName === "Untitled Template";
	const name = explicitName || (placeholderName ? "" : projectName) || "Untitled Template";
	const preserveName = !explicitName && placeholderName && !!saveId;
	const existed = saveId ? !!(await deps.readRow(saveId)) : false;
	// Saved where the editor on screen saves: its autosave has nothing left to write, and
	// editor_state says so. A copy leaves the open project as unsaved as it was.
	const templateId = await deps.save(name, { templateId: saveId, preserveName, markSaved: !asNew });
	const savedName = (await deps.readRow(templateId))?.name ?? name;
	// The editor on screen keeps saving here, under this name. A copy stays a copy.
	if (!asNew) host?.adopt({ id: templateId, name: savedName });
	return {
		ok: true,
		templateId,
		name: savedName,
		saved: existed ? "overwrote" : "created",
		savedTo: "this device",
		note:
			asNew && openId
				? `Saved a copy on this device; the editor stays on ${openId}. Nothing was uploaded.`
				: "Saved on this device. Nothing was uploaded.",
		nextStep: {
			workflow: "editor-authoring",
			step: 3,
			label: "Saved on this device. Done unless the user asks for a file",
			args: {},
			alternatives: [
				{ tool: "editor_export_video", label: "User asked for a video file", args: {} },
				{ tool: "editor_open", label: "Open this project again later", args: { templateId } },
			],
		},
	};
}

/** The real wiring: the store, the binding, the editor on screen, IndexedDB, the agent save. */
export async function guestSaveDeps(context: MediaEditorContext): Promise<GuestSaveDeps> {
	const [{ useProjectStore }, { boundTemplateFor }, { saveProjectAsTemplate }, { visibleEditorOpen }, { loadProjectEdit, rowShown }] =
		await Promise.all([
			import("../stores/project-store"),
			import("./project-template-binding"),
			import("@/lib/editor/automation"),
			import("@/lib/mcp/visible-editor"),
			import("@/lib/editor/project-edit"),
		]);
	await loadProjectEdit();
	return {
		project: () => useProjectStore.getState().project,
		boundTemplateFor,
		host: guestEditorHost,
		rowShown,
		readRow,
		// Off the editor on screen, the session counts as saved once written, as
		// an account's agent save does. On screen it does too when the save went
		// to the project the editor itself saves to (a guest's row has no version
		// for the host to track); a copy does not.
		save: (name, opts) =>
			saveProjectAsTemplate(context, name, { ...opts, markSaved: opts.markSaved === true || !visibleEditorOpen() }),
	};
}

export interface GuestLeaveDeps extends GuestSaveDeps {
	/** Whether the editor holds this project with changes that are not saved yet. */
	hasUnsavedEdits(templateId: string): boolean;
	/** Keep what no save has, to be offered when the project is opened again. */
	keepCopy(): void;
}

/**
 * Before editor_begin or editor_open puts another project in a guest's editor
 * on screen: what is changed in the one open there and not saved yet is saved
 * onto its own row, and what may not be (changed under a table row) or was
 * changed meanwhile is kept. Nothing is written while the editor is still
 * opening that project: the store holds an empty one until then, and an AI app
 * that called in that second emptied the guest's last video (seen 2027-01-01).
 */
export async function keepGuestProjectBeforeLeaving(deps: GuestLeaveDeps): Promise<string | null> {
	const openId = localOrNull(deps.host()?.id());
	if (!openId) return null;
	const save = !deps.rowShown() && deps.hasUnsavedEdits(openId);
	if (save) await deps.save(deps.project().name, { templateId: openId, preserveName: true, markSaved: true });
	deps.keepCopy();
	return save ? openId : null;
}

/**
 * After editor_begin in a guest's editor on screen: the new project gets a row
 * of its own on this device and the editor saves there from now on. Without
 * this the editor went on saving to the project that was open before, so the
 * next save (the agent's, or autosave a minute later) wrote the new project
 * over the old one.
 */
export async function startGuestProjectOnThisDevice(deps: GuestSaveDeps): Promise<string | null> {
	const host = deps.host();
	if (!host) return null;
	const name = deps.project().name.trim() || "Untitled Template";
	const templateId = await deps.save(name, { preserveName: false, markSaved: true });
	host.adopt({ id: templateId, name: (await deps.readRow(templateId))?.name ?? name });
	return templateId;
}

/** guestSaveDeps plus what editor_begin and editor_open ask of the open project. */
export async function guestLeaveDeps(context: MediaEditorContext): Promise<GuestLeaveDeps> {
	const [save, { holdsOwnProject }, { autoSaveManager }] = await Promise.all([
		guestSaveDeps(context),
		import("@/lib/editor/project-edit"),
		import("./auto-save"),
	]);
	return {
		...save,
		// Not known counts as changed once it is not as it was opened: a template
		// whose narration is made as it opens has no saved state to compare with.
		hasUnsavedEdits: (templateId) =>
			holdsOwnProject(templateId) &&
			autoSaveManager.hasUnsavedProjectChanges() !== false &&
			!autoSaveManager.standsAsOpened(),
		keepCopy: () => autoSaveManager.keepCopyNow({ evenOff: true }),
	};
}

/** What a guest's save says about the pipeline: the one it joined, or that it is on none and how to put it on one. */
export interface GuestPipelineAnswer {
	pipelineId?: string;
	pipeline: string;
}

export interface GuestAttachDeps {
	readPipeline(id: string): Promise<{ id: string; name: string } | null>;
	assign(opts: { templateId: string; name: string; ratioId: string; pipelineId: string | null }): Promise<{ action: string; pipelineId: string | null }>;
	ratioId(): string;
}

/**
 * After a guest's editor_save_template: put the template on a pipeline saved
 * in this browser. `named` is the pipelineId the call gave or an earlier
 * editor_begin remembered; with none, the pipeline open in the editor is used.
 * A copy (`asNew`) joins a pipeline only when one is named.
 */
export async function attachGuestTemplateToPipeline(
	saved: { templateId: string; name: string },
	args: Record<string, unknown>,
	named: string | null,
	deps?: GuestAttachDeps,
): Promise<GuestPipelineAnswer> {
	const d = deps ?? (await guestAttachDeps());
	const explicit = str(args.pipelineId) || (named ?? "");
	const none =
		"Not on a pipeline: this project is saved on this device only. To put it on one, pipeline_list (or pipeline_create { name }), ask the person which, then editor_save_template { pipelineId }.";
	if (explicit && !(await d.readPipeline(explicit))) {
		return { pipeline: `Saved, but not put on a pipeline: no pipeline ${explicit} is saved in this browser. pipeline_list shows the ones that are; pipeline_create { name } makes one.` };
	}
	if (args.asNew === true && !explicit) return { pipeline: none };
	try {
		const out = await d.assign({ templateId: saved.templateId, name: saved.name, ratioId: d.ratioId(), pipelineId: explicit || null });
		if (out.pipelineId && (out.action === "new-group" || out.action === "unchanged")) {
			const name = (await d.readPipeline(out.pipelineId))?.name;
			return {
				pipelineId: out.pipelineId,
				pipeline: `On the pipeline ${name ? `"${name}"` : out.pipelineId}${out.action === "unchanged" ? " (it was already there)" : ""}, saved in this browser.`,
			};
		}
	} catch (err) {
		return { pipeline: `Saved, but it could not be put on a pipeline: ${err instanceof Error ? err.message : String(err)}` };
	}
	return { pipeline: none };
}

async function guestAttachDeps(): Promise<GuestAttachDeps> {
	const [{ readLocalPipeline }, { maybeAssignSavedTemplateToSelectedPipeline }, { useProjectStore }, { canvasRatioId }] = await Promise.all([
		import("./local-pipelines"),
		import("../editor/assign-saved-template-pipeline"),
		import("../stores/project-store"),
		import("@/lib/bulk-generate/row-templates"),
	]);
	return {
		readPipeline: readLocalPipeline,
		assign: maybeAssignSavedTemplateToSelectedPipeline,
		ratioId: () => {
			const { width, height } = useProjectStore.getState().project.settings;
			return canvasRatioId(width, height);
		},
	};
}
