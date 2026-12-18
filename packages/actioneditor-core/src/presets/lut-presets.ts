/**
 * Named LUTs a preset pack carries as text. The Inspector's LUT picker lists
 * them next to "load a file"; choosing one parses it and copies the table into
 * the clip's colour grade exactly as a loaded file would, so the project does
 * not need the pack afterwards.
 */

import { parse3dlLut, parseCubeLut } from "../video/lut-parser";
import { createPresetRegistry } from "./preset-registry";

export interface LutPreset {
	id: string;
	name: string;
	format: "cube" | "3dl";
	/** The file's text, as it would be read from disk. */
	text: string;
}

/** Largest LUT text a registry entry may hold (UTF-16 code units, ~bytes for these ASCII files). */
export const LUT_PRESET_MAX_CHARS = 256 * 1024;

/** The parsed table, in the shape the colour grade stores. Throws on a bad file. */
export function parseLutPreset(preset: Pick<LutPreset, "format" | "text">): { data: Uint8Array; size: number } {
	return preset.format === "3dl" ? parse3dlLut(preset.text) : parseCubeLut(preset.text);
}

export const lutPresetRegistry = createPresetRegistry<LutPreset>({
	family: "LUT",
	builtins: [],
	validate(preset) {
		if (preset.format !== "cube" && preset.format !== "3dl") return "its format must be cube or 3dl.";
		if (typeof preset.text !== "string" || preset.text.length > LUT_PRESET_MAX_CHARS) return "its text is missing or too large.";
		try {
			parseLutPreset(preset);
			return null;
		} catch (error) {
			return error instanceof Error ? error.message : "it could not be parsed.";
		}
	},
});
