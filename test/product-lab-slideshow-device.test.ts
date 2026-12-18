import assert from "node:assert/strict";
import type { ProductLabPlan } from "../lib/product-lab";
import { SLIDESHOW_MAX_SECTIONS, slideshowSlides, slideshowTemplate } from "../lib/product-lab/slideshow-deck";
import {
	buildSlideshowOnDevice,
	type SlideshowDeviceDeps,
} from "../packages/actioneditor-editor/editor/product-lab/build-slideshow-on-device";

const plan = {
	name: "Creator Toolkit",
	promise: "Publish every week without burning out",
	outline: Array.from({ length: 9 }, (_, i) => ({
		title: `Step ${i + 1}`,
		body: "First point. Second point. Third point. Fourth point.",
	})),
} as unknown as ProductLabPlan;
const item = { title: "Walkthrough video", brief: "A short tour of the toolkit" };

type Row = { id: string; name: string; generation_settings: Record<string, unknown> };

/** Stand-in device storage: templates and pipelines kept in memory. */
function device(pipelines: Row[] = []) {
	const templates: { id: string; name: string; edit: Record<string, unknown>; background: boolean }[] = [];
	let n = 0;
	const deps: SlideshowDeviceDeps = {
		newTemplateId: () => `local-tpl-${++n}`,
		writeTemplate: async (t) => {
			templates.push(t);
		},
		readPipeline: async (id) => pipelines.find((p) => p.id === id) ?? null,
		createPipeline: async (name) => {
			const row = { id: `lpipe_${pipelines.length + 1}`, name, generation_settings: {} };
			pipelines.push(row);
			return row;
		},
		patchPipeline: async (id, patch) => {
			const row = pipelines.find((p) => p.id === id);
			if (row) row.generation_settings = { ...row.generation_settings, ...patch.generationSettings };
		},
	};
	return { deps, templates, pipelines };
}

async function main() {
	// The deck: a title slide, one slide per section up to the cap, and a closing slide.
	const slides = slideshowSlides(item, plan);
	assert.equal(slides.length, SLIDESHOW_MAX_SECTIONS + 2);
	assert.ok(JSON.stringify(slides[0]).includes("Walkthrough video"));
	// No plan yet: still a deck somebody can edit.
	assert.ok(slideshowSlides(item, null).length >= 2);

	const built = slideshowTemplate(item, plan, "16:9");
	assert.equal(built.slideCount, slides.length);
	assert.ok(built.durationSec > 0);
	const output = (built.edit as { output?: { size?: { width: number; height: number } } }).output;
	assert.deepEqual(output?.size, { width: 1920, height: 1080 });
	const tall = slideshowTemplate(item, plan, "9:16");
	const tallSize = (tall.edit as { output?: { size?: { width: number; height: number } } }).output?.size;
	assert.ok(tallSize && tallSize.height > tallSize.width);

	// No linked pipeline: a new one on the device, one 16:9 template, one selected group.
	const a = device();
	const first = await buildSlideshowOnDevice(item, plan, {}, a.deps);
	assert.equal(a.pipelines.length, 1);
	assert.equal(first.pipelineId, a.pipelines[0].id);
	assert.equal(first.pipelineName, "Walkthrough video");
	assert.equal(a.templates.length, 1);
	assert.equal(a.templates[0].background, true);
	assert.equal(first.templateId, a.templates[0].id);
	const bulk = a.pipelines[0].generation_settings.bulkGenerate as {
		groups: { id: string; name: string; templatesByRatio: Record<string, string> }[];
		selectedGroupId?: string;
	};
	assert.equal(bulk.groups.length, 1);
	assert.deepEqual(bulk.groups[0].templatesByRatio, { "16:9": first.templateId });
	assert.equal(bulk.selectedGroupId, first.groupId);

	// Building again into that pipeline adds a second group with another name; the first stays.
	const second = await buildSlideshowOnDevice(item, plan, { pipelineId: first.pipelineId }, a.deps);
	assert.equal(second.pipelineId, first.pipelineId);
	assert.equal(a.pipelines.length, 1);
	const after = a.pipelines[0].generation_settings.bulkGenerate as typeof bulk;
	assert.equal(after.groups.length, 2);
	assert.notEqual(after.groups[0].name, after.groups[1].name);
	assert.equal(after.groups[0].id, first.groupId);
	assert.equal(after.selectedGroupId, second.groupId);

	// A pipeline on the server is not written from here: the slideshow gets its own on the device.
	const b = device();
	const other = await buildSlideshowOnDevice(item, plan, { pipelineId: "0b0e6a0e-0000-4000-8000-000000000001" }, b.deps);
	assert.equal(b.pipelines.length, 1);
	assert.equal(other.pipelineId, b.pipelines[0].id);

	console.log("product-lab-slideshow-device: ok");
}

main().catch((e) => {
	console.error(e);
	process.exit(1);
});
