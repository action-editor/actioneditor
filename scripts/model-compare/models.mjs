/**
 * The models `scripts/model-compare` can load, all as Q4_K_M GGUF through
 * wllama (llama.cpp), the engine a visitor's tab uses. `inUse` marks the ones
 * the app offers today: the others are measured against them.
 *
 * To try another model, add a row, or pass a GGUF link to the server
 * (`--url https://…/model.gguf`).
 */

/**
 * @typedef {object} CompareModel
 * @property {string} id
 * @property {string} label
 * @property {string} maker
 * @property {string} parameterCount
 * @property {number} sizeGb
 * @property {string} ggufUrl
 * @property {boolean} [inUse]
 */

const hf = (repo, file) => `https://huggingface.co/${repo}/resolve/main/${file}`;

/** Every model gets the same window, the one the app gives Qwen 3.5 4B. */
export const CONTEXT_TOKENS = 8192;

/** @type {CompareModel[]} */
export const MODELS = [
	{
		id: "minicpm5-2b",
		label: "MiniCPM5 2B",
		maker: "OpenBMB, China",
		parameterCount: "2B",
		sizeGb: 1.56,
		ggufUrl: hf("openbmb/MiniCPM5-2B-GGUF", "MiniCPM5-2B-Q4_K_M.gguf"),
	},
	{
		id: "granite-4.2-3b",
		label: "Granite 4.2 3B",
		maker: "IBM, USA",
		parameterCount: "3B",
		sizeGb: 2.24,
		ggufUrl: hf("ibm-granite/granite-4.2-3b-GGUF", "granite-4.2-3b-Q4_K_M.gguf"),
	},
	{
		id: "qwen3.5-4b",
		label: "Qwen 3.5 4B",
		maker: "Alibaba, China",
		parameterCount: "4B",
		sizeGb: 2.74,
		ggufUrl: hf("unsloth/Qwen3.5-4B-GGUF", "Qwen3.5-4B-Q4_K_M.gguf"),
		inUse: true,
	},
	{
		id: "gemma-4-e4b",
		label: "Gemma 4 E4B",
		maker: "Google, USA",
		parameterCount: "4B",
		sizeGb: 4.98,
		ggufUrl: hf("unsloth/gemma-4-E4B-it-GGUF", "gemma-4-E4B-it-Q4_K_M.gguf"),
		inUse: true,
	},
	{
		id: "granite-4.2-8b",
		label: "Granite 4.2 8B",
		maker: "IBM, USA",
		parameterCount: "8B",
		sizeGb: 5.35,
		ggufUrl: hf("ibm-granite/granite-4.2-8b-GGUF", "granite-4.2-8b-Q4_K_M.gguf"),
	},
	{
		id: "qwen3.5-9b-gguf",
		label: "Qwen 3.5 9B",
		maker: "Alibaba, China",
		parameterCount: "9B",
		sizeGb: 5.68,
		ggufUrl: hf("unsloth/Qwen3.5-9B-GGUF", "Qwen3.5-9B-Q4_K_M.gguf"),
		inUse: true,
	},
];
