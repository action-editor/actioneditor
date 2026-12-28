/**
 * Generate All for a guest, and for a pipeline saved on this device only.
 *
 * The run (editor/generate/use-generate-run.ts) is the account's run with
 * three steps moved into this browser:
 *
 * - templates are read from, and each output's instance written to, the
 *   projects kept on this device (`deviceTemplateStore`), not the templates
 *   API, which a guest cannot reach;
 * - a guest's rendered MP4 stays here (no upload);
 * - the review queue item is a post on this device (services/local-posts.ts)
 *   with a title, description and hashtags (lib/bulk-generate/local-post-copy.ts).
 *
 * The render itself was always in the browser.
 */

import type { MergeTemplateStore } from "@/lib/bulk-generate/run-merge";
import type { FootageGap } from "@/lib/clip/timing";
import {
	type LocalPostCopy,
	postCopyFromIdea,
	postCopyFromTexts,
	textsInEdit,
} from "@/lib/bulk-generate/local-post-copy";

/** Templates on this device, for runMergeGenerate. Instances are written in the background (not reopened on the next visit). */
export const deviceTemplateStore: MergeTemplateStore = {
	async readEdit(templateId) {
		const { readLocalTemplate } = await import("./local-projects");
		const row = await readLocalTemplate(templateId);
		return (row?.edit as never) ?? null;
	},
	async createInstance({ name, edit }) {
		const { newLocalTemplateId, writeLocalTemplate } = await import("./local-projects");
		const id = newLocalTemplateId();
		await writeLocalTemplate({ id, name, edit: edit as Record<string, unknown>, background: true });
		return id;
	},
};

/**
 * An output's instance is only needed while it renders: the post keeps the
 * video, and the group keeps the master. Removing it keeps the guest's
 * template list to what they made.
 */
export async function dropRenderedInstance(templateId: string): Promise<void> {
	try {
		const { deleteLocalTemplate } = await import("./local-projects");
		await deleteLocalTemplate(templateId);
	} catch {
		/* left behind: harmless */
	}
}

/**
 * The words for a post: from the Generate Ideas Now idea this group was made
 * from, else from what the rendered template shows.
 */
export async function copyForRenderedOutput(opts: {
	pipelineId: string;
	groupId?: string;
	templateId: string;
	label: string;
	values: Record<string, string>;
}): Promise<LocalPostCopy> {
	if (opts.groupId) {
		try {
			const { loadLocalDocIdeas } = await import("./local-doc-ideas");
			const idea = loadLocalDocIdeas(opts.pipelineId).find((i) => i.templateGroupId === opts.groupId);
			if (idea) return postCopyFromIdea(idea);
		} catch {
			/* fall through to the template's own text */
		}
	}
	const { isClaudeArtifact } = await import("@/lib/llm/backends/claude-plan-backend");
	const artifact = isClaudeArtifact();
	// The Claude artifact's clip videos (an idea_ group per moment): the moment's own title and words.
	if (artifact && opts.groupId?.startsWith("idea_")) {
		try {
			const { readLocalPipeline } = await import("./local-pipelines");
			const row = await readLocalPipeline(opts.pipelineId);
			const groups = (row?.generation_settings as { bulkGenerate?: { groups?: Array<Record<string, unknown>> } } | undefined)?.bulkGenerate?.groups ?? [];
			const group = groups.find((g) => g.id === opts.groupId) as
				| { mergeData?: { rows?: Array<{ clipIdeas?: { CLIP_SRC?: { title?: string; text?: string } } }> } }
				| undefined;
			const idea = group?.mergeData?.rows?.[0]?.clipIdeas?.CLIP_SRC;
			if (idea?.title || idea?.text) {
				const title = (idea.title ?? "").replace(/…$/, "").trim();
				return postCopyFromTexts(title || opts.label, [title, idea.text ?? ""].filter(Boolean));
			}
		} catch {
			/* fall through to the template's own text */
		}
	}
	let texts: string[] = [];
	try {
		const { readLocalTemplate } = await import("./local-projects");
		const row = await readLocalTemplate(opts.templateId);
		texts = textsInEdit(row?.edit, opts.values);
	} catch {
		/* no edit: the label is the title */
	}
	if (texts.length === 0) texts = Object.values(opts.values);
	// A footage or picture address (blob:, https:, data:) is not copy for a post.
	if (artifact) texts = texts.filter((t) => !/^(blob:|data:|https?:\/\/|local:)/i.test(t.trim()));
	return postCopyFromTexts(opts.label.replace(/\s+·\s+\d+:\d+$/, ""), texts);
}

/** Save a rendered video as a post on this device; returns its id. */
export async function saveRenderedPost(opts: {
	pipelineId: string;
	groupId?: string;
	masterTemplateId?: string;
	instanceTemplateId: string;
	ratioId?: string;
	label: string;
	values: Record<string, string>;
	video?: Blob;
	videoUrl?: string;
	durationSec?: number;
	width?: number;
	height?: number;
	footageGaps?: FootageGap[];
}): Promise<string> {
	const copy = await copyForRenderedOutput({
		pipelineId: opts.pipelineId,
		groupId: opts.groupId,
		templateId: opts.instanceTemplateId,
		label: opts.label,
		values: opts.values,
	});
	const { addLocalPost } = await import("./local-posts");
	const post = await addLocalPost({
		...copy,
		pipelineId: opts.pipelineId,
		...(opts.groupId ? { groupId: opts.groupId } : {}),
		...(opts.masterTemplateId ? { templateId: opts.masterTemplateId } : {}),
		...(opts.ratioId ? { ratioId: opts.ratioId } : {}),
		...(opts.video ? { video: opts.video } : {}),
		...(opts.videoUrl ? { videoUrl: opts.videoUrl } : {}),
		...(opts.durationSec != null ? { durationSec: opts.durationSec } : {}),
		...(opts.width ? { width: opts.width } : {}),
		...(opts.height ? { height: opts.height } : {}),
		...(opts.footageGaps?.length ? { footageGaps: opts.footageGaps } : {}),
	});
	return post.id;
}
