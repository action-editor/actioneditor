import { randomUUID } from "node:crypto";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { isSupportAdminUser } from "@/lib/livestream/admin";
import { getPipelineMembership, roleSatisfies } from "@/lib/pipeline/access";
import { postToAccountNow } from "@/lib/posting/direct";
import {
	boardForRole,
	canPost,
	normaliseSocialData,
	replaceEditText,
	SOCIAL_BOARD_PROVIDER,
	type SocialBoardData,
	type SocialBoardRow,
} from "@/lib/social/board";
import { getServiceSupabase } from "@/lib/supabase/service";
import { fileTranscript } from "@/lib/transcript/file";

export async function socialEditorContext(): Promise<{
	editor: boolean;
	userId: string | null;
}> {
	const cookieStore = await cookies();
	const userId = readSessionCookie(cookieStore.get(SESSION_COOKIE)?.value);
	if (!userId) return { editor: false, userId: null };
	const supabase = getServiceSupabase();
	const editor = await isSupportAdminUser(supabase, userId);
	return { editor, userId };
}

export function presentBoard(
	row: Omit<SocialBoardRow, "editor">,
	editor: boolean,
	seeHiddenContentLinks = false,
): SocialBoardRow {
	return {
		...row,
		data: boardForRole(row.data, editor, seeHiddenContentLinks),
		editor,
	};
}

export async function saveSocialBoard(
	id: string,
	data: SocialBoardData,
	title?: string,
): Promise<void> {
	const supabase = getServiceSupabase();
	const updates: Record<string, unknown> = {
		data,
		updated_at: new Date().toISOString(),
	};
	if (title !== undefined) updates.title = title.slice(0, 200);
	const { error } = await supabase
		.from("social_boards")
		.update(updates)
		.eq("id", id);
	if (error) throw new Error(error.message);
}

/**
 * Copy an existing transcript onto a social-board key. The source row is read
 * and not updated.
 */
export async function copyTranscriptToSocialBoard(opts: {
	boardSourceId: string;
	fromProvider: string;
	fromFileId: string;
	filename: string;
	userId: string;
}): Promise<{ wordCount: number }> {
	const supabase = getServiceSupabase();
	const { data, error } = await fileTranscript(supabase, "external_media_transcripts", "transcript_json, transcript_text, transcript_status, content_type")
		.eq("provider", opts.fromProvider)
		.eq("provider_file_id", opts.fromFileId)
		.maybeSingle();
	if (error) throw new Error(error.message);
	if (!data || data.transcript_status !== "done" || !data.transcript_json) {
		throw new Error("No completed transcript for that file");
	}
	const words = (data.transcript_json as { words?: unknown[] }).words;
	const { error: upErr } = await supabase
		.from("external_media_transcripts")
		.upsert(
			{
				provider: SOCIAL_BOARD_PROVIDER,
				provider_file_id: opts.boardSourceId,
				filename: opts.filename,
				content_type: data.content_type,
				transcript_status: "done",
				transcript_json: data.transcript_json,
				transcript_text: data.transcript_text,
				transcript_updated_at: new Date().toISOString(),
				created_by: opts.userId,
			},
			{ onConflict: "provider,provider_file_id" },
		);
	if (upErr) throw new Error(upErr.message);
	return { wordCount: Array.isArray(words) ? words.length : 0 };
}

export async function postSocialClip(opts: {
	userId: string;
	data: SocialBoardData;
	clipId: string;
	channelId: string;
}): Promise<{ ghlPostId: string | null }> {
	const gate = canPost(opts.data, opts.clipId, opts.channelId);
	if (!gate.ok) {
		const err = new Error(gate.error) as Error & { status: number };
		err.status = gate.status;
		throw err;
	}
	const supabase = getServiceSupabase();
	const { data: connection, error } = await supabase
		.from("user_social_connections")
		.select("id, platform")
		.eq("id", gate.channel.connectionId)
		.eq("user_id", opts.userId)
		.maybeSingle();
	if (error) throw new Error(error.message);
	if (!connection) throw new Error("No connected page for this channel");
	const hashtags = gate.copy.hashtags.join(" ");
	const summary = [gate.copy.description, hashtags].filter(Boolean).join("\n");
	// Core posting: the account's own publisher, recorded in the post history.
	const { outcome } = await postToAccountNow({
		userId: opts.userId,
		connectionId: connection.id as string,
		source: "board",
		intentId: randomUUID(),
		item: {
			source_video_url: gate.clip.exportUrl || "",
			trimmed_video_url: gate.clip.exportUrl || undefined,
			clip_title: gate.copy.title,
			social_meta: {
				platforms: [
					{
						platform: (connection.platform as string) || gate.channel.platform,
						title: gate.copy.title,
						description: summary,
						tags: gate.copy.hashtags,
					},
				],
			},
		},
	});
	if (outcome.state === "failed") throw new Error(outcome.message);
	if (outcome.state === "unknown") {
		throw new Error("The posting service did not answer, so it is not known whether this was posted. Check the account before posting again.");
	}
	return { ghlPostId: outcome.externalPostId ?? null };
}

export function readBoardData(raw: unknown): SocialBoardData {
	return normaliseSocialData(raw);
}

/** A new template row with the same edit, after on-screen text replacements. */
export async function cloneSocialTemplate(opts: {
	userId: string;
	templateId: string;
	name: string;
	replacements: { find: string; replace: string }[];
}): Promise<string> {
	const supabase = getServiceSupabase();
	const { data: source, error } = await supabase
		.from("shotstack_templates")
		.select("name, edit, default_env")
		.eq("id", opts.templateId)
		.maybeSingle();
	if (error) throw new Error(error.message);
	if (!source) throw new Error("Template not found");
	const now = new Date().toISOString();
	const { data: row, error: insertError } = await supabase
		.from("shotstack_templates")
		.insert({
			user_id: opts.userId,
			name: opts.name || `${source.name as string} revision`,
			edit: replaceEditText(source.edit ?? {}, opts.replacements),
			default_env: source.default_env === "stage" ? "stage" : "v1",
			is_builtin: false,
			source_path: null,
			kind: "master",
			parent_template_id: opts.templateId,
			updated_at: now,
		})
		.select("id")
		.single();
	if (insertError || !row?.id) {
		throw new Error(insertError?.message ?? "Could not save the new template");
	}
	return row.id as string;
}

/** Largest edit a plan visitor may save as a version (serialized). */
export const MAX_SOCIAL_EDIT_CHARS = 2 * 1024 * 1024;

/**
 * Whether `userId` may write a version into the template owner's account: the
 * plan's editor, the owner themselves, or an owner/editor of a pipeline linked
 * to this plan that the template owner owns.
 */
export async function canSaveSocialVersion(opts: {
	userId: string | null;
	editor: boolean;
	templateOwnerId: string;
	pipelineLinks: { pipelineId: string }[];
}): Promise<boolean> {
	if (!opts.userId) return false;
	if (opts.editor || opts.userId === opts.templateOwnerId) return true;
	const supabase = getServiceSupabase();
	for (const link of opts.pipelineLinks) {
		const membership = await getPipelineMembership(supabase, link.pipelineId, opts.userId);
		if (
			membership &&
			membership.ownerId === opts.templateOwnerId &&
			roleSatisfies(membership.role, "editor")
		) {
			return true;
		}
	}
	return false;
}

/** A new template row owned by the same account, with the edit someone made on the plan. */
export async function saveSocialTemplateEdit(opts: {
	templateId: string;
	name: string;
	edit: Record<string, unknown>;
	/** Who is saving; refused unless canSaveSocialVersion allows it. */
	userId: string | null;
	editor: boolean;
	pipelineLinks: { pipelineId: string }[];
}): Promise<string> {
	const timeline = opts.edit.timeline;
	if (!timeline || typeof timeline !== "object" || Array.isArray(timeline)) {
		throw new Error("That edit could not be saved");
	}
	if (JSON.stringify(opts.edit).length > MAX_SOCIAL_EDIT_CHARS) {
		throw Object.assign(new Error("That edit is too large to save"), { status: 413 });
	}
	const supabase = getServiceSupabase();
	const { data: source, error } = await supabase
		.from("shotstack_templates")
		.select("user_id, name, default_env")
		.eq("id", opts.templateId)
		.maybeSingle();
	if (error) throw new Error(error.message);
	if (!source?.user_id) throw new Error("Template not found");
	// The new row lands in the template owner's account.
	const allowed = await canSaveSocialVersion({
		userId: opts.userId,
		editor: opts.editor,
		templateOwnerId: source.user_id as string,
		pipelineLinks: opts.pipelineLinks,
	});
	if (!allowed) {
		throw Object.assign(
			new Error(opts.userId ? "Only the plan's owner or editors can save a version" : "Sign in to save a version"),
			{ status: opts.userId ? 403 : 401 },
		);
	}
	const now = new Date().toISOString();
	const { data: row, error: insertError } = await supabase
		.from("shotstack_templates")
		.insert({
			user_id: source.user_id,
			name: opts.name || `${source.name as string} version`,
			edit: opts.edit,
			default_env: source.default_env === "stage" ? "stage" : "v1",
			is_builtin: false,
			source_path: null,
			kind: "master",
			parent_template_id: opts.templateId,
			updated_at: now,
		})
		.select("id")
		.single();
	if (insertError || !row?.id) {
		throw new Error(insertError?.message ?? "Could not save the new template");
	}
	return row.id as string;
}
