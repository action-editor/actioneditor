// kuromoji ships no types. Only the two internals the dictionary loader uses.
declare module "kuromoji/src/dict/DynamicDictionaries.js" {
	export default class DynamicDictionaries {
		loadTrie(base: Int32Array, check: Int32Array): this;
		loadTokenInfoDictionaries(tokenInfo: Uint8Array, pos: Uint8Array, targetMap: Uint8Array): this;
		loadConnectionCosts(cc: Int16Array): this;
		loadUnknownDictionaries(
			unk: Uint8Array,
			unkPos: Uint8Array,
			unkMap: Uint8Array,
			catMap: Uint8Array,
			compatCatMap: Uint32Array,
			invokeDef: Uint8Array,
		): this;
	}
}
declare module "kuromoji/src/Tokenizer.js" {
	import type DynamicDictionaries from "kuromoji/src/dict/DynamicDictionaries.js";
	export default class Tokenizer {
		constructor(dic: DynamicDictionaries);
		tokenize(text: string): Array<{
			surface_form: string;
			pos: string;
			word_type: string;
			reading?: string;
			pronunciation?: string;
		}>;
	}
}
declare module "@met4citizen/headtts/modules/language-en-us.mjs" {
	export class Language {
		dictionary: Record<string, unknown> | null;
		addToDictionary(line: string): void;
		generate(text: string): { phonemes: string[] };
	}
}
