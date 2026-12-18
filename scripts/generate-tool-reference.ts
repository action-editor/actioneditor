/**
 * scripts/generate-tool-reference.ts — docs/mcp/tool-reference.md from the
 * registry, so the catalog page cannot drift from `tools/list`.
 *
 *   pnpm exec tsx scripts/generate-tool-reference.ts          # write
 *   pnpm exec tsx scripts/generate-tool-reference.ts --check  # exit 1 if stale
 *
 * The page is a public reference at /mcp/docs/tool-reference and a test
 * fixture (test/mcp-tool-registry-parity.test.ts reads its counts and names).
 * It is no longer an MCP resource: an agent discovers tools through
 * `tools/list` and `capabilities_find`, not by reading this file.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { GUIDED_MACRO_TOOL_NAMES } from "../lib/mcp/guided-names";
import { ALL_TOOLS } from "../lib/mcp/registry";
import { SUPPORT_OPS_TOOLS } from "../lib/mcp/tools/worker-fleet";
import type { ToolDef } from "../lib/mcp/types";

const OUT = join(process.cwd(), "docs/mcp/tool-reference.md");

/** Prefix → section title. Order here is the order on the page. */
const FAMILIES: Array<[RegExp, string]> = [
	[/^(pipeline|project)_/, "Pipelines & projects"],
	[/^(avatar|object|place|set)_/, "Avatars, objects, places & sets"],
	[/^storyline_/, "Storylines"],
	[/^inspiration_/, "Inspiration"],
	[/^source_|^folder_|^media_(search|find_similar)/, "Sources & folders"],
	[/^clip_/, "Clips"],
	[/^queue_|^generate_social_meta/, "Queue & review"],
	[/^(schedule|calendar)_/, "Schedule"],
	[/^social_/, "Social"],
	[/^account_|^access_|^provider_|^translate/, "Account, links & handoff"],
	[/^ai_/, "AI models & voices"],
	[/^generate_|^slide_plan/, "Generation"],
	[/^video_format_/, "Video size"],
	[/^template_/, "Templates & components"],
	[/^editor_/, "Editor (browser)"],
	[/^media_understand/, "Visual understanding"],
	[/^mcp_job_/, "Jobs"],
	[/^product_lab_/, "Product Lab"],
	[/^livestream_/, "Livestream"],
	[/^worker_/, "Workers (fleet)"],
	[/^(link|domain|zone|cloudflare)_/, "Short links"],
];

function family(name: string): string {
	if ((GUIDED_MACRO_TOOL_NAMES as readonly string[]).includes(name)) return "Guided catalog (macro tools)";
	for (const [re, title] of FAMILIES) if (re.test(name)) return title;
	return "Other";
}

function firstSentence(s: string, max = 220): string {
	const cut = s.replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
	const end = cut.search(/[.!?](\s|$)/);
	const one = end > 0 ? cut.slice(0, end + 1) : cut;
	return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}

function row(t: ToolDef): string {
	const flags = [
		t.runtime,
		t.longRunning ? "long-running" : "",
		SUPPORT_OPS_TOOLS.has(t.name) ? "support@" : "",
	]
		.filter(Boolean)
		.join(", ");
	const enums = Object.entries(
		(t.inputSchema.properties ?? {}) as Record<string, { enum?: unknown[]; anyOf?: Array<{ enum?: unknown[] }> }>,
	)
		// `anyOf [{enum}, {pattern}]` (built-in names, or a registered id): list the names.
		.map(([k, v]) => [k, { enum: v?.enum ?? (Array.isArray(v?.anyOf) ? v.anyOf.find((b) => Array.isArray(b?.enum))?.enum : undefined) }] as const)
		.filter(([, v]) => Array.isArray(v?.enum) && v.enum.length > 1)
		.slice(0, 3)
		.map(([k, v]) => {
			const vals = (v.enum as unknown[]).map(String);
			const shown = vals.length > 18 ? [...vals.slice(0, 18), "…"] : vals;
			return `\`${k}\`: ${shown.join(" \\| ")}`;
		});
	return `| \`${t.name}\` | ${flags} | ${firstSentence(t.description)}${enums.length ? ` — ${enums.join("; ")}` : ""} |`;
}

export function renderToolReference(): string {
	const browser = ALL_TOOLS.filter((t) => t.runtime === "browser").length;
	const server = ALL_TOOLS.length - browser;
	const longRunning = ALL_TOOLS.filter((t) => t.longRunning).length;

	const sections = new Map<string, ToolDef[]>();
	for (const t of ALL_TOOLS) {
		const f = family(t.name);
		if (!sections.has(f)) sections.set(f, []);
		sections.get(f)!.push(t);
	}
	const order = [
		"Guided catalog (macro tools)",
		...FAMILIES.map(([, title]) => title).filter((v, i, a) => a.indexOf(v) === i),
		"Other",
	];

	const parts: string[] = [];
	parts.push(`# MCP Tool Reference

Generated from \`lib/mcp/registry.ts\` by \`scripts/generate-tool-reference.ts\` — do not edit by hand. ${ALL_TOOLS.length} tools: **server** tools run on the API; **browser** tools relay to a signed-in editor tab.

## Finding the right tool

- **\`capabilities_find\`** — a few words of what the user wants in, the matching recipe and tools with their arguments out. Cheaper than reading this page.
- **\`nextStep\` on results.** Publish, clip and editor checkpoints return \`nextStep\` with the next tool and its arguments. Follow it.
- **Skills.** \`action-editor://skills/<slug>\` holds the rules a schema cannot: read the one a tool description names before calling it. Append \`#<heading>\` to read one section.
- **Guided catalog.** Connect with \`?catalog=guided\` on the MCP URL for the macro tools plus ~30 primitives (under the OpenAI API's 128-tool cap).

## Structured output

Results are compact JSON in \`content[0].text\` and the same object in \`structuredContent\`. \`outputSchema\` is not advertised by default (set \`MCP_ADVERTISE_OUTPUT_SCHEMA=1\` to add it to \`tools/list\`); each description's \`Returns { ... }\` line states the shape. Arguments are repaired before a tool runs (near-miss keys, enum spellings, types) and a rejected call returns \`{ ok: false, error, missing, retry: { tool, args } }\`.

## Publish workflow (template → schedule)

| Step | Tool | Runtime |
|------|------|---------|
| 1 | \`editor_save_template\` (or \`template_author\`) | browser |
| 2 | \`pipeline_set_generate_section\` | server |
| 3 | \`generate_run\` | browser |
| 4 | \`mcp_job_status\` (poll) | server |
| 4.5 | \`queue_qc_render\` | server |
| 5 | \`generate_social_meta\` | browser |
| 6 | \`queue_approve\` | server |
| 7 | \`queue_auto_schedule\` (not when After videos is Leave in review) | server |

Or one call: \`publish { queueItemIds }\`. Full guide: \`action-editor://skills/publish-workflow\`.

## Editor sessions

\`editor_begin\` (new canvas) returns \`sessionId\` for that template's tab, and so does \`editor_open\` (saved template). Every \`editor_*\` call takes an optional \`sessionId\`; omit it to keep using this connection's own session, pass it when more than one template is open. A hibernated saved session wakes on the next call.
`);

	for (const title of order) {
		const tools = sections.get(title);
		if (!tools?.length) continue;
		parts.push(`\n## ${title}\n\n| Tool | Runtime | What it does |\n|------|---------|--------------|`);
		for (const t of tools) parts.push(row(t));
	}

	parts.push(`
## Runtime summary

- **${server} server tools** — no browser tab required
- **${browser} browser tools** — require a signed-in tab + relay
- **${longRunning} long-running** — return \`{ status: 'running', jobId }\`; poll \`mcp_job_status\` (or \`check_status\`) until \`done\`

These counts are asserted against the registry by \`test/mcp-tool-registry-parity.test.ts\`.

## Skills

- [Overview](./overview.md)
- [Publish workflow](./publish-workflow.md)
- [Clip pipeline](./clip-pipeline.md)
- [Template authoring](./template-authoring.md)
- [Template components](./template-components.md)
- [Motion graphics](./motion-graphics.md)
- [AI content](./ai-content.md)
- [3D scenes](./scene3d.md)
- [Sets](./sets.md)
- [Choose a voice](./choose-a-voice.md)
- [Link ingestion](./link-ingestion.md)
- [Visual understanding](./media-understand.md)
- [Media search](./media-search.md)
- [Product Lab](./product-lab.md)
- [Livestream](./livestream.md)
- [Where jobs run](./where-jobs-run.md)
- [Image to template](./image-to-template.md)

Human pages (not MCP resources): [ChatGPT setup](./chatgpt-setup.md), [Local AI inventory](./local-ai-inventory.md).
`);
	return `${parts.join("\n")}`;
}

if (process.argv[1] && resolve(process.argv[1]) === import.meta.filename) {
	const next = renderToolReference();
	if (process.argv.includes("--check")) {
		const current = readFileSync(OUT, "utf8");
		if (current !== next) {
			console.error("docs/mcp/tool-reference.md is stale: run pnpm exec tsx scripts/generate-tool-reference.ts");
			process.exit(1);
		}
		console.log("tool-reference.md is current");
	} else {
		writeFileSync(OUT, next);
		console.log(`wrote ${OUT} (${(next.length / 1024).toFixed(0)}KB, ${ALL_TOOLS.length} tools)`);
	}
}
