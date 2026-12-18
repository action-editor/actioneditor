/** Split long source text so an 8k planner prompt can take a pass. */

export function chunkText(text: string, maxChars = 3500): string[] {
	const plain = (text || "").replace(/\s+/g, " ").trim();
	if (!plain) return [];
	if (plain.length <= maxChars) return [plain];
	const chunks: string[] = [];
	let i = 0;
	while (i < plain.length) {
		let end = Math.min(plain.length, i + maxChars);
		if (end < plain.length) {
			const cut = plain.lastIndexOf(". ", end);
			if (cut > i + maxChars * 0.5) end = cut + 1;
		}
		chunks.push(plain.slice(i, end).trim());
		i = end;
	}
	return chunks.filter(Boolean);
}

export function newestFirst<T extends { publishedAt?: string }>(items: T[]): T[] {
	return [...items].sort((a, b) => {
		const ta = Date.parse(a.publishedAt ?? "") || 0;
		const tb = Date.parse(b.publishedAt ?? "") || 0;
		return tb - ta;
	});
}
