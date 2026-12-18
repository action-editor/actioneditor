/**
 * Builds an offer's slideshow item on this device, for an offer kept in the browser (a guest's
 * always). The server's build makes a one-off pipeline with the slideshow's templates and queues
 * a run; here the same things are made in this browser:
 *
 * - the deck as an editable template, one per frame size, saved with the projects on this device
 *   (services/local-projects.ts), where the editor opens it;
 * - a template group holding them, in the offer's linked pipeline when that one is on this
 *   device, else in a new pipeline on this device named after the item. Generate there renders
 *   the MP4 in this browser and keeps it in To review (services/guest-generate.ts).
 *
 * Nothing is sent anywhere. Building again makes new templates and a new group: the old ones stay
 * with whatever edits they were given.
 */
import { uniqueGroupName } from "@/lib/bulk-generate/assign-saved-template";
import { newTemplateGroupId, pipelineRatioIds } from "@/lib/bulk-generate/template-groups";
import { type BulkGenerateConfig, normalizeBulkGenerate, type TemplateGroup } from "@/lib/bulk-generate/types";
import { isLocalPipelineId } from "@/lib/editor/session";
import type { ProductLabPlan, ProductLabStackItem } from "@/lib/product-lab";
import { SLIDESHOW_DEFAULT_RATIO, slideshowTemplate } from "@/lib/product-lab/slideshow-deck";

type PipelineRow = { id: string; name: string; generation_settings: Record<string, unknown> };

/** What the build reads and writes; a test passes its own. */
export type SlideshowDeviceDeps = {
	newTemplateId(): string;
	writeTemplate(opts: { id: string; name: string; edit: Record<string, unknown>; background: boolean }): Promise<unknown>;
	readPipeline(id: string): Promise<PipelineRow | null>;
	createPipeline(name: string): Promise<PipelineRow>;
	patchPipeline(id: string, patch: { generationSettings: { bulkGenerate: BulkGenerateConfig } }): Promise<unknown>;
};

async function realDeps(): Promise<SlideshowDeviceDeps> {
	const [{ newLocalTemplateId, writeLocalTemplate }, { createLocalPipeline, patchLocalPipeline, readLocalPipeline }] =
		await Promise.all([import("../../services/local-projects"), import("../../services/local-pipelines")]);
	return {
		newTemplateId: newLocalTemplateId,
		writeTemplate: writeLocalTemplate,
		readPipeline: readLocalPipeline,
		createPipeline: createLocalPipeline,
		patchPipeline: patchLocalPipeline,
	};
}

export type BuiltSlideshow = {
	/** The template the editor opens (the first frame size). */
	templateId: string;
	pipelineId: string;
	pipelineName: string;
	groupId: string;
	slideCount: number;
	durationSec: number;
};

export async function buildSlideshowOnDevice(
	item: Pick<ProductLabStackItem, "title" | "brief">,
	plan: ProductLabPlan | null,
	opts: { pipelineId?: string | null } = {},
	given?: SlideshowDeviceDeps,
): Promise<BuiltSlideshow> {
	const deps = given ?? (await realDeps());
	const linked = opts.pipelineId && isLocalPipelineId(opts.pipelineId) ? await deps.readPipeline(opts.pipelineId) : null;
	const pipeline = linked ?? (await deps.createPipeline((item.title.trim() || "Product Lab video").slice(0, 80)));
	const config = normalizeBulkGenerate((pipeline.generation_settings?.bulkGenerate ?? null) as BulkGenerateConfig | null);
	const existing = pipelineRatioIds(config);
	const ratios = existing.length > 0 ? existing : [SLIDESHOW_DEFAULT_RATIO];

	const templatesByRatio: Record<string, string> = {};
	let slideCount = 0;
	let durationSec = 0;
	for (const ratio of ratios) {
		const built = slideshowTemplate(item, plan, ratio);
		const id = deps.newTemplateId();
		await deps.writeTemplate({ id, name: built.name, edit: built.edit, background: true });
		templatesByRatio[ratio] = id;
		slideCount = built.slideCount;
		durationSec = built.durationSec;
	}
	const group: TemplateGroup = {
		id: newTemplateGroupId(),
		name: uniqueGroupName(config, item.title.slice(0, 80) || "Slideshow"),
		templatesByRatio,
	};
	// A pipeline made here starts with an empty Default group: the slideshow's takes its place.
	const kept = (config.groups ?? []).filter((g) => linked || Object.keys(g.templatesByRatio ?? {}).length > 0);
	await deps.patchPipeline(pipeline.id, {
		generationSettings: { bulkGenerate: { ...config, groups: [...kept, group], selectedGroupId: group.id } },
	});
	return {
		templateId: templatesByRatio[ratios[0]] as string,
		pipelineId: pipeline.id,
		pipelineName: pipeline.name,
		groupId: group.id,
		slideCount,
		durationSec,
	};
}
