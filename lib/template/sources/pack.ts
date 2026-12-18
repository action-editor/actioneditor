/**
 * Installed template packs as a template source (lib/template/packs.ts): the
 * templates of every pack the site's owner approved. An item's id is
 * `<pack id>/<template id>`.
 *
 * Server only when the default loader is used; `createPackSource` with a
 * loader of its own is pure.
 */

import type { TemplatePack, TemplatePackTemplate } from "../packs";
import { pageOf } from "./describe";
import type { TemplateSource, TemplateSourceItem } from "./types";

export type TemplatePackLoader = () => Promise<TemplatePack[]>;

/** How long the offered packs are held before they are read again. */
const HELD_MS = 60_000;
let held: { at: number; packs: Promise<TemplatePack[]> } | null = null;

async function loadOfferedPacks(): Promise<TemplatePack[]> {
	const now = Date.now();
	if (held && now - held.at < HELD_MS) return held.packs;
	const packs = import("./pack-store").then((store) => store.offeredTemplatePacks());
	held = { at: now, packs };
	// A failed read is not held: the next call asks again.
	packs.catch(() => {
		if (held?.packs === packs) held = null;
	});
	return packs;
}

/** After a review changed what is offered. */
export function forgetOfferedTemplatePacks(): void {
	held = null;
}

export function packItemId(packId: string, templateId: string): string {
	return `${packId}/${templateId}`;
}

function itemFrom(pack: TemplatePack, template: TemplatePackTemplate): TemplateSourceItem {
	return {
		id: packItemId(pack.id, template.id),
		name: template.name,
		thumbnailUrl: template.thumbnail,
		ratios: template.ratios,
		outputType: template.outputType,
		variables: template.variables,
		requires: template.requires,
		edit: template.edit,
	};
}

export function createPackSource(loadPacks: TemplatePackLoader = loadOfferedPacks): TemplateSource {
	return {
		id: "pack",
		label: "Template packs",
		async list(input) {
			const items: TemplateSourceItem[] = [];
			for (const pack of await loadPacks()) {
				for (const template of pack.templates) items.push(itemFrom(pack, template));
			}
			return pageOf(items, input);
		},
		async get(itemId) {
			if (typeof itemId !== "string") return null;
			const slash = itemId.indexOf("/");
			if (slash <= 0) return null;
			const packId = itemId.slice(0, slash);
			const templateId = itemId.slice(slash + 1);
			const pack = (await loadPacks()).find((p) => p.id === packId);
			const template = pack?.templates.find((t) => t.id === templateId);
			return pack && template ? itemFrom(pack, template) : null;
		},
	};
}

export const packTemplateSource: TemplateSource = createPackSource();
