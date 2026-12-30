"use client";

import { upsertGroup } from "@/lib/bulk-generate/template-groups";
import {
	normalizeBulkGenerate,
	type BulkGenerateConfig,
	type TemplateGroup,
} from "@/lib/bulk-generate/types";
import { buildImageTemplateEdit, mergeRowValues } from "@/lib/image/to-template/build-edit";
import { buildImageTemplateGroup } from "@/lib/image/to-template/group";
import { canvasForRatio, reduceRatioInput } from "@/lib/image/to-template/ratios";
import { resolveLook, type BrandGuideChoice } from "@/lib/image/to-template/brand";
import type { ImageTemplateClass, ImageTemplatePlan } from "@/lib/image/to-template/types";
import { frameExtendPlan } from "@/lib/image/compose";
import { sizeKeyFromPixels } from "@/lib/bulk-generate/row-templates";
import { uniqueGroupName } from "@/lib/bulk-generate/assign-saved-template";
import { notifyAssignSavedTemplate } from "./assign-saved-template-pipeline";
import { requestOpenMergeFields } from "./open-merge-fields";
import { adoptPolledJobId } from "@/lib/job/poll";

export type VisionRead = {
	ocrText: string;
	askAnswer: string;
};

export type RatioBuild = {
	ratioId: string;
	templateId: string;
};

type JobSnap = {
	done?: boolean;
	failed?: boolean;
	error?: string;
	result?: unknown;
	status?: string;
	jobId?: string;
};

export async function invokeTool(
	tool: string,
	args: Record<string, unknown>,
	onProgress?: (message: string) => void,
): Promise<unknown> {
	const started = await fetch("/api/mcp/invoke", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ tool, args }),
	});
	const startedBody = (await started.json()) as {
		result?: JobSnap;
		error?: string;
	};
	if (!started.ok) {
		throw new Error(startedBody.error || `${tool} failed (${started.status})`);
	}
	const queued = startedBody.result ?? {};
	if (queued.status !== "running" || !queued.jobId) return queued.result ?? queued;
	const deadline = Date.now() + 12 * 60_000;
	let pollId = queued.jobId;
	for (;;) {
		if (Date.now() > deadline) throw new Error(`${tool} timed out`);
		await new Promise((resolve) => setTimeout(resolve, 2500));
		const poll = await fetch(`/api/mcp/jobs/${encodeURIComponent(pollId)}`, {
			credentials: "include",
		});
		if (!poll.ok) continue;
		const snap = (await poll.json()) as JobSnap & { message?: string };
		// The server may follow a retry and name the job it is reporting.
		pollId = adoptPolledJobId(pollId, snap);
		if (snap.message) onProgress?.(snap.message);
		if (snap.failed) throw new Error(snap.error || `${tool} failed`);
		if (snap.done) return snap.result;
	}
}

function textFromVision(result: unknown): string {
	const row = result && typeof result === "object" ? (result as Record<string, unknown>) : {};
	const structured = row.structured as Record<string, unknown> | undefined;
	const text =
		(typeof structured?.text === "string" && structured.text) ||
		(typeof structured?.answer === "string" && structured.answer) ||
		(typeof row.text === "string" && row.text) ||
		"";
	return text;
}

function urlFromResult(result: unknown): string | null {
	if (!result || typeof result !== "object") return null;
	const row = result as Record<string, unknown>;
	if (typeof row.url === "string" && /^https?:\/\//i.test(row.url)) return row.url;
	if (Array.isArray(row.kept)) {
		const first = row.kept.find(
			(item) =>
				item &&
				typeof item === "object" &&
				typeof (item as { url?: unknown }).url === "string",
		) as { url?: string } | undefined;
		if (first?.url && /^https?:\/\//i.test(first.url)) return first.url;
	}
	const nested = row.result;
	if (nested && nested !== result) return urlFromResult(nested);
	return null;
}

export async function readImageForTemplate(
	imageUrl: string,
	onProgress?: (message: string) => void,
): Promise<VisionRead> {
	onProgress?.("Reading words");
	const ocr = textFromVision(
		await invokeTool(
			"media_understand",
			{ mode: "ocr", images: [imageUrl] },
			onProgress,
		),
	);
	onProgress?.("Looking at the layout");
	const ask = textFromVision(
		await invokeTool(
			"media_understand",
			{
				mode: "ask",
				images: [imageUrl],
				question:
					"Is this a photograph, a designed text graphic, or a photograph with designed headline text? Reply with field color and accent color as hex when you can see them, and whether a person or product is separate from the background.",
			},
			onProgress,
		),
	);
	return { ocrText: ocr, askAnswer: ask };
}

export async function classifyImageTemplate(opts: {
	ocrText: string;
	askAnswer: string;
}): Promise<ImageTemplatePlan> {
	const res = await fetch(
		"/api/editor/image-to-template",
		{
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				ocrText: opts.ocrText,
				askAnswer: opts.askAnswer,
			}),
		},
	);
	const body = (await res.json()) as { plan?: ImageTemplatePlan; error?: string };
	if (!res.ok || !body.plan) {
		throw new Error(body.error || `Could not classify the image (${res.status})`);
	}
	return body.plan;
}

async function composeStill(
	prompt: string,
	imageUrl: string,
	width: number,
	height: number,
	onProgress?: (message: string) => void,
	removeBackground = false,
): Promise<string> {
	const result = await invokeTool(
		"editor_compose_image",
		{
			prompt,
			images: [imageUrl],
			keepScene: true,
			width,
			height,
			...(removeBackground ? { removeBackground: true } : {}),
		},
		onProgress,
	);
	const url = urlFromResult(result);
	if (!url) throw new Error("Image edit did not return a picture");
	return url;
}

function needsReframe(
	sourceWidth: number,
	sourceHeight: number,
	ratioId: string,
): boolean {
	if (sizeKeyFromPixels(sourceWidth, sourceHeight) === ratioId) return false;
	const target = canvasForRatio(ratioId);
	return frameExtendPlan(sourceWidth, sourceHeight, target.width, target.height) !== "same";
}

export async function createTemplate(opts: {
	name: string;
	edit: Record<string, unknown>;
	pipelineId: string;
}): Promise<string> {
	const res = await fetch(
		"/api/editor/shotstack-templates",
		{
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: opts.name,
				edit: opts.edit,
				default_env: "v1",
				pipelineId: opts.pipelineId,
				kind: "master",
			}),
		},
	);
	const body = (await res.json()) as { id?: string; error?: string };
	if (!res.ok || !body.id) {
		throw new Error(body.error || `Could not save the template (${res.status})`);
	}
	return body.id;
}

export async function buildImageTemplates(opts: {
	pipelineId: string;
	imageUrl: string;
	imageName: string;
	sourceWidth: number;
	sourceHeight: number;
	plan: ImageTemplatePlan;
	ratios: string[];
	guide: BrandGuideChoice | null;
	groupId?: string | null;
	alreadyBuilt?: RatioBuild[];
	onProgress?: (message: string) => void;
}): Promise<{
	group: TemplateGroup;
	built: RatioBuild[];
	failed: Array<{ ratioId: string; message: string }>;
}> {
	const look = resolveLook(opts.plan, opts.guide);
	const imageClass: ImageTemplateClass = opts.plan.class;
	const built = [...(opts.alreadyBuilt ?? [])];
	const failed: Array<{ ratioId: string; message: string }> = [];
	const done = new Set(built.map((row) => row.ratioId));

	let plate = opts.imageUrl;
	let portrait = "";
	if (imageClass === "mixed") {
		opts.onProgress?.("Removing the words from the picture");
		try {
			plate = await composeStill(
				"Remove every overlaid headline, caption, price, and button. Keep the photograph and the people. Do not add new words.",
				opts.imageUrl,
				Math.max(256, opts.sourceWidth),
				Math.max(256, opts.sourceHeight),
				opts.onProgress,
			);
		} catch (err) {
			throw new Error(err instanceof Error ? err.message : "Could not remove the words");
		}
		if (opts.plan.pictures.some((picture) => picture.role === "person")) {
			opts.onProgress?.("Cutting out the person");
			try {
				portrait = await composeStill(
					"Keep the person. Remove the background.",
					opts.imageUrl,
					Math.max(256, opts.sourceWidth),
					Math.max(256, opts.sourceHeight),
					opts.onProgress,
					true,
				);
			} catch {
				portrait = "";
			}
		}
	}

	const baseName = opts.imageName.replace(/\.[a-z0-9]+$/i, "") || "From image";
	for (const ratioId of opts.ratios) {
		if (done.has(ratioId)) continue;
		opts.onProgress?.(`Building ${ratioId}`);
		try {
			const images: Record<string, string> = {};
			if (imageClass === "photo") {
				let url = opts.imageUrl;
				if (
					needsReframe(opts.sourceWidth, opts.sourceHeight, ratioId) &&
					opts.sourceWidth > 0 &&
					opts.sourceHeight > 0
				) {
					const target = canvasForRatio(ratioId);
					const color = opts.guide?.field
						? ` The new background is colored ${opts.guide.field}.`
						: "";
					url = await composeStill(
						`Keep the people and objects exactly as they are. Extend or rebuild only the background so the photo fills this frame.${color}`,
						opts.imageUrl,
						target.width,
						target.height,
						opts.onProgress,
					);
				}
				images.PHOTO = url;
			}
			if (imageClass === "mixed") {
				let bg = plate;
				if (needsReframe(opts.sourceWidth, opts.sourceHeight, ratioId)) {
					const target = canvasForRatio(ratioId);
					bg = await composeStill(
						"Keep the people and objects exactly as they are. Extend or rebuild only the background so the photo fills this frame.",
						plate,
						target.width,
						target.height,
						opts.onProgress,
					);
				}
				images.BG = bg;
				if (portrait) images.PORTRAIT = portrait;
			}
			const edit = buildImageTemplateEdit({
				plan: opts.plan,
				look,
				ratioId,
				images,
			});
			const templateId = await createTemplate({
				pipelineId: opts.pipelineId,
				name: `${baseName} — ${ratioId}`,
				edit,
			});
			built.push({ ratioId, templateId });
		} catch (err) {
			failed.push({
				ratioId,
				message: err instanceof Error ? err.message : "Could not build this size",
			});
		}
	}

	if (built.length === 0) {
		throw new Error(failed[0]?.message || "No size could be built");
	}

	const templatesByRatio: Record<string, string> = {};
	for (const row of built) templatesByRatio[row.ratioId] = row.templateId;
	const sample = buildImageTemplateEdit({
		plan: opts.plan,
		look,
		ratioId: built[0].ratioId,
		images:
			imageClass === "photo"
				? { PHOTO: opts.imageUrl }
				: imageClass === "mixed"
					? { BG: plate, ...(portrait ? { PORTRAIT: portrait } : {}) }
					: {},
	});
	const group = buildImageTemplateGroup({
		id: opts.groupId ?? undefined,
		name: baseName,
		templatesByRatio,
		values: mergeRowValues(sample),
	});
	return { group, built, failed };
}

export async function saveImageTemplateGroup(opts: {
	pipelineId: string;
	group: TemplateGroup;
}): Promise<TemplateGroup> {
	const res = await fetch("/api/pipeline-configs", { credentials: "include" });
	if (!res.ok) throw new Error("Could not read the pipeline");
	const data = (await res.json()) as {
		configs?: Array<{
			id: string;
			generation_settings?: { bulkGenerate?: BulkGenerateConfig };
		}>;
	};
	const cfg = (data.configs ?? []).find((row) => row.id === opts.pipelineId);
	if (!cfg) throw new Error("Pipeline not found");
	const current = normalizeBulkGenerate(cfg.generation_settings?.bulkGenerate);
	const exists = current.groups?.some((group) => group.id === opts.group.id);
	const named = {
		...opts.group,
		name: exists ? opts.group.name : uniqueGroupName(current, opts.group.name),
	};
	const bulk = upsertGroup(current, named, true);
	const saved = bulk.groups?.find((group) => group.id === named.id) ?? named;
	const patchRes = await fetch("/api/pipeline-configs", {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({
			id: opts.pipelineId,
			generationSettings: { bulkGenerate: bulk },
		}),
	});
	if (!patchRes.ok) throw new Error("Could not save the template group");
	notifyAssignSavedTemplate({
		pipelineId: opts.pipelineId,
		action: "new-group",
		groupId: saved.id,
		group: saved,
		bulk,
	});
	requestOpenMergeFields(saved.id);
	return saved;
}
