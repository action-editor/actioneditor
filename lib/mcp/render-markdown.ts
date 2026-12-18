/**
 * Minimal markdown → HTML for MCP public docs (no extra dependencies).
 */

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function inlineFormat(text: string): string {
	let s = escapeHtml(text);
	s = s.replace(/`([^`]+)`/g, "<code>$1</code>");
	s = s.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
	s = s.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
	return s;
}

/**
 * The id GitHub gives a heading, so a link like `(#3-the-manifest-pluginjson)`
 * written for GitHub also works here: lower case, markup and punctuation
 * dropped, spaces to hyphens, and a repeat numbered `-1`, `-2`, ….
 */
function headingId(text: string, seen: Map<string, number>): string {
	const base = text
		.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
		.toLowerCase()
		.replace(/[^\p{L}\p{N}\s_-]/gu, "")
		.trim()
		.replace(/\s/g, "-");
	const count = seen.get(base) ?? 0;
	seen.set(base, count + 1);
	return count === 0 ? base : `${base}-${count}`;
}

export function renderMarkdownToHtml(markdown: string): string {
	const lines = markdown.split("\n");
	const headingIds = new Map<string, number>();
	const out: string[] = [];
	let inCode = false;
	let codeBuf: string[] = [];
	let inTable = false;
	let tableRows: string[][] = [];

	const flushTable = () => {
		if (tableRows.length === 0) return;
		out.push("<table>");
		tableRows.forEach((row, i) => {
			const tag = i === 0 ? "th" : "td";
			const cellTag = i === 0 ? "thead" : i === 1 ? "tbody" : "";
			if (i === 0) out.push("<thead><tr>");
			else if (i === 1) out.push("<tbody><tr>");
			else out.push("<tr>");
			for (const cell of row) {
				out.push(`<${tag}>${inlineFormat(cell.trim())}</${tag}>`);
			}
			out.push("</tr>");
			if (i === 0) out.push("</thead>");
		});
		if (tableRows.length > 1) out.push("</tbody>");
		out.push("</table>");
		tableRows = [];
		inTable = false;
	};

	for (const line of lines) {
		if (line.startsWith("```")) {
			if (inCode) {
				out.push(`<pre><code>${escapeHtml(codeBuf.join("\n"))}</code></pre>`);
				codeBuf = [];
				inCode = false;
			} else {
				flushTable();
				inCode = true;
			}
			continue;
		}
		if (inCode) {
			codeBuf.push(line);
			continue;
		}

		if (line.includes("|") && line.trim().startsWith("|")) {
			if (line.replace(/[|\-\s]/g, "") === "") continue; // separator
			const cells = line.split("|").slice(1, -1);
			tableRows.push(cells);
			inTable = true;
			continue;
		}
		if (inTable) flushTable();

		const heading = /^(#{1,4}) (.*)$/.exec(line);
		if (heading) {
			const level = heading[1].length;
			const text = heading[2];
			out.push(`<h${level} id="${escapeHtml(headingId(text, headingIds))}">${inlineFormat(text)}</h${level}>`);
		} else if (line.startsWith("- ")) {
			out.push(`<li>${inlineFormat(line.slice(2))}</li>`);
		} else if (/^\d+\.\s/.test(line)) {
			out.push(`<li>${inlineFormat(line.replace(/^\d+\.\s/, ""))}</li>`);
		} else if (line.trim() === "") {
			out.push("");
		} else {
			out.push(`<p>${inlineFormat(line)}</p>`);
		}
	}

	if (inCode && codeBuf.length) {
		out.push(`<pre><code>${escapeHtml(codeBuf.join("\n"))}</code></pre>`);
	}
	flushTable();

	// Wrap consecutive <li> in <ul>
	return out
		.join("\n")
		.replace(/(<li>[\s\S]*?<\/li>\n?)+/g, (m) => `<ul>${m}</ul>`);
}
