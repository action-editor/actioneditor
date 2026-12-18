/**
 * NSFW / politics / spam skip for inbound Pulse topics.
 * QC for our renders is separate (queue_qc_render).
 */

const BLOCKED = [
	/\b(porn|xxx|onlyfans|nsfw|nude|naked)\b/i,
	/\b(kill yourself|suicide bomb)\b/i,
	/\b(child porn|csam)\b/i,
];

const POLITICS = [
	/\b(election|democrat|republican|gop|maga|impeach)\b/i,
	/\b(trump|biden|harris|putin|netanyahu)\b/i,
];

export type TopicFilterOpts = {
	/** When false (default), drop obvious political topics. */
	allowPolitics?: boolean;
};

export function topicIsBlocked(query: string, opts: TopicFilterOpts = {}): boolean {
	const q = query.trim();
	if (!q) return true;
	for (const re of BLOCKED) {
		if (re.test(q)) return true;
	}
	if (!opts.allowPolitics) {
		for (const re of POLITICS) {
			if (re.test(q)) return true;
		}
	}
	return false;
}

export function filterTopicQuery(query: string, opts: TopicFilterOpts = {}): string | null {
	const q = query.replace(/\s+/g, " ").trim();
	if (!q || topicIsBlocked(q, opts)) return null;
	return q.slice(0, 200);
}
