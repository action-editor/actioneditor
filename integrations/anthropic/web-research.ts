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
	/** Search only these sites. A site Anthropic does not search makes it refuse the question: it is then asked again without them. */
	searchOnly?: readonly string[];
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
}

export interface WebUsage {
	inputTokens: number;
	outputTokens: number;
	searches: number;
}

type Block = { type?: string; text?: string; content?: unknown };
type Reply = {
	content?: Block[];
	stop_reason?: string;
	usage?: { input_tokens?: unknown; output_tokens?: unknown; cache_read_input_tokens?: unknown; cache_creation_input_tokens?: unknown; server_tool_use?: { web_search_requests?: unknown } };
};

/** A long turn is handed back to be sent again (`pause_turn`); after this many it is given up. */
const MAX_REQUESTS = 3;

/** `onUsage` hears what each request used, so a failed question is counted too. */
export async function askTheWeb(key: string, model: string, ask: WebQuestion, onUsage: (used: WebUsage) => void): Promise<WebAnswer> {
	const messages: unknown[] = [{ role: "user", content: ask.prompt }];
	// "direct": the model reads results itself, with no code run on the side.
	const direct = { allowed_callers: ["direct"] };
	const toolsFor = (searchOnly?: readonly string[]) => [
		...(ask.maxFetches > 0 ? [{ type: "web_fetch_20260318", name: "web_fetch", max_uses: ask.maxFetches, max_content_tokens: ask.pageTokens ?? 6000, ...direct }] : []),
		...(ask.maxSearches > 0 ? [{ type: "web_search_20260318", name: "web_search", max_uses: ask.maxSearches, ...(searchOnly?.length ? { allowed_domains: searchOnly } : {}), ...direct }] : []),
	];
	let tools = toolsFor(ask.searchOnly);
	const seen = new Set<string>();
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
					...(tools.length ? { tools } : {}),
					output_config: { effort: ask.effort ?? "low", format: { type: "json_schema", schema: ask.schema } },
				}),
			},
			readError,
			timeoutMs: ask.timeoutMs,
		})) as Reply;
		const reply = await send().catch((err) => {
			if (!(i === 0 && ask.searchOnly?.length && err instanceof OwnKeyProviderError && err.status === 400)) throw err;
			console.warn("[anthropic] the sites to search were refused:", err.message);
			tools = toolsFor();
			return send();
		});
		const u = reply.usage;
		onUsage({
			inputTokens: count(u?.input_tokens) + count(u?.cache_read_input_tokens) + count(u?.cache_creation_input_tokens),
			outputTokens: count(u?.output_tokens),
			searches: count(u?.server_tool_use?.web_search_requests),
		});
		const content = Array.isArray(reply.content) ? reply.content : [];
		for (const block of content) {
			if (block.type !== "web_search_tool_result" && block.type !== "web_fetch_tool_result") continue;
			for (const result of [block.content].flat() as Array<{ url?: unknown } | null>) if (typeof result?.url === "string") seen.add(result.url);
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
			return { json: JSON.parse(text), seen: [...seen] };
		} catch {
			throw new OwnKeyProviderError("unavailable", `${LABEL} sent an answer that could not be read.`, 200);
		}
	}
	throw new OwnKeyProviderError("unavailable", `${LABEL} took too long to answer.`, 200);
}
