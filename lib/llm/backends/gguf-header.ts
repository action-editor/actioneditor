/**
 * The front of a GGUF file: what kind of model it is, its name, its size and
 * how much it can read. All of it sits in the first part of the file, so a
 * model can be looked at before its gigabytes are downloaded
 * (lib/browser-ai/own-model-check.ts).
 *
 * The format (llama.cpp's gguf.md): "GGUF", a version, how many tensors and how
 * many keys, then each key with a typed value, then the list of tensors. The
 * word list of the tokenizer is a value too and takes megabytes, so what is
 * wanted here is read from however much of the front there is, and `complete`
 * says whether that was all of it.
 *
 * Pure.
 */

export interface GgufHeader {
	version: number;
	/** Numbers, yes/no and texts by key. Lists (the tokenizer's words) are passed over. */
	values: ReadonlyMap<string, string | number | boolean>;
	/** Every key was read. False when the bytes ended first. */
	complete: boolean;
	/** The model's weights, counted from the tensor list; null when the bytes ended before it did. */
	parameters: number | null;
}

/** Raised inside the reader when the bytes run out: what was read so far stands. */
class OutOfBytes extends Error {}

const TEXT = 8;
const LIST = 9;
/** Bytes of each fixed-size value type, by the format's type number. */
const FIXED_SIZE: Readonly<Record<number, number>> = { 0: 1, 1: 1, 2: 2, 3: 2, 4: 4, 5: 4, 6: 4, 7: 1, 10: 8, 11: 8, 12: 8 };

const decoder = new TextDecoder();

class Reader {
	private at = 0;
	private readonly view: DataView;
	constructor(private readonly bytes: Uint8Array) {
		this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}
	private take(size: number): number {
		// A length no file could hold is a broken file, not a short read; both end here.
		if (!Number.isFinite(size) || size < 0 || this.at + size > this.bytes.byteLength) throw new OutOfBytes();
		const from = this.at;
		this.at += size;
		return from;
	}
	u32(): number {
		return this.view.getUint32(this.take(4), true);
	}
	/** Counts and lengths are 64-bit in the file; none of a real one is past 2^53. */
	u64(): number {
		return Number(this.view.getBigUint64(this.take(8), true));
	}
	text(): string {
		const size = this.u64();
		const from = this.take(size);
		return decoder.decode(this.bytes.subarray(from, from + size));
	}
	/** A value, or null for a list, which is passed over. */
	value(type: number): string | number | boolean | null {
		if (type === TEXT) return this.text();
		if (type === LIST) {
			const of = this.u32();
			const count = this.u64();
			const size = FIXED_SIZE[of];
			// A word list has hundreds of thousands of texts: step over them, unread.
			if (size) this.take(size * count);
			else if (of === TEXT) for (let i = 0; i < count; i++) this.take(this.u64());
			else for (let i = 0; i < count; i++) this.value(of);
			return null;
		}
		const size = FIXED_SIZE[type];
		// A type this reader does not know has no known length: nothing after it can be read.
		if (!size) throw new OutOfBytes();
		const from = this.take(size);
		switch (type) {
			case 0:
				return this.view.getUint8(from);
			case 1:
				return this.view.getInt8(from);
			case 2:
				return this.view.getUint16(from, true);
			case 3:
				return this.view.getInt16(from, true);
			case 4:
				return this.view.getUint32(from, true);
			case 5:
				return this.view.getInt32(from, true);
			case 6:
				return this.view.getFloat32(from, true);
			case 7:
				return this.view.getUint8(from) !== 0;
			case 10:
				return Number(this.view.getBigUint64(from, true));
			case 11:
				return Number(this.view.getBigInt64(from, true));
			default:
				return this.view.getFloat64(from, true);
		}
	}
}

/** Whether these are the first bytes of a GGUF file. */
export function isGguf(bytes: Uint8Array): boolean {
	return bytes.length >= 4 && bytes[0] === 0x47 && bytes[1] === 0x47 && bytes[2] === 0x55 && bytes[3] === 0x46;
}

/** Read the front of a GGUF file from its first bytes; null when they are not one the engine can load. */
export function readGgufHeader(bytes: Uint8Array): GgufHeader | null {
	if (!isGguf(bytes)) return null;
	const reader = new Reader(bytes);
	const values = new Map<string, string | number | boolean>();
	let version = 0;
	let complete = false;
	let parameters: number | null = null;
	try {
		reader.u32();
		version = reader.u32();
		// 1 has other lengths and llama.cpp dropped it; a big-endian file reads as a huge number.
		if (version < 2 || version > 0xffff) return null;
		const tensors = reader.u64();
		const keys = reader.u64();
		for (let i = 0; i < keys; i++) {
			const key = reader.text();
			const value = reader.value(reader.u32());
			if (value !== null) values.set(key, value);
		}
		complete = true;
		let total = 0;
		for (let i = 0; i < tensors; i++) {
			reader.text();
			const dimensions = reader.u32();
			let size = 1;
			for (let d = 0; d < dimensions; d++) size *= reader.u64();
			reader.u32();
			reader.u64();
			total += size;
		}
		parameters = total > 0 ? total : null;
	} catch (err) {
		if (!(err instanceof OutOfBytes)) throw err;
	}
	return { version, values, complete, parameters };
}

// ── What the values mean ─────────────────────────────────────────────────────

/** `general.file_type`, in the names people know the files by. */
const FILE_TYPES: Readonly<Record<number, string>> = {
	0: "F32", 1: "F16", 2: "Q4_0", 3: "Q4_1", 7: "Q8_0", 8: "Q5_0", 9: "Q5_1", 10: "Q2_K", 11: "Q3_K_S", 12: "Q3_K_M",
	13: "Q3_K_L", 14: "Q4_K_S", 15: "Q4_K_M", 16: "Q5_K_S", 17: "Q5_K_M", 18: "Q6_K", 19: "IQ2_XXS", 20: "IQ2_XS",
	21: "Q2_K_S", 22: "IQ3_XS", 23: "IQ3_XXS", 24: "IQ1_S", 25: "IQ4_NL", 26: "IQ3_S", 27: "IQ3_M", 28: "IQ2_S",
	29: "IQ2_M", 30: "IQ4_XS", 31: "IQ1_M", 32: "BF16", 36: "TQ1_0", 37: "TQ2_0",
};

const QUANT_IN_NAME = /(?:^|[-_.])((?:UD-)?(?:I?Q\d_(?:K(?:_(?:XXS|XS|XL|S|M|L))?|XXS|XS|S|M|NL|0|1)|TQ\d_0|BF16|FP?16|FP?32))(?=[-_.]|$)/i;

/** How a file's numbers are packed, from its name: "Qwen3-4B-Q4_K_M.gguf" → "Q4_K_M". */
export function quantFromName(fileName: string): string | null {
	const base = fileName.replace(/\.gguf$/i, "").replace(/-\d{5}-of-\d{5}$/, "");
	return QUANT_IN_NAME.exec(base)?.[1].toUpperCase().replace(/^FP/, "F") ?? null;
}

const textOf = (header: GgufHeader, key: string): string | null => {
	const value = header.values.get(key);
	return typeof value === "string" && value.trim() ? value.trim() : null;
};
const numberOf = (header: GgufHeader, key: string): number | null => {
	const value = header.values.get(key);
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
};

export interface GgufFacts {
	/** llama.cpp's name for the kind of model: "llama", "qwen3". */
	family: string | null;
	/** "model", or what the file is instead: "adapter", "mmproj", "vocab". */
	type: string | null;
	name: string | null;
	contextMax: number | null;
	/** In billions, counted or as the file writes it ("7B"). */
	billions: number | null;
	quant: string | null;
	license: string | null;
	/** Whether the file carries the wording its chats are written in; null when that part was not read. */
	chat: boolean | null;
}

/** "7B" → 7, "270M" → 0.27, "8x7B" → 56. */
export function billionsOf(label: string | null): number | null {
	const m = /^\s*(?:(\d+)\s*x\s*)?(\d+(?:\.\d+)?)\s*([BM])\b/i.exec(label ?? "");
	if (!m) return null;
	const n = Number(m[2]) * (m[1] ? Number(m[1]) : 1);
	return m[3].toUpperCase() === "M" ? n / 1000 : n;
}

export function ggufFacts(header: GgufHeader): GgufFacts {
	const family = textOf(header, "general.architecture");
	const fileType = header.values.get("general.file_type");
	return {
		family,
		type: textOf(header, "general.type"),
		name: textOf(header, "general.name"),
		contextMax: family ? numberOf(header, `${family}.context_length`) : null,
		billions: header.parameters ? header.parameters / 1e9 : billionsOf(textOf(header, "general.size_label")),
		quant: typeof fileType === "number" ? (FILE_TYPES[fileType] ?? null) : null,
		license: textOf(header, "general.license"),
		chat: header.values.has("tokenizer.chat_template") ? true : header.complete ? false : null,
	};
}

/**
 * The families the vendored engine (public/wllama, llama.cpp) has code for and
 * that write text. After an upgrade of wllama, add the new ones: a family that
 * is not here is still let through, with a word that it may not load.
 */
const TEXT_FAMILIES = new Set(
	(
		"llama llama4 deci falcon falcon-h1 grok gpt2 gptj gptneox mpt baichuan starcoder refact bloom stablelm qwen qwen2 " +
		"qwen2moe qwen2vl qwen3 qwen3moe qwen3next qwen3vl qwen3vlmoe qwen35 qwen35moe phi2 phi3 phimoe plamo plamo2 plamo3 " +
		"codeshell orion internlm2 minicpm minicpm3 minicpm5 gemma gemma2 gemma3 gemma3n gemma4 starcoder2 mamba mamba2 jamba " +
		"xverse command-r cohere2 dbrx olmo olmo2 olmoe openelm arctic deepseek deepseek2 chatglm glm4 glm4moe glm-dsa bitnet " +
		"jais jais2 nemotron nemotron_h nemotron_h_moe exaone exaone4 exaone-moe rwkv6 rwkv6qwen2 rwkv7 arwkv7 granite " +
		"granitemoe granitehybrid chameleon plm bailingmoe bailingmoe2 dots1 arcee afmoe ernie4_5 ernie4_5-moe hunyuan-moe " +
		"hunyuan-dense hunyuan_vl smollm3 gpt-oss lfm2 lfm2moe dream smallthinker llada llada-moe seed_oss grovemoe apertus " +
		"minimax-m2 cogvlm rnd1 pangu-embedded mistral3 mistral4 mimo2 step35 maincoder kimi-linear"
	).split(" "),
);

/** Families that turn text into numbers for searching, or make sound: they never write an answer. */
const OTHER_FAMILIES = new Set(
	"bert modern-bert nomic-bert nomic-bert-moe neo-bert jina-bert-v2 jina-bert-v3 eurobert gemma-embedding t5encoder wavtokenizer-dec".split(" "),
);

export function textFamilies(): readonly string[] {
	return [...TEXT_FAMILIES];
}

/**
 * What a file is to this app: a model that writes ("text"), one of a family
 * the engine has no code for as far as we know ("unknown"), a model for
 * searching or sound ("other"), or only a part of one ("part": the picture
 * half, an adapter, a word list).
 */
export function ggufKind(facts: Pick<GgufFacts, "family" | "type">): "text" | "unknown" | "other" | "part" {
	const type = facts.type?.toLowerCase() ?? "model";
	if (type !== "model" || facts.family === "clip") return "part";
	if (!facts.family) return "unknown";
	if (OTHER_FAMILIES.has(facts.family)) return "other";
	return TEXT_FAMILIES.has(facts.family) ? "text" : "unknown";
}
