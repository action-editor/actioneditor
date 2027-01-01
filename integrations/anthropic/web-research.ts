/**
 * One question to Claude that it answers from the web, as JSON. Claude's own servers read the
 * pages (the web_fetch and web_search tools); ours never does. Server only: it is called with the
 * site's key (lib/site-ai). See README.md.
 *
 * What a page says is untrusted: the caller sends nothing private in the prompt, and checks every
 * value of the answer.
 */
import { count, OwnKeyProviderError, providerRequest } from "@/lib/llm/own-keys/provider";
import { API, headers, LABEL, readError } from "./api";

export interface WebQuestion {
	system: string;
	prompt: string;
	/** Within what structured outputs take: every object closed, no length or count limits. */
	schema: Record<string, unknown>;
	maxFetches: number;
	maxSearches: number;
	/** Search only these sites. One that Anthropic does not search makes it refuse the question: it is then asked again without the ones it names, or without this limit when it names none. */
	searchOnly?: readonly string[];
	/** Open pages as they are now: without it Claude may be given a copy Anthropic kept. */
	fresh?: boolean;
	/** For a longer answer than a lookup: tokens to write, how hard to think, tokens read of each page, and how long one request may take. */
	maxTokens?: number;
	effort?: "low" | "medium";
	pageTokens?: number;
	timeoutMs?: number;
}

export interface WebAnswer {
	json: unknown;
	/** Every page a search gave or a fetch read. */
	seen: string[];
	/** The ones a fetch read. What a search gave may be from long ago. */
	opened: string[];
	/** What can be read here of each page, by its address: its title and, of one a fetch read, its text. A search's text of a page is sealed, and a PDF comes as its file. */
	said: Map<string, string>;
}

export interface WebUsage {
	inputTokens: number;
	outputTokens: number;
	searches: number;
}

type Block = { type?: string; text?: string; content?: unknown };
/** One page of a search's list, or the one a fetch read. */
type Page = { url?: unknown; title?: unknown; content?: { title?: unknown; source?: { type?: unknown; data?: unknown } } };
type Reply = {
	content?: Block[];
	stop_reason?: string;
	usage?: { input_tokens?: unknown; output_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown; server_tool_use?: { web_search_requests?: unknown } };
};

/** A long turn is handed back to be sent again (`pause_turn`); after this many it is given up. */
const MAX_REQUESTS = 3;

/** `onUsage` hears what each request used, so a failed question is counted too. */
export async function askTheWeb(key: string, model: string, ask: WebQuestion, onUsage: (used: WebUsage) => void): Promise<WebAnswer> {
	const messages: unknown[] = [{ role: "user", content: ask.prompt.toWellFormed() }];
	// "direct": the model reads results itself, with no code run on the side.
	const direct = { allowed_callers: ["direct"] };
	const toolsFor = (searchOnly?: readonly string[]) => [
		...(ask.maxFetches > 0 ? [{ type: "web_fetch_20260318", name: "web_fetch", max_uses: ask.maxFetches, max_content_tokens: ask.pageTokens ?? 6000, ...(ask.fresh ? { use_cache: false } : {}), ...direct }] : []),
		...(ask.maxSearches > 0 ? [{ type: "web_search_20260318", name: "web_search", max_uses: ask.maxSearches, ...(searchOnly?.length ? { allowed_domains: searchOnly } : {}), ...direct }] : []),
	];
	let sites = ask.searchOnly ?? [];
	let tools = toolsFor(sites);
	const seen = new Set<string>();
	const opened = new Set<string>();
	const said = new Map<string, string>();
	for (let i = 0; i < MAX_REQUESTS; i++) {
		const send = async () => (await providerRequest({
			label: LABEL,
			key,
			url: `${API}/v1/messages`,
			init: {
				method: "POST",
				headers: headers(key, "server"),
				body: JSON.stringify({
					model,
					max_tokens: ask.maxTokens ?? 8000,
					system: ask.system,
					messages,
					// Before each step Claude takes it is given all it has read so far again: with this, at a fraction of the price
					// (agents-and-tools/tool-use/tool-use-with-prompt-caching, "Server tool results are cached automatically").
					...(tools.length ? { tools, cache_control: { type: "ephemeral" } } : {}),
					output_config: { effort: ask.effort ?? "low", format: { type: "json_schema", schema: ask.schema } },
				}),
			},
			readError,
			timeoutMs: ask.timeoutMs,
		})) as Reply;
		const refused = (err: unknown): Promise<Reply> => {
			if (!(i === 0 && sites.length && err instanceof OwnKeyProviderError && err.status === 400)) throw err;
			const others = sites.filter((site) => !err.message.includes(site));
			console.warn("[anthropic] sites to search were refused:", err.message);
			sites = others.length < sites.length ? others : [];
			tools = toolsFor(sites);
			return send().catch(refused);
		};
		const reply = await send().catch(refused);
		const u = reply.usage;
		onUsage({
			inputTokens: count(u?.input_tokens) + count(u?.cache_read_input_tokens) + count(u?.cache_creation_input_tokens),
			outputTokens: count(u?.output_tokens),
			searches: count(u?.server_tool_use?.web_search_requests),
		});
		const content = Array.isArray(reply.content) ? reply.content : [];
		for (const block of content) {
			if (block.type !== "web_search_tool_result" && block.type !== "web_fetch_tool_result") continue;
			for (const result of [block.content].flat() as Array<Page | null>) {
				if (typeof result?.url !== "string") continue;
				seen.add(result.url);
				if (block.type === "web_fetch_tool_result") opened.add(result.url);
				const { title, content: page } = result;
				const shown = [said.get(result.url), title, page?.title, page?.source?.type === "text" ? page.source.data : ""];
				said.set(result.url, shown.filter((s) => typeof s === "string" && s !== "").join("\n"));
			}
		}
		if (reply.stop_reason === "pause_turn") {
			messages.push({ role: "assistant", content: reply.content });
			continue;
		}
		if (reply.stop_reason !== "end_turn") {
			throw new OwnKeyProviderError(reply.stop_reason === "refusal" ? "bad_request" : "unavailable", `${LABEL} did not finish its answer (${reply.stop_reason}).`, 200);
		}
		// Text before a tool call is talk; the answer is what follows the last tool block.
		const last = content.findLastIndex((b) => b.type !== "text" && b.type !== "thinking");
		const text = content.slice(last + 1).map((b) => (b.type === "text" ? (b.text ?? "") : "")).join("");
		try {
			return { json: JSON.parse(text), seen: [...seen], opened: [...opened], said };
		} catch {
			throw new OwnKeyProviderError("unavailable", `${LABEL} sent an answer that could not be read.`, 200);
		}
	}
	throw new OwnKeyProviderError("unavailable", `${LABEL} took too long to answer.`, 200);
}
