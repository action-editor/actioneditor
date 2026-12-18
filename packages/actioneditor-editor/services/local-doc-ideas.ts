/**
 * Generate Ideas Now on this computer: read the selected documents from this
 * browser and have the loaded in-browser model write one video idea per
 * section (lib/pipeline/agent/local-doc-ideas.ts). Used by a guest and by a
 * pipeline saved on this device, which have no server to plan from.
 */

import {
	type DocIdeaSettings,
	type DocIdeasResult,
	generateDocIdeas,
	type LocalDocIdea,
	type LocalDocInput,
} from "@/lib/pipeline/agent/local-doc-ideas";
import { uniqueGroupName } from "@/lib/bulk-generate/assign-saved-template";
import { newTemplateGroupId, pipelineRatioIds } from "@/lib/bulk-generate/template-groups";
import { type BulkGenerateConfig, normalizeBulkGenerate, type TemplateGroup } from "@/lib/bulk-generate/types";
import { completeWithSlot } from "@/lib/llm/complete-slot";
import { DEFAULT_IDEA_RATIOS, ideaTemplate } from "@/lib/pipeline/agent/local-idea-template";
import { BrowserLLMEngine } from "@/lib/llm/engine";

export interface LocalDocFileRef {
	fileId: string;
	provider?: string;
	name?: string;
	url?: string;
	contentType?: string;
}

const MAX_DOC_CHARS = 60_000;

function isPdf(name: string, type?: string): boolean {
	return type === "application/pdf" || /\.pdf$/i.test(name);
}

async function blobText(blob: Blob, name: string, contentType?: string): Promise<string> {
	if (isPdf(name, contentType || blob.type)) {
		const { extractPdfText } = await import("@/lib/video-template/pdf-rag");
		return extractPdfText(blob, MAX_DOC_CHARS);
	}
	// Spreadsheets, Word and PowerPoint: blob.text() would hand the model zip bytes.
	const { officeKindOf } = await import("@/lib/doc-parse/kinds");
	const kind = officeKindOf(name, contentType || blob.type);
	if (kind) {
		const { officeFileToText } = await import("@/lib/doc-parse/to-text");
		return (await officeFileToText(await blob.arrayBuffer(), kind)).slice(0, MAX_DOC_CHARS);
	}
	return (await blob.text()).slice(0, MAX_DOC_CHARS);
}

/** The text of one selected document, or "" when this browser cannot read it. */
export async function readDocumentText(ref: LocalDocFileRef): Promise<string> {
	const name = ref.name || ref.fileId;
	try {
		const { fetchSourceFileBlob } = await import("./source-file-blob");
		const blob = await fetchSourceFileBlob(ref);
		return blob ? await blobText(blob, name, ref.contentType) : "";
	} catch (err) {
		console.warn(`[local-doc-ideas] could not read ${name}:`, err);
	}
	return "";
}

/* ── Kept in this browser, per pipeline ── */

const IDEAS_PREFIX = "ec:local-doc-ideas:";
const USED_PREFIX = "ec:local-doc-ideas-used:";

function readJson<T>(key: string, fallback: T): T {
	try {
		const raw = localStorage.getItem(key);
		const parsed = raw ? (JSON.parse(raw) as unknown) : null;
		return (Array.isArray(parsed) ? parsed : fallback) as T;
	} catch {
		return fallback;
	}
}

function writeJson(key: string, value: unknown[]): void {
	try {
		if (value.length === 0) localStorage.removeItem(key);
		else localStorage.setItem(key, JSON.stringify(value));
	} catch {
		/* storage full or blocked: the ideas still show until the page closes */
	}
}

/** Ideas from the runs on this pipeline, kept in this browser. */
export function loadLocalDocIdeas(pipelineId: string): LocalDocIdea[] {
	return readJson<LocalDocIdea[]>(IDEAS_PREFIX + pipelineId, []);
}

export function saveLocalDocIdeas(pipelineId: string, ideas: LocalDocIdea[]): void {
	writeJson(IDEAS_PREFIX + pipelineId, ideas);
}

/** Sections that already have an idea; the next run skips them. */
export function loadUsedSections(pipelineId: string): string[] {
	return readJson<string[]>(USED_PREFIX + pipelineId, []);
}

/** Forget the ideas and which sections were used, so the next run starts over. */
export function clearLocalDocIdeas(pipelineId: string): void {
	writeJson(IDEAS_PREFIX + pipelineId, []);
	writeJson(USED_PREFIX + pipelineId, []);
}

/**
 * Read the documents and ask the loaded model, one section at a time. New
 * ideas go first in the kept list. Throws when the model is not loaded or no
 * document has readable text; the caller says so.
 */
export async function runLocalDocIdeas(opts: {
	pipelineId: string;
	docs: LocalDocFileRef[];
	settings: Omit<DocIdeaSettings, "contextTokens" | "usedSectionIds">;
	onProgress?: (message: string) => void;
}): Promise<DocIdeasResult & { all: LocalDocIdea[] }> {
	const engine = BrowserLLMEngine.getInstance();
	// The account's own key writes the ideas when it is chosen for writing; otherwise the loaded model.
	const { acquireOwnKeyLlm } = await import("@/lib/browser-ai/llm-session");
	// With no model loaded, the key chosen for clipping stands in: these ideas have
	// always run on the model the clip ideas panel loaded.
	// A person pressed the button for these, so a locked key on this device may ask for its password.
	const keyLease =
		(await acquireOwnKeyLlm("contentWriting", undefined, { ask: true })) ??
		(engine.status !== "ready" ? await acquireOwnKeyLlm("clipping", undefined, { ask: true }) : null);
	try {
		return await runLocalDocIdeasWith(opts, engine, keyLease);
	} finally {
		keyLease?.release();
	}
}

async function runLocalDocIdeasWith(
	opts: Parameters<typeof runLocalDocIdeas>[0],
	engine: BrowserLLMEngine,
	keyLease: { contextSize: number; complete: BrowserLLMEngine["complete"] } | null,
): Promise<DocIdeasResult & { all: LocalDocIdea[] }> {
	if (!keyLease && engine.status !== "ready") throw new Error("Load the AI model above first.");
	const inputs: LocalDocInput[] = [];
	for (const ref of opts.docs) {
		const name = ref.name || ref.fileId;
		opts.onProgress?.(`Reading ${name}…`);
		const text = await readDocumentText(ref);
		if (text.trim()) inputs.push({ name, text });
	}
	if (inputs.length === 0) {
		throw new Error("None of the selected documents has text this browser can read.");
	}
	const used = loadUsedSections(opts.pipelineId);
	const result = await generateDocIdeas({
		docs: inputs,
		settings: { ...opts.settings, contextTokens: keyLease?.contextSize ?? engine.contextSize, usedSectionIds: used },
		complete: (prompt, o) =>
			completeWithSlot((text, options) => (keyLease ?? engine).complete(text, options), prompt, o),
		onProgress: (done, total, title) => {
			if (title) opts.onProgress?.(`Writing idea ${done + 1} of ${total}: ${title}…`);
		},
	});
	if (result.rejected.length) console.info("[local-doc-ideas] answers turned down:", result.rejected);
	const all = [...result.ideas, ...loadLocalDocIdeas(opts.pipelineId)];
	saveLocalDocIdeas(opts.pipelineId, all);
	writeJson(USED_PREFIX + opts.pipelineId, [...used, ...result.usedSectionIds]);
	return { ...result, all };
}

/**
 * Make videos: each idea becomes a slideshow template per size, saved on this
 * device, and a template group under Templates holding them, as the server's
 * Generate Ideas Now does for an account. Generate All Selected Templates then
 * renders them here. Returns the next config and the ideas marked with their
 * group; the caller saves both.
 */
export async function ideasToTemplateGroups(opts: {
	pipelineId: string;
	ideas: LocalDocIdea[];
	config: BulkGenerateConfig;
	onProgress?: (message: string) => void;
}): Promise<{ config: BulkGenerateConfig; groups: TemplateGroup[]; ideas: LocalDocIdea[]; ratios: string[] }> {
	const { newLocalTemplateId, writeLocalTemplate } = await import("./local-projects");
	let config = normalizeBulkGenerate(opts.config);
	const existing = pipelineRatioIds(config);
	const ratios = existing.length > 0 ? existing : [...DEFAULT_IDEA_RATIOS];
	const groups: TemplateGroup[] = [];
	const marked = opts.ideas.map((idea) => ({ ...idea }));
	const todo = marked.filter((idea) => !idea.templateGroupId);
	for (let i = 0; i < todo.length; i++) {
		const idea = todo[i];
		opts.onProgress?.(`Building template ${i + 1} of ${todo.length}: ${idea.title}…`);
		const templatesByRatio: Record<string, string> = {};
		for (const ratio of ratios) {
			const built = ideaTemplate(idea, ratio);
			const id = newLocalTemplateId();
			await writeLocalTemplate({ id, name: built.name, edit: built.edit, background: true });
			templatesByRatio[ratio] = id;
		}
		const group: TemplateGroup = {
			id: newTemplateGroupId(),
			name: uniqueGroupName(config, idea.title.slice(0, 80) || "Idea"),
			templatesByRatio,
		};
		groups.push(group);
		config = { ...config, groups: [...(config.groups ?? []), group] };
		idea.templateGroupId = group.id;
	}
	if (groups.length > 0) config = { ...config, selectedGroupId: groups[0].id };
	saveLocalDocIdeas(opts.pipelineId, marked);
	return { config, groups, ideas: marked, ratios };
}
