/** Pull `mcp_tool` lines out of a director reply. Prose on other lines is kept. */

export interface DirectorMcpCall {
	tool: string;
	args: Record<string, unknown>;
	/** The line named a tool and did not include args. The next question writes them. */
	argsOmitted?: boolean;
}

export function parseDirectorMcpCalls(raw: string): {
	calls: DirectorMcpCall[];
	prose: string;
} {
	const calls: DirectorMcpCall[] = [];
	const prose: string[] = [];
	const text = raw.replace(/```[a-z]*\n?/gi, "").replace(/```/g, "");
	for (const lineRaw of text.split(/\r?\n/)) {
		const line = lineRaw.trim();
		if (!line) continue;
		if (!/^mcp_tool\b/i.test(line)) {
			prose.push(line);
			continue;
		}
		const parts = line
			.split("|")
			.map((part) => part.trim())
			.filter(Boolean);
		const fields: Record<string, string> = {};
		for (const part of parts.slice(1)) {
			const eq = part.indexOf("=");
			if (eq <= 0) continue;
			fields[part.slice(0, eq).trim().toLowerCase()] = part.slice(eq + 1).trim();
		}
		const tool = fields.tool || fields.name || "";
		if (!tool) continue;
		if (!fields.args) {
			calls.push({ tool, args: {}, argsOmitted: true });
			continue;
		}
		try {
			const parsed = JSON.parse(fields.args) as unknown;
			calls.push({
				tool,
				args:
					parsed && typeof parsed === "object" && !Array.isArray(parsed)
						? (parsed as Record<string, unknown>)
						: {},
			});
		} catch {
			prose.push(`Couldn't read the arguments for ${tool}.`);
		}
	}
	return { calls, prose: prose.join("\n").trim() };
}
