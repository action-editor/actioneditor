/**
 * What the viewer sees, for the social copy writer. The transcript says what
 * was said; this says what was on screen inside the clip's spans: burned-in
 * text (OCR), and the people, logos, and products the vision index tagged.
 * Pure formatting here; the loaders live beside their callers (browser tools
 * in the tab, Supabase on the worker).
 */

export interface VisualTextLine {
	text: string;
	t0: number;
}

export interface VisualEntity {
	kind: string;
	label: string;
	tSec?: number;
}

export interface SourceSpan {
	provider: string;
	providerFileId: string;
	fromSec: number;
	toSec: number;
}

export const VISUAL_BLOCK_LIMIT = 1200;

function clean(text: string): string {
	return text.replace(/\s+/g, " ").trim();
}

/** Spans from a review item's `source_spans`, or none. */
export function sourceSpansOf(value: unknown): SourceSpan[] {
	if (!Array.isArray(value)) return [];
	return value
		.filter(
			(s): s is SourceSpan =>
				Boolean(s) &&
				typeof (s as SourceSpan).provider === "string" &&
				typeof (s as SourceSpan).providerFileId === "string" &&
				typeof (s as SourceSpan).fromSec === "number" &&
				typeof (s as SourceSpan).toSec === "number",
		)
		.slice(0, 6);
}

/**
 * One block for the prompt: distinct on-screen lines first (longest first, so
 * titles beat timestamps), then tagged people / logos / products. Empty string
 * when nothing was seen.
 */
export function visualBlockFromEvidence(lines: VisualTextLine[], entities: VisualEntity[]): string {
	const seenText = new Set<string>();
	const texts: string[] = [];
	for (const line of [...lines].sort((a, b) => b.text.length - a.text.length)) {
		const text = clean(line.text);
		if (text.length < 2 || /^\d{1,2}:\d{2}$/.test(text)) continue;
		const key = text.toLowerCase();
		if (seenText.has(key)) continue;
		seenText.add(key);
		texts.push(text);
		if (texts.length >= 12) break;
	}
	const byKind = new Map<string, Set<string>>();
	for (const entity of entities) {
		const label = clean(entity.label);
		if (!label) continue;
		const kind = entity.kind === "person" ? "People" : entity.kind === "logo" ? "Logos" : entity.kind === "product" ? "Products" : "Also seen";
		const set = byKind.get(kind) ?? new Set<string>();
		if (set.size < 6) set.add(label);
		byKind.set(kind, set);
	}
	const parts: string[] = [];
	if (texts.length) parts.push(`Text on screen: ${texts.map((t) => `"${t}"`).join(", ")}`);
	for (const kind of ["People", "Logos", "Products", "Also seen"]) {
		const set = byKind.get(kind);
		if (set?.size) parts.push(`${kind}: ${[...set].join(", ")}`);
	}
	const block = parts.join("\n");
	return block.length > VISUAL_BLOCK_LIMIT ? `${block.slice(0, VISUAL_BLOCK_LIMIT - 1)}…` : block;
}

type Invoke = (tool: string, args: Record<string, unknown>) => Promise<unknown>;

/**
 * Load the block through the server tools (from the tab or anywhere that can
 * call them). Each failure counts as "nothing seen" for that span.
 */
export async function loadVisualBlock(spans: SourceSpan[], invoke: Invoke): Promise<string> {
	if (!spans.length) return "";
	const lines: VisualTextLine[] = [];
	const entities: VisualEntity[] = [];
	await Promise.all(
		spans.map(async (span) => {
			const ref = { provider: span.provider, fileId: span.providerFileId, fromSec: span.fromSec, toSec: span.toSec };
			const [text, tags] = await Promise.all([
				invoke("source_list_text", ref).catch(() => null),
				invoke("source_list_entities", ref).catch(() => null),
			]);
			const found = (text as { lines?: unknown } | null)?.lines;
			if (Array.isArray(found)) {
				for (const row of found as Array<{ text?: unknown; t0?: unknown }>) {
					if (typeof row?.text === "string") lines.push({ text: row.text, t0: typeof row.t0 === "number" ? row.t0 : span.fromSec });
				}
			}
			const tagged = (tags as { tags?: unknown; entities?: unknown } | null)?.tags ?? (tags as { entities?: unknown } | null)?.entities;
			if (Array.isArray(tagged)) {
				for (const row of tagged as Array<{ kind?: unknown; label?: unknown; tSec?: unknown }>) {
					if (typeof row?.label === "string") entities.push({ kind: String(row.kind ?? ""), label: row.label, tSec: typeof row.tSec === "number" ? row.tSec : undefined });
				}
			}
		}),
	);
	return visualBlockFromEvidence(lines, entities);
}
