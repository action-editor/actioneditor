/**
 * Saving from a hidden realm or an agent keeps a merge field a merge field.
 *
 * That load rebuilt its text clips without `mergeKey` or `timing`, and the save reads
 * both off the live clip, so an edited realm's save turned {{ NAME }} and {{ TITLE }}
 * into literal text and removed their merge entries, even for a clip nobody edited,
 * and a `fill` title became a fixed one. Reproduced live on a Lower Third clone.
 */

import assert from "node:assert/strict";
import { reconstructTemplateGraphics } from "../lib/editor/reconstruct-template-graphics";
import { openReelToShotstack, shotstackToOpenReel } from "../lib/template/converter";
import { textClipSidebandRecord } from "../lib/editor/sideband/text-clip";

const log = console.log;
console.log = () => {}; // The converter logs every clip.

const textClip = (text: string, extra: Record<string, unknown> = {}) => ({
	start: 0,
	length: 5,
	position: "center",
	asset: { type: "text", text, font: { family: "Inter", size: 48, color: "#ffffff" } },
	...extra,
});

const authored = {
	output: { fps: 30, format: "mp4", size: { width: 1080, height: 1080 } },
	merge: [
		{ find: "NAME", replace: "Jane Doe" },
		{ find: "TITLE", replace: "CEO, Company Inc." },
	],
	timeline: {
		background: "#000000",
		tracks: [
			{ clips: [textClip("{{ NAME }}")] },
			{ clips: [textClip("{{ TITLE }}", { alias: "title" })] },
			{ clips: [textClip("Plain copy")] },
		],
	},
};

/** The path from load to save in saveProjectAsTemplate, with the engine's clips. */
async function agentSave(edit: unknown, change?: (clips: any[]) => void): Promise<any> {
	const project: any = shotstackToOpenReel(edit as never, { projectName: "t", projectId: "t" } as never);
	await reconstructTemplateGraphics(project);
	change?.(project.textClips);
	const data = project._shotstack.textClipData;
	for (const clip of project.textClips) {
		data[clip.id] = textClipSidebandRecord(clip, data[clip.id], project.settings);
	}
	return openReelToShotstack(project);
}

const texts = (edit: any) =>
	edit.timeline.tracks.flatMap((t: any) => t.clips.map((c: any) => c.asset.text));
const value = (edit: any, key: string) =>
	(edit.merge ?? []).filter((m: any) => m.find === key).map((m: any) => m.replace);

async function main() {
	// No edit: the tokens and their defaults stay, over repeated saves.
	let edit = await agentSave(authored);
	edit = await agentSave(edit);
	assert.deepEqual(texts(edit), ["{{ NAME }}", "{{ TITLE }}", "Plain copy"]);
	assert.deepEqual(value(edit, "NAME"), ["Jane Doe"]);
	assert.deepEqual(value(edit, "TITLE"), ["CEO, Company Inc."]);

	// One clip edited: its new copy is the default, and the other clip is untouched.
	edit = await agentSave(authored, (clips) => {
		clips.find((c) => c.mergeKey === "NAME").text = "VERIFYCTRL";
	});
	assert.deepEqual(texts(edit), ["{{ NAME }}", "{{ TITLE }}", "Plain copy"]);
	assert.deepEqual(value(edit, "NAME"), ["VERIFYCTRL"]);
	assert.deepEqual(value(edit, "TITLE"), ["CEO, Company Inc."]);

	// A length policy survives the same way.
	const timed = structuredClone(authored) as any;
	const seeded: any = await agentSave(timed, (clips) => {
		clips[0].timing = { length: "fill", anchor: "start" };
	});
	const project: any = shotstackToOpenReel(seeded, { projectName: "t", projectId: "t" } as never);
	await reconstructTemplateGraphics(project);
	assert.deepEqual(project.textClips[0].timing, { length: "fill", anchor: "start" });

	log("merge-token-agent-save: ok");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
