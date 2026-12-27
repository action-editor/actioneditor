/**
 * Which open edit a generation belongs to when the person's own cloud machine sends it to their
 * Hugging Face studio (lib/mcp/relay.ts studioOnOwnMachine).
 *
 * In a tab, the finished clip goes in the project open there. On the machine, a job that names no
 * edit runs beside the page's other jobs with no project, and only answers with the file's address
 * (lib/fleet/own-machine-studio.ts studioJobRunsBeside). So the edit is looked up here and put on the
 * job, as the relay does for every other editor call: the page that holds the edit runs the job, and
 * the clip lands in it.
 */

import { isOwnCloudInstanceId } from "@/lib/fleet/own-cloud-hosts";
import { McpToolError } from "@/lib/mcp/types";
import type { getServiceSupabase } from "@/lib/supabase/service";
import {
	EDITOR_SESSION_WINDOW_MS,
	type EditorSession,
	editorSessionLostMessage,
	listOpenSessions,
	requestEditorSessionWake,
	resolveEditorSession,
} from "./editor-session";

/**
 * The result goes on a timeline though the call names no edit. editor_animate_image always places its
 * clip; a picture, a scene and an interview are kept as files unless the call says `add: true`. An
 * edited picture (editor_compose_image, which has no `add`) is handed back for editor_add_media.
 */
export function studioResultIsPlaced(tool: string, args: Record<string, unknown>): boolean {
	if (tool === "editor_animate_image") return args.add !== false;
	return PLACED_WHEN_ASKED.has(tool) && args.add === true;
}

const PLACED_WHEN_ASKED: ReadonlySet<string> = new Set(["editor_generate_image", "editor_animate_scene", "editor_interview"]);

/**
 * The edit a call that names none is working on: this AI app's own, or the only one, touched in the
 * last half hour. Null when that is a guess: the job then runs with no project and answers with the
 * file's address, which can go in any of them.
 */
export function editInProgress(sessions: readonly EditorSession[], mcpClientId: string | null, now: number): EditorSession | null {
	const recent = sessions
		.filter((s) => now - Date.parse(s.lastEditAt) < EDITOR_SESSION_WINDOW_MS)
		.sort((a, b) => Date.parse(b.lastEditAt) - Date.parse(a.lastEditAt));
	const mine = mcpClientId ? recent.filter((s) => s.mcpClientId === mcpClientId) : [];
	return mine[0] ?? (recent.length === 1 ? recent[0] : null);
}

const named = (args: Record<string, unknown>, key: string): string | null => {
	const value = args[key];
	return typeof value === "string" && value.trim() ? value.trim() : null;
};

/**
 * The arguments a studio job runs with the second time. Its edit is looked up again: the page that
 * held it may be gone, and the machine then opens it from its save. An edit that is closed or was
 * never saved takes no clip any more, so the file is made without it and answered by its address.
 */
export async function studioRetryArgs(opts: {
	supabase: ReturnType<typeof getServiceSupabase>;
	userId: string;
	tool: string;
	args: Record<string, unknown>;
}): Promise<Record<string, unknown>> {
	const { __sessionId, __deviceId: _device, __wakeTemplateId: _template, ...args } = opts.args;
	if (typeof __sessionId !== "string" || !__sessionId.trim()) return args;
	const { templateId: _named, ...rest } = args;
	const edit = await studioSessionStamps({ ...opts, mcpClientId: null, args: { ...rest, sessionId: __sessionId } }).catch(() => null);
	return { ...args, ...edit };
}

/** What the job carries so that the page holding its edit runs it, or null when it belongs to none. */
export async function studioSessionStamps(opts: {
	supabase: ReturnType<typeof getServiceSupabase>;
	userId: string;
	mcpClientId: string | null;
	tool: string;
	args: Record<string, unknown>;
	now?: number;
}): Promise<Record<string, unknown> | null> {
	const { supabase, userId, mcpClientId, tool, args } = opts;
	const sessionId = named(args, "sessionId");
	const templateId = named(args, "templateId");
	let session: EditorSession | null = null;
	if (sessionId || templateId) {
		({ session } = await resolveEditorSession({ supabase, userId, mcpClientId, sessionId, templateId }));
	} else if (studioResultIsPlaced(tool, args)) {
		session = editInProgress(await listOpenSessions(supabase, userId), mcpClientId, opts.now ?? Date.now());
	}
	if (!session) return null;
	// Held by a page of the machine right now. One a tab held is not: no tab of theirs is open. One on
	// a machine of the site's is put away after its idle minute, and the person's machine opens it then.
	const held =
		session.realmOnline && session.surface === "worker" && isOwnCloudInstanceId(session.instanceId) ? session.deviceId : null;
	if (!held && !session.templateId) {
		// Never saved, and the page that held it is gone: there is no project to put anything in.
		if (sessionId) throw new McpToolError(editorSessionLostMessage({ deviceId: session.deviceId }), 503);
		return null;
	}
	if (!held) await requestEditorSessionWake(supabase, session.id);
	return {
		__sessionId: session.id,
		...(held ? { __deviceId: held } : {}),
		...(session.templateId ? { __wakeTemplateId: session.templateId } : {}),
	};
}
