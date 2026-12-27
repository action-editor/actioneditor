/**
 * What a page writes the text of a clip in To review from: its speech, the
 * words on the video, or its title and summary. The server's text job asks the
 * same rules over its own tables (lib/social/social-job-data.ts).
 *
 * Client only: it reads the clip's template over the API, which refuses one
 * the account cannot open. A guest's is kept in this browser.
 */

import { textsInEdit } from "@/lib/bulk-generate/local-post-copy";
import { silentGrounding } from "@/lib/pipeline/agent/silent-copy";
import { chooseCopyGrounding, type GroundingChoice } from "@/lib/social/copy-text";
import { getEditorHost } from "@/packages/editor-host";

export interface ReviewClip {
	clip_title?: string | null;
	clip_reason?: string | null;
	template_id?: string | null;
	source_spans?: unknown;
	social_meta?: unknown;
}

/** The texts on a saved template, in the order it shows them. None when it is gone or is not this account's. */
export async function textsOfTemplate(templateId: string | null | undefined): Promise<string[]> {
	if (!templateId) return [];
	try {
		if (!getEditorHost().libraries.account) {
			const { readLocalTemplate } = await import("@/packages/actioneditor-editor/services/local-projects");
			return textsInEdit((await readLocalTemplate(templateId))?.edit);
		}
		const res = await fetch(`/api/editor/shotstack-templates/${encodeURIComponent(templateId)}`, { credentials: "include" });
		if (!res.ok) return [];
		return textsInEdit(((await res.json()) as { edit?: unknown } | null)?.edit);
	} catch {
		return [];
	}
}

export async function groundingForReviewClip(clip: ReviewClip, ctaLine?: string): Promise<GroundingChoice> {
	const social = (clip.social_meta ?? {}) as Record<string, unknown>;
	const found = chooseCopyGrounding({
		clipTranscript: typeof social.transcript === "string" ? social.transcript : "",
		clipNoSpeech: social.noSpeech === true,
		ideaTitle: clip.clip_title,
		ideaSummary: clip.clip_reason,
	});
	if (found.basis === "clip") return found;
	return silentGrounding(found, { item: clip, social, shown: await textsOfTemplate(clip.template_id), ctaLine });
}
