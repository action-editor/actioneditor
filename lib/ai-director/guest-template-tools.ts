/**
 * A guest's template tools: what an account's template_get, template_clone,
 * template_rename and template_delete do (lib/mcp/tools/templates.ts), over
 * the projects saved on this device
 * (packages/actioneditor-editor/services/local-projects.ts). template_list is
 * beside the other local tools in guest-tools.ts.
 *
 * The editor on screen saves the project it has open under the name it holds
 * (editor-host.tsx), so a change to that one project is made with the editor,
 * not behind it: a rename tells the editor the new name, and a delete of the
 * open project is refused, since the editor's next save would bring it back.
 *
 * Browser-safe; nothing here talks to a server.
 */

import { removeTemplateFromGroups } from "@/lib/bulk-generate/template-groups";
import type { BulkGenerateConfig } from "@/lib/bulk-generate/types";
import { isLocalTemplateId } from "@/lib/editor/session";
import { getByPath, type ShotstackEditLike, summarizeEdit } from "@/lib/template/edit-summary";
import type { LocalTemplateRow } from "@/packages/actioneditor-editor/services/local-projects";
import { changeGuestPipelineSettings } from "./guest-pipeline-tools";
import type { GuestLocalTool } from "./guest-tool-types";

function str(v: unknown): string {
	return typeof v === "string" ? v.trim() : "";
}

async function templateStore() {
	return import("@/packages/actioneditor-editor/services/local-projects");
}

const TEMPLATE_ID = { type: "string", description: "Template id (the `id` from template_list; `id` is also accepted)." } as const;
const ID_ALIAS = { type: "string", description: "Alias for templateId." } as const;

/** The template a call names (templateId, or id as template_list gives it), read from this device. */
async function templateRow(tool: string, args: Record<string, unknown>): Promise<LocalTemplateRow> {
	const id = str(args.templateId) || str(args.id);
	if (!id) throw new Error(`${tool} needs a templateId (or id). template_list names the templates saved on this device.`);
	const { notOnThisDeviceMessage } = await import("@/packages/actioneditor-editor/services/guest-local-template");
	if (!isLocalTemplateId(id)) throw new Error(notOnThisDeviceMessage(id));
	const { readLocalTemplate } = await templateStore();
	const row = await readLocalTemplate(id);
	if (!row) throw new Error(`No project ${id} is saved on this device. template_list shows the ones that are.`);
	return row;
}

/** The project the editor on screen saves to, or null (no editor in this page). */
async function openTemplateId(): Promise<string | null> {
	const { guestEditorHost } = await import("@/packages/actioneditor-editor/services/guest-local-template");
	return guestEditorHost()?.id() ?? null;
}

export const GUEST_TEMPLATE_TOOLS: GuestLocalTool[] = [
	{
		name: "template_get",
		description:
			"Inspect a template saved on this device by id. By default a compact summary of its layers (each clip's type, start, length, src/text, position, transitions) with its size and background. `path` reads one field of the raw edit JSON; raw:true returns the whole edit. It reads the saved copy: editor_state reads the project open in the editor.",
		inputSchema: {
			type: "object",
			properties: {
				templateId: TEMPLATE_ID,
				id: ID_ALIAS,
				path: { type: "string", description: 'Optional dot/bracket path into the raw edit JSON to return one field (e.g. "timeline.tracks[1].clips[0].length").' },
				raw: { type: "boolean", description: "Return the full raw edit JSON instead of a summary." },
			},
		},
		run: async (args) => {
			const row = await templateRow("template_get", args);
			const base = { id: row.id, name: row.name, isBuiltin: false, updatedAt: new Date(row.updatedAt).toISOString() };
			const path = str(args.path);
			if (path) {
				const { found, value } = getByPath(row.edit, path);
				return { ...base, path, found, value: found ? value : null };
			}
			if (args.raw === true) return { ...base, edit: row.edit ?? null };
			return { ...base, ...summarizeEdit(row.edit as ShotstackEditLike) };
		},
	},
	{
		name: "template_clone",
		description:
			'Copy a template saved on this device into a new one, also on this device. The name defaults to "{source} (copy)". The copy shares the original\'s media files; editor_open opens it.',
		inputSchema: {
			type: "object",
			properties: { templateId: TEMPLATE_ID, id: ID_ALIAS, name: { type: "string", description: "Name for the copy." } },
		},
		run: async (args) => {
			const row = await templateRow("template_clone", args);
			const { newLocalTemplateId, writeLocalTemplate } = await templateStore();
			const copy = await writeLocalTemplate({
				id: newLocalTemplateId(),
				name: str(args.name).slice(0, 200) || `${row.name} (copy)`,
				edit: row.edit,
				library: row.library,
				media: row.media,
				// Not the project the person was working on: the next visit still opens theirs.
				background: true,
			});
			return { ok: true, id: copy.id, name: copy.name, savedTo: "this device" };
		},
	},
	{
		name: "template_rename",
		description: "Rename a template saved on this device. The editor follows when it is the one open.",
		inputSchema: {
			type: "object",
			properties: { templateId: TEMPLATE_ID, id: ID_ALIAS, name: { type: "string", description: "New template name." } },
			required: ["name"],
		},
		run: async (args) => {
			const name = str(args.name).slice(0, 200);
			if (!name) throw new Error("template_rename needs a name.");
			const row = await templateRow("template_rename", args);
			const { guestEditorHost } = await import("@/packages/actioneditor-editor/services/guest-local-template");
			const host = guestEditorHost();
			const isOpen = host?.id() === row.id;
			if (isOpen) {
				// The project on screen has the name too, and editor_save_template saves under it:
				// rename it as editor_set_project { op: "rename" } does, or the old name comes back.
				const { useProjectStore } = await import("@/packages/actioneditor-editor/stores/project-store");
				const renamed = await useProjectStore.getState().renameProject(name);
				if (!renamed.success) throw new Error(`The project open in the editor could not be renamed${renamed.error?.message ? `: ${renamed.error.message}` : "."}`);
			}
			const { writeLocalTemplate } = await templateStore();
			const saved = await writeLocalTemplate({ ...row, name, background: true });
			// The editor's own save writes the name it holds for the open project: tell it.
			if (isOpen) host?.adopt({ id: saved.id, name: saved.name });
			return { ok: true, id: saved.id, name: saved.name };
		},
	},
	{
		name: "template_delete",
		description:
			"Delete a template saved on this device. Permanent: ask the person first. It leaves every pipeline group that holds it, and a group left with no templates is deleted (removedGroups), except a pipeline's last video group. The project open in the editor cannot be deleted this way: open another with editor_open first.",
		inputSchema: { type: "object", properties: { templateId: TEMPLATE_ID, id: ID_ALIAS } },
		run: async (args) => {
			const row = await templateRow("template_delete", args);
			if ((await openTemplateId()) === row.id) {
				throw new Error(
					`${row.id} ("${row.name}") is the project open in the editor, whose next save would bring it back. Open another project with editor_open first, or the person deletes it from the editor's project menu.`,
				);
			}
			// Out of the groups first: a group must not name a template that is gone.
			const { listLocalPipelines } = await import("@/packages/actioneditor-editor/services/local-pipelines");
			const removedGroups: Array<{ pipelineId: string; groupId: string; name: string }> = [];
			for (const pipeline of await listLocalPipelines()) {
				const bulk = pipeline.generation_settings?.bulkGenerate as BulkGenerateConfig | undefined;
				if (!bulk || !removeTemplateFromGroups(bulk, row.id).changed) continue;
				await changeGuestPipelineSettings("template_delete", pipeline.id, (gen) => {
					const removal = removeTemplateFromGroups(gen.bulkGenerate as BulkGenerateConfig | undefined, row.id);
					for (const g of removal.removedGroups) removedGroups.push({ pipelineId: pipeline.id, groupId: g.id, name: g.name });
					return { next: removal.changed ? { ...gen, bulkGenerate: removal.config } : gen, result: null };
				});
			}
			const { deleteLocalTemplate } = await templateStore();
			await deleteLocalTemplate(row.id);
			return { ok: true, deletedId: row.id, removedGroups };
		},
	},
];
