/**
 * Builds a kuromoji tokenizer from its IPADIC files without kuromoji's own
 * loaders (Node `fs` or XHR + zlibjs): the caller supplies the bytes, so the
 * same code runs in a module worker (fetch + DecompressionStream) and in Node.
 * The file list and typed-array views follow kuromoji's DictionaryLoader.
 */
import DynamicDictionaries from "kuromoji/src/dict/DynamicDictionaries.js";
import Tokenizer from "kuromoji/src/Tokenizer.js";
import type { KuromojiTokenizer } from "./ja";

export const KUROMOJI_FILES = [
	"base.dat.gz",
	"check.dat.gz",
	"tid.dat.gz",
	"tid_pos.dat.gz",
	"tid_map.dat.gz",
	"cc.dat.gz",
	"unk.dat.gz",
	"unk_pos.dat.gz",
	"unk_map.dat.gz",
	"unk_char.dat.gz",
	"unk_compat.dat.gz",
	"unk_invoke.dat.gz",
] as const;

/** @param read returns the decompressed bytes of one dictionary file. */
export async function buildKuromojiTokenizer(read: (file: string) => Promise<ArrayBuffer>): Promise<KuromojiTokenizer> {
	const b = await Promise.all(KUROMOJI_FILES.map((f) => read(f)));
	const dic = new DynamicDictionaries();
	dic.loadTrie(new Int32Array(b[0]), new Int32Array(b[1]));
	dic.loadTokenInfoDictionaries(new Uint8Array(b[2]), new Uint8Array(b[3]), new Uint8Array(b[4]));
	dic.loadConnectionCosts(new Int16Array(b[5]));
	dic.loadUnknownDictionaries(
		new Uint8Array(b[6]),
		new Uint8Array(b[7]),
		new Uint8Array(b[8]),
		new Uint8Array(b[9]),
		new Uint32Array(b[10]),
		new Uint8Array(b[11]),
	);
	return new Tokenizer(dic);
}
