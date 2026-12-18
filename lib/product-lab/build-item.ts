import { type ItemDocumentBundle, saveItemDocument } from "./item-document-store";
import { applyPipelinePlan } from "@/lib/pipeline/agent/apply-plan";
import { enqueueGenerateRun } from "@/lib/pipeline/agent/enqueue-generate-run";
import { generateSlotsForReadyGroups } from "@/lib/pipeline/agent/ready-to-generate";
import { EMPTY_PIPELINE_AGENT } from "@/lib/pipeline/agent/types";
import type { PipelinePlan, TeachingForm } from "@/lib/pipeline/agent/types";
import { startGenerateStill } from "@/lib/image/generate-panel";
import { getServiceSupabase } from "@/lib/supabase/service";
import type { ProductLabPlan, ProductLabStackItem } from "./types";
import { ownerGenerateRateAllow } from "./auth";
import { materializeServerDocument } from "./server-doc";
import { seedPipelineTemplates } from "./seed-templates";

const VIDEO_KINDS = new Set(["slideshow", "talking_avatar", "t2v", "i2v"]);
const DOC_KINDS = new Set(["pdf", "worksheet"]);

export type BuildResult = {
	item: ProductLabStackItem;
	needsClient?: "document";
	error?: string;
};

function teachingFormFor(item: ProductLabStackItem, presenterId?: string): TeachingForm {
	if (item.kind === "talking_avatar" && presenterId) return "talking_avatar";
	return "slideshow";
}

function sourceFromPlan(plan: ProductLabPlan | null, item: ProductLabStackItem): string {
	const outline = plan?.outline?.map((s) => `${s.title}\n${s.body}`).join("\n\n") ?? "";
	return [item.brief, outline].filter(Boolean).join("\n\n").slice(0, 8000);
}

export async function countGeneratingVideo(
	offerId: string,
	exceptItemId?: string,
): Promise<number> {
	const supabase = getServiceSupabase();
	const { data } = await supabase
		.from("product_lab_stack_items")
		.select("id, kind, status")
		.eq("offer_id", offerId)
		.eq("status", "generating");
	return (data ?? []).filter(
		(r) => VIDEO_KINDS.has(String(r.kind)) && r.id !== exceptItemId,
	).length;
}

async function stillUrlForI2v(
	item: ProductLabStackItem,
	ownerId: string,
	projectId?: string,
): Promise<{ url?: string; jobId?: string; error?: string }> {
	const existing =
		item.libraryFileUrl ||
		(item.libraryFileId && /^https?:\/\//i.test(item.libraryFileId) ? item.libraryFileId : null);
	if (existing) return { url: existing };
	const supabase = getServiceSupabase();
	const prompt = item.prompts?.[0] || item.brief || item.title;
	try {
		const result = await startGenerateStill({
			supabase,
			userId: ownerId,
			prompt,
			count: 1,
			projectId,
		});
		if (result.status === "running") return { jobId: result.jobId };
		if (result.url) return { url: result.url };
		return { error: "I2V still did not return a URL." };
	} catch (e) {
		return { error: e instanceof Error ? e.message : "I2V still failed" };
	}
}

export async function buildStackItem(opts: {
	offerId: string;
	ownerId: string;
	actorId: string;
	item: ProductLabStackItem;
	plan: ProductLabPlan | null;
	/** The offer's whole stack: a calendar's day list names its files. */
	items?: ProductLabStackItem[];
	presenterId?: string;
	projectId?: string;
	preferServerDocs?: boolean;
}): Promise<BuildResult> {
	if (!ownerGenerateRateAllow(opts.ownerId)) {
		return { item: opts.item, error: "Too many generate requests for this offer owner." };
	}

	const item: ProductLabStackItem = {
		...opts.item,
		status: "generating",
		lastBuiltBy: opts.actorId,
	};

	if (item.kind === "file") {
		return { item: { ...opts.item, status: "ready" } };
	}

	if (DOC_KINDS.has(item.kind)) {
		if (opts.preferServerDocs) {
			try {
				const made = await materializeServerDocument({
					ownerId: opts.ownerId,
					offerId: opts.offerId,
					item,
					plan: opts.plan,
					items: opts.items,
					projectId: opts.projectId,
				});
				// The document itself is kept too, so the panel opens this one in the editor. A database
				// without the table yet (an install before its update) still gets the file.
				let documentId = item.documentId;
				try {
					await saveItemDocument(getServiceSupabase(), {
						offerId: opts.offerId,
						itemId: item.id,
						bundle: { record: made.record as unknown as ItemDocumentBundle["record"] },
						userId: opts.actorId,
					});
					documentId = made.record.id;
				} catch (e) {
					console.warn("[product-lab] item document not kept", e);
				}
				return {
					item: {
						...item,
						status: "ready",
						documentId,
						libraryFileId: made.url,
						libraryFileUrl: made.url,
					},
				};
			} catch (e) {
				return {
					item: { ...item, status: "failed" },
					error: e instanceof Error ? e.message : "Document export failed",
				};
			}
		}
		return { item, needsClient: "document" };
	}

	if (item.kind === "images") {
		const supabase = getServiceSupabase();
		const prompt = item.prompts?.[0] || item.brief || item.title;
		try {
			const result = await startGenerateStill({
				supabase,
				userId: opts.ownerId,
				prompt,
				count: 1,
				projectId: opts.projectId,
			});
			item.jobId = result.status === "running" ? result.jobId : undefined;
			if (result.status === "done" && result.url) {
				item.libraryFileId = result.url;
				item.libraryFileUrl = result.url;
				item.status = "ready";
			}
			return { item };
		} catch (e) {
			return {
				item: { ...item, status: "failed" },
				error: e instanceof Error ? e.message : "Image generate failed",
			};
		}
	}

	if (VIDEO_KINDS.has(item.kind)) {
		if ((await countGeneratingVideo(opts.offerId, item.id)) > 0) {
			return {
				item: opts.item,
				error: "Another video on this offer is already generating.",
			};
		}

		let i2vStill: string | undefined;
		if (item.kind === "i2v") {
			const still = await stillUrlForI2v(item, opts.ownerId, opts.projectId);
			if (still.jobId && !still.url) {
				return { item: { ...item, jobId: still.jobId, status: "generating" } };
			}
			if (still.error || !still.url) {
				return {
					item: { ...item, status: "failed" },
					error: still.error ?? "I2V needs a still first.",
				};
			}
			i2vStill = still.url;
			item.libraryFileUrl = still.url;
			item.libraryFileId = still.url;
		}

		const form = teachingFormFor(item, opts.presenterId);
		const source = sourceFromPlan(opts.plan, item);
		const mode = item.kind === "i2v" ? "i2v" : "t2v";
		const jobs: PipelinePlan["jobs"] =
			item.kind === "i2v"
				? [{ kind: "i2v", imageUrl: i2vStill, prompt: item.prompts?.[0] || item.brief }, { kind: "generate_run" }]
				: item.kind === "t2v"
					? [{ kind: "t2v", prompt: item.prompts?.[0] || item.brief }, { kind: "generate_run" }]
					: [{ kind: "generate_run" }];
		const pipelinePlan: PipelinePlan = {
			groups: [{ name: item.title.slice(0, 80) || "Module", role: "module", cloneFromSelected: false }],
			rows: [
				{
					groupName: item.title.slice(0, 80) || "Module",
					teachingForm: form,
					sourceText: source,
					imageUrls: i2vStill ? [i2vStill] : undefined,
					values: {
						MODULE_TITLE: item.title,
						HEADLINE: item.title,
						SOURCE: source,
						AI_VOICEOVER: item.brief.slice(0, 600),
						AI_PROMPT: item.prompts?.[0] || item.brief,
						AI_MODE: mode,
						...(i2vStill ? { START_FRAME: i2vStill } : {}),
					},
				},
			],
			jobs,
		};
		const supabase = getServiceSupabase();
		const bulkGenerate = await seedPipelineTemplates(
			supabase,
			opts.ownerId,
			applyPipelinePlan(null, pipelinePlan, { perModuleGroups: true }),
		);
		const settings = {
			agent: {
				...EMPTY_PIPELINE_AGENT,
				enabled: false,
				posting: { ...EMPTY_PIPELINE_AGENT.posting, enabled: false },
				narrateSlides: item.kind === "slideshow",
			},
			bulkGenerate,
		};
		const { data, error } = await supabase
			.from("pipeline_configs")
			.insert(
				{
					user_id: opts.ownerId,
					name: item.title.slice(0, 80) || "Product Lab video",
					generation_settings: settings,
					sort_order: 0,
				},
			)
			.select("id")
			.single();
		if (error || !data) {
			return {
				item: { ...item, status: "failed" },
				error: error?.message ?? "Failed to create pipeline",
			};
		}
		item.pipelineId = data.id as string;
		const groupIds = (bulkGenerate.groups ?? []).map((g) => g.id).filter(Boolean);
		const slots = generateSlotsForReadyGroups(bulkGenerate, groupIds);
		if (slots.length) {
			const jobId = await enqueueGenerateRun({
				supabase,
				userId: opts.ownerId,
				pipelineId: data.id as string,
				slots,
				narrateSlides: item.kind === "slideshow",
			});
			if (jobId) item.jobId = jobId;
		}
		return { item };
	}

	return { item: { ...opts.item, status: "failed" }, error: "Unsupported asset kind" };
}
