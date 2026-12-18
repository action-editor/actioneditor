/**
 * Ask in-Chrome Qwen 3.5 9B for the next round of a social clip:
 * title, description, hashtags, and exact on-screen text swaps.
 */

import { completeQwen9Chat } from "@/lib/fleet/qwen9-chat-run";
import {
	type AssembledClip,
	assembleClipPieces,
	clipMontagePrompt,
	parseClipMontage,
	parseRevisionDraft,
	type RevisionDraft,
	type SocialPiece,
} from "@/lib/social/board";

export async function reviseClipWithQwen(opts: {
	userId: string;
	title: string;
	description: string;
	hashtags: string[];
	comments: string[];
	onScreenText: string[];
}): Promise<RevisionDraft> {
	const comments = opts.comments.map((line) => line.trim()).filter(Boolean);
	if (comments.length === 0) {
		throw new Error("Add a comment on this clip before incorporating changes");
	}
	const out = await completeQwen9Chat({
		userId: opts.userId,
		messages: [
			{
				role: "system",
				content:
					'You revise one social clip from reviewer comments. Reply with JSON only, no markdown. Shape: {"title":"","description":"","hashtags":[""],"replacements":[{"find":"exact on-screen words","replace":"new words"}],"note":"what changed"}. replacements may be empty. find must be copied from the on-screen text list, not paraphrased.',
			},
			{
				role: "user",
				content: [
					`Title: ${opts.title}`,
					`Description: ${opts.description}`,
					`Hashtags: ${opts.hashtags.join(" ")}`,
					opts.onScreenText.length
						? `On-screen text:\n${opts.onScreenText.join("\n")}`
						: "On-screen text: none listed",
					`Comments:\n${comments.join("\n")}`,
				].join("\n\n"),
			},
		],
	});
	const draft = parseRevisionDraft(out.text);
	if (!draft) throw new Error("Qwen 9B did not return a revision");
	return draft;
}

/** Group same-video excerpts into posts, some of them several parts long. */
export async function assembleSocialClipPieces(opts: {
	userId: string;
	pieces: SocialPiece[];
}): Promise<AssembledClip[]> {
	const out = await completeQwen9Chat({
		userId: opts.userId,
		messages: [
			{
				role: "system",
				content:
					"You assemble social posts from excerpts of one video. Reply with JSON only.",
			},
			{ role: "user", content: clipMontagePrompt(opts.pieces) },
		],
	});
	const montages = parseClipMontage(out.text, opts.pieces.length);
	if (!montages) throw new Error("Qwen 9B did not return clip groups");
	return assembleClipPieces(opts.pieces, montages);
}
