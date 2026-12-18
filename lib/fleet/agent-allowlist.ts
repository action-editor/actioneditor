/**
 * Unattended Qwen schedule tools. Unknown names are dropped. Rent / mine /
 * RTMP stay off the default list.
 */

export const DEFAULT_AGENT_TOOLS = [
	"worker_status",
	"worker_prefetch",
	"worker_recycle",
	"probe",
	"queue_list",
	"queue_qc_render",
] as const;

export const REFUSED_UNLESS_EXPLICIT = new Set([
	"worker_dedicate",
	"worker_cordon",
	"worker_rtmp",
	"worker_test",
	"editor_generate_image",
]);

/** Default tools plus ones that only stay if the schedule row names them. */
export const KNOWN_AGENT_TOOLS = new Set<string>([
	...DEFAULT_AGENT_TOOLS,
	...REFUSED_UNLESS_EXPLICIT,
]);

export function filterAgentTools(requested: unknown): string[] {
	const raw = Array.isArray(requested)
		? requested
		: requested == null
			? [...DEFAULT_AGENT_TOOLS]
			: [];
	const out: string[] = [];
	const seen = new Set<string>();
	for (const item of raw) {
		if (typeof item !== "string") continue;
		const name = item.trim();
		if (!name || seen.has(name)) continue;
		if (!KNOWN_AGENT_TOOLS.has(name)) continue;
		seen.add(name);
		out.push(name);
	}
	return out.length > 0 ? out : [...DEFAULT_AGENT_TOOLS];
}

export function isToolAllowed(name: string, allowlist: string[]): boolean {
	return allowlist.includes(name);
}

/** Parse llama-server tool_calls or a fallback {"tool","args"} line. */
export function parseAgentToolCalls(message: {
	content?: unknown;
	tool_calls?: unknown;
}): Array<{ id: string; name: string; args: Record<string, unknown> }> {
	const calls: Array<{
		id: string;
		name: string;
		args: Record<string, unknown>;
	}> = [];
	if (Array.isArray(message.tool_calls)) {
		for (const [i, raw] of message.tool_calls.entries()) {
			if (!raw || typeof raw !== "object") continue;
			const tc = raw as {
				id?: unknown;
				function?: { name?: unknown; arguments?: unknown };
				name?: unknown;
			};
			const name = String(tc.function?.name ?? tc.name ?? "").trim();
			if (!name) continue;
			let args: Record<string, unknown> = {};
			const argRaw = tc.function?.arguments;
			if (typeof argRaw === "string" && argRaw.trim()) {
				try {
					args = JSON.parse(argRaw) as Record<string, unknown>;
				} catch {
					args = {};
				}
			} else if (argRaw && typeof argRaw === "object") {
				args = argRaw as Record<string, unknown>;
			}
			calls.push({
				id: typeof tc.id === "string" && tc.id ? tc.id : `call_${i}`,
				name,
				args,
			});
		}
	}
	if (calls.length > 0) return calls;
	const text = String(message.content ?? "");
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start < 0 || end <= start) return [];
	try {
		const obj = JSON.parse(text.slice(start, end + 1)) as {
			tool?: unknown;
			name?: unknown;
			args?: unknown;
		};
		const name = String(obj.tool ?? obj.name ?? "").trim();
		if (!name) return [];
		const args =
			obj.args && typeof obj.args === "object"
				? (obj.args as Record<string, unknown>)
				: {};
		return [{ id: "call_0", name, args }];
	} catch {
		return [];
	}
}
