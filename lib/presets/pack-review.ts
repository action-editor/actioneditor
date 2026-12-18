/**
 * What Settings → Preset packs shows about a pack: the review before one is
 * installed, and each row of the installed list. Pure (no DOM, no storage), so
 * test/preset-packs-screen.test.ts covers it without a browser; the screen is
 * packages/actioneditor-editor/editor/settings/PresetPacksPanel.tsx.
 *
 * Part of the preset-packs seam: the header of
 * packages/actioneditor-core/src/presets/preset-registry.ts. A new pack family
 * is added to REVIEW_FAMILY_ORDER below (this file does not compile until it
 * is) and gets its name in `editorSettings.presetPacks.families` in every
 * language.
 */

import {
	isPluginPresetPack,
	parsePresetPack,
	PRESET_PACK_MAX_BYTES,
	type PresetPack,
	type PresetPackFamily,
	presetPackOwner,
} from "./pack";

/** The families in the order the screen lists them: what changes a picture first, then sound, motion and export. */
const REVIEW_FAMILY_ORDER = [
	"filterLooks",
	"particlePresets",
	"pipPresets",
	"svgAnimations",
	"luts",
	"stickers",
	"sounds",
	"motionPresets",
	"exportPresets",
] as const satisfies readonly PresetPackFamily[];

// Every family of a pack is in the list above.
type Missing = Exclude<PresetPackFamily, (typeof REVIEW_FAMILY_ORDER)[number]>;
const _everyFamilyListed: Missing extends never ? true : never = true;
void _everyFamilyListed;

export const PRESET_PACK_REVIEW_FAMILIES: readonly PresetPackFamily[] = REVIEW_FAMILY_ORDER;

/** How many names of a family the review shows before "and N more". */
export const PRESET_PACK_REVIEW_SAMPLE = 3;

export interface PresetPackFamilySummary {
	family: PresetPackFamily;
	count: number;
	/** Every preset's name, in the pack's order. */
	names: string[];
	/** The first few of `names`. */
	sample: string[];
	/** How many names `sample` leaves out. */
	more: number;
}

export interface PresetPackSummary {
	id: string;
	name: string;
	version: string;
	author: string;
	description: string;
	/** The part of the id before the dot; every preset id starts with it. */
	owner: string;
	/** Added by a plugin, not by a person: no Remove here, the plugin is switched off instead. */
	fromPlugin: boolean;
	/** Presets in all families together. */
	total: number;
	/** The families that have at least one preset, in the screen's order. */
	families: PresetPackFamilySummary[];
}

/** What the screen says about a pack. `sample` is how many names each family shows at first. */
export function summarizePresetPack(pack: PresetPack, sample = PRESET_PACK_REVIEW_SAMPLE): PresetPackSummary {
	const families: PresetPackFamilySummary[] = [];
	for (const family of PRESET_PACK_REVIEW_FAMILIES) {
		const names = pack[family].map((preset) => preset.name);
		if (names.length === 0) continue;
		families.push({ family, count: names.length, names, sample: names.slice(0, sample), more: Math.max(0, names.length - sample) });
	}
	return {
		id: pack.id,
		name: pack.name,
		version: pack.version,
		author: pack.author,
		description: pack.description ?? "",
		owner: presetPackOwner(pack.id),
		fromPlugin: isPluginPresetPack(pack.id),
		total: families.reduce((sum, f) => sum + f.count, 0),
		families,
	};
}

export interface PresetPackReplacement {
	/** The installed pack's version. */
	from: string;
	/** The file's version. */
	to: string;
	/** The installed pack's name, which the file may have changed. */
	name: string;
}

/** The installed pack this one would take the place of (same id), or null. */
export function findReplacedPresetPack(pack: Pick<PresetPack, "id" | "version">, installed: readonly PresetPack[]): PresetPackReplacement | null {
	const old = installed.find((p) => p.id === pack.id);
	return old ? { from: old.version, to: pack.version, name: old.name } : null;
}

/** Whether a file of this many bytes is over what a pack may be. Asked before the file is read. */
export function presetPackFileTooLarge(bytes: number): boolean {
	return bytes > PRESET_PACK_MAX_BYTES;
}

/** The size cap in whole megabytes, for the sentence that states it. */
export const PRESET_PACK_MAX_MEGABYTES = PRESET_PACK_MAX_BYTES / (1024 * 1024);

export type PresetPackFileReview =
	| { ok: true; pack: PresetPack; summary: PresetPackSummary; replaces: PresetPackReplacement | null }
	/**
	 * `too-large`: over the size cap. `plugin-owner`: its id uses the owner kept
	 * for plugins. `invalid`: the parser refused it, and `error` is the parser's
	 * own sentence.
	 */
	| { ok: false; reason: "too-large" | "plugin-owner" }
	| { ok: false; reason: "invalid"; error: string };

/**
 * Check a pack file's text for the review. Nothing is installed. `installed`
 * is `listInstalledPresetPacks()`.
 */
export function reviewPresetPackFile(text: string, installed: readonly PresetPack[]): PresetPackFileReview {
	// Length is a lower bound on bytes; the parser counts the bytes itself.
	if (presetPackFileTooLarge(text.length)) return { ok: false, reason: "too-large" };
	const parsed = parsePresetPack(text);
	if (!parsed.ok) return { ok: false, reason: "invalid", error: parsed.error };
	if (isPluginPresetPack(parsed.pack.id)) return { ok: false, reason: "plugin-owner" };
	return { ok: true, pack: parsed.pack, summary: summarizePresetPack(parsed.pack), replaces: findReplacedPresetPack(parsed.pack, installed) };
}
