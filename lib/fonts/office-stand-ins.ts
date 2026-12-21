/**
 * Office fonts that cannot be shipped, and the free family that stands in
 * (P3). Lowercased keys; a family not listed is used as named (most decks'
 * other fonts are Google families, loaded on demand).
 *
 * Its own file so the font loader (lib/fonts/web-fonts.ts) and the Claude
 * artifact's build (scripts/artifact/build.mjs, step 5b, which reads this
 * file's text) know these families without loading the PowerPoint reader:
 * the artifact carries each one, since it cannot reach Google Fonts.
 */
export const FONT_STAND_INS: ReadonlyMap<string, string> = new Map([
	["calibri", "Carlito"],
	["calibri light", "Carlito"],
	["cambria", "Caladea"],
	["aptos", "Inter"],
	["aptos display", "Inter"],
	["aptos narrow", "Inter"],
	["segoe ui", "Open Sans"],
	["segoe ui light", "Open Sans"],
	["segoe ui semibold", "Open Sans"],
	["century gothic", "Didact Gothic"],
	["gill sans mt", "Lato"],
	["gill sans", "Lato"],
	["franklin gothic book", "Libre Franklin"],
	["franklin gothic medium", "Libre Franklin"],
	["franklin gothic demi", "Libre Franklin"],
	["garamond", "EB Garamond"],
	["book antiqua", "EB Garamond"],
	["palatino linotype", "EB Garamond"],
	["trebuchet ms", "Fira Sans"],
	["tahoma", "Open Sans"],
	["consolas", "Inconsolata"],
	["courier new", "Courier Prime"],
	["arial narrow", "Archivo Narrow"],
	["arial black", "Archivo Black"],
	["impact", "Anton"],
	["comic sans ms", "Comic Neue"],
	["candara", "Lato"],
	["corbel", "Lato"],
	["constantia", "Lora"],
	["rockwell", "Roboto Slab"],
	["baskerville", "Libre Baskerville"],
	["avenir", "Nunito Sans"],
	["avenir next", "Nunito Sans"],
	["futura", "Jost"],
	["helvetica neue", "Inter"],
	["segoe print", "Patrick Hand"],
]);
