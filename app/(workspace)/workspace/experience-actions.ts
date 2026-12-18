"use server";

import { revalidatePath } from "@/src/web/cache";
import { redirect } from "@/src/web/navigation";
import { processTemplateCaptionsForSave } from "@/lib/caption/srt-sync";
import { requireSessionActionUser } from "@/lib/auth/session";
import { getServiceSupabase } from "@/lib/supabase/service";
import { deleteTemplateForUser } from "@/lib/editor/template-routes";
import { visibleTemplateOrFilter } from "@/lib/editor/template-routes";
import { queueShotStackRender } from "@/integrations/shotstack";

/**
 * Generate + upload rich-caption SRTs and rewrite caption assets in `edit`
 * (mutated in place). Returns the `caption_srt_assets` rows, or null. Never
 * throws — caption processing must not block template saves.
 */
async function safeProcessTemplateCaptions(
	edit: Record<string, unknown>,
	internalUserId: string,
): Promise<unknown[] | null> {
	try {
		const processed = await processTemplateCaptionsForSave(edit, { internalUserId });
		return processed.captionAssets.length > 0 ? processed.captionAssets : null;
	} catch (err) {
		console.warn("[experience-actions] caption SRT processing failed:", err);
		return null;
	}
}

/*
 * The template actions below act on the signed-in user's templates (user_id,
 * or visibleTemplateOrFilter for what they may read). No form field names an
 * install.
 */

/** The media page under every experience address (the app has one). */
function revalidateMediaPage() {
	revalidatePath("/workspace/media", "page");
}

export async function createShotstackTemplate(formData: FormData) {
	const name = String(formData.get("name") ?? "").trim();
	const editRaw = String(formData.get("edit") ?? "").trim();
	const defaultEnv = formData.get("default_env") === "stage" ? "stage" : "v1";

	if (!name || !editRaw) {
		redirect(`/app/media?err=missing_fields`);
	}

	const { internalUserId } = await requireSessionActionUser();

	let edit: Record<string, unknown>;
	try {
		const parsed = JSON.parse(editRaw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			redirect(`/app/media?err=bad_json`);
		}
		edit = parsed as Record<string, unknown>;
	} catch {
		redirect(`/app/media?err=bad_json`);
	}

	const captionSrtAssets = await safeProcessTemplateCaptions(edit, internalUserId);

	const supabase = getServiceSupabase();
	const { error } = await supabase.from("shotstack_templates").insert({
		user_id: internalUserId,
		name,
		edit,
		default_env: defaultEnv,
		caption_srt_assets: captionSrtAssets,
		updated_at: new Date().toISOString(),
	});

	if (error) {
		redirect(`/app/media?err=save_failed`);
	}

	revalidateMediaPage();
	redirect(`/app/media`);
}

export async function deleteShotstackTemplate(formData: FormData) {
	const templateId = String(formData.get("templateId") ?? "");
	if (!templateId) return;

	const { internalUserId } = await requireSessionActionUser();
	const supabase = getServiceSupabase();
	const { data: row } = await supabase
		.from("shotstack_templates")
		.select("id, is_builtin")
		.eq("id", templateId)
		.maybeSingle();
	if (row?.is_builtin) {
		redirect(`/app/media?err=builtin_readonly`);
	}
	await deleteTemplateForUser(internalUserId, templateId);
	revalidateMediaPage();
}

export async function cloneShotstackTemplate(formData: FormData) {
	const templateId = String(formData.get("templateId") ?? "");
	if (!templateId) {
		redirect(`/app/media?err=missing_fields`);
	}
	const { internalUserId } = await requireSessionActionUser();
	const supabase = getServiceSupabase();
	const orFilter = await visibleTemplateOrFilter(internalUserId);
	const { data: source, error: sourceErr } = await supabase
		.from("shotstack_templates")
		.select("id, name, edit, default_env, is_builtin")
		.eq("id", templateId)
		.or(orFilter)
		.maybeSingle();
	if (sourceErr || !source) {
		redirect(`/app/media?err=not_found`);
	}
	const name = `${source.name} (copy)`;
	const now = new Date().toISOString();
	const { data: created, error } = await supabase
		.from("shotstack_templates")
		.insert({
			user_id: internalUserId,
			name,
			edit: (source.edit ?? {}) as Record<string, unknown>,
			default_env: source.default_env === "stage" ? "stage" : "v1",
			is_builtin: false,
			source_path: null,
			updated_at: now,
		})
		.select("id")
		.single();
	if (error || !created?.id) {
		redirect(`/app/media?err=save_failed`);
	}
	revalidateMediaPage();
	redirect(`/app/media/editor/${created.id}`);
}

export async function updateShotstackTemplate(formData: FormData) {
	const templateId = String(formData.get("templateId") ?? "");
	if (!templateId) {
		redirect(`/app/media?err=missing_fields`);
	}
	const nameRaw = String(formData.get("name") ?? "").trim();
	const editRaw = String(formData.get("edit") ?? "").trim();
	const defaultEnv = formData.get("default_env") === "stage" ? "stage" : "v1";

	if (!editRaw) {
		redirect(`/app/media?err=missing_fields`);
	}
	let edit: Record<string, unknown>;
	try {
		const parsed = JSON.parse(editRaw) as unknown;
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
			redirect(`/app/media?err=bad_json`);
		}
		edit = parsed as Record<string, unknown>;
	} catch {
		redirect(`/app/media?err=bad_json`);
	}
	const { internalUserId } = await requireSessionActionUser();
	const supabase = getServiceSupabase();
	const { data: existing } = await supabase
		.from("shotstack_templates")
		.select("id, is_builtin")
		.eq("id", templateId)
		.eq("user_id", internalUserId)
		.maybeSingle();
	if (!existing) {
		redirect(`/app/media?err=not_found`);
	}
	if (existing.is_builtin) {
		redirect(`/app/media?err=builtin_readonly`);
	}
	const captionSrtAssets = await safeProcessTemplateCaptions(edit, internalUserId);
	const updates: Record<string, unknown> = {
		edit,
		default_env: defaultEnv,
		caption_srt_assets: captionSrtAssets,
		updated_at: new Date().toISOString(),
	};
	if (nameRaw) {
		updates.name = nameRaw;
	}
	const { error } = await supabase
		.from("shotstack_templates")
		.update(updates)
		.eq("id", templateId)
		.eq("user_id", internalUserId)
		.eq("is_builtin", false);
	if (error) {
		redirect(`/app/media?err=save_failed`);
	}
	revalidateMediaPage();
	redirect(`/app/media`);
}

export type ShotstackRenderActionState =
	| { ok: true; id: string; status: string; url?: string }
	| { ok: false; error: string };

export async function queueShotstackRenderAction(
	_prev: ShotstackRenderActionState | null,
	formData: FormData,
): Promise<ShotstackRenderActionState> {
	const durationRaw = String(formData.get("duration_seconds") ?? "");
	const env = formData.get("env") === "stage" ? "stage" : "v1";
	const useOwnKey = formData.get("use_own_key") === "on";
	const templateId = String(formData.get("template_id") ?? "").trim();
	const editRaw = String(formData.get("edit") ?? "").trim();

	try {
		const { internalUserId } = await requireSessionActionUser();
		const supabase = getServiceSupabase();

		let edit: Record<string, unknown>;
		if (templateId) {
			const orFilter = await visibleTemplateOrFilter(internalUserId);
			const { data: row, error } = await supabase
				.from("shotstack_templates")
				.select("edit")
				.eq("id", templateId)
				.or(orFilter)
				.maybeSingle();
			if (error || !row?.edit || typeof row.edit !== "object") {
				return { ok: false, error: "Template not found" };
			}
			edit = row.edit as Record<string, unknown>;
		} else if (editRaw) {
			try {
				const parsed = JSON.parse(editRaw) as unknown;
				if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
					return { ok: false, error: "Invalid edit JSON" };
				}
				edit = parsed as Record<string, unknown>;
			} catch {
				return { ok: false, error: "Invalid edit JSON" };
			}
		} else {
			return { ok: false, error: "Provide a template or paste edit JSON" };
		}

		const duration_seconds = Number.parseFloat(durationRaw);
		if (!Number.isFinite(duration_seconds) || duration_seconds <= 0) {
			return { ok: false, error: "duration_seconds must be a positive number" };
		}

		const result = await queueShotStackRender(supabase, {
			userId: internalUserId,
			edit,
			duration_seconds,
			env,
			use_own_key: useOwnKey,
		});

		if (!result.ok) {
			return { ok: false, error: result.error };
		}

		revalidateMediaPage();
		return { ok: true, id: result.id, status: result.status, url: result.url };
	} catch (e) {
		const msg = e instanceof Error ? e.message : "Unauthorized or failed";
		return { ok: false, error: msg };
	}
}

// The Uploads page (/app/uploads) sends files to My Files from the browser
// (lib/storage/app-upload.ts); people's files are no longer kept in this
// install's Supabase.
