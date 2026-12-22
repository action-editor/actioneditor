/**
 * required-text-rules.ts — Pipeline required text, applied exactly once per
 * post, only where each rule is scoped.
 *
 * A rule names a FIELD (title / description / hashtags) and a PLATFORM or an
 * ACCOUNT. Every clip of the pipeline follows its rules. (Rules saved before
 * 2026-12-02 may carry a `sources` key from when campaign clips had their own
 * rules; it is ignored.)
 *
 * What gets posted (lib/pipeline/ghl-sync.ts buildGhlPayloadForAccount):
 *   body  = description (or the review override / account variant) + "\n\n" + hashtags
 *   title = platform title (youtube_title / pinterest_title / title)
 *   call_to_action, youtube_description and platform_settings.*.description
 *   are never posted (on YouTube GHL gets the body + youtubePostDetails.title).
 * So a description rule lives only in description, never in call_to_action or
 * youtube_description (the YouTube copy shown in review, kept free of rule
 * text so the line is not shown twice); a hashtags rule lives in tags; and the
 * post-time pass makes each rule appear once in the body that is actually
 * sent. Unposted settings copies of the description are dropped on save.
 *
 * A "replace" rule replaces the AI text for that field. Identical text
 * (case/whitespace-insensitive) counts once.
 *
 * Pure: no browser or server imports.
 */

import { fitTitle, titleLimitFor } from "@/lib/social/copy-text";

/** The longest posted title (YouTube, Pinterest); per platform see titleLimitFor. */
export const TITLE_MAX_CHARS = 100;

/** The character limit of one title field on one platform. */
export function titleFieldLimit(field: string, platform: string): number {
	if (field === "youtube_title") return titleLimitFor("youtube");
	if (field === "pinterest_title") return titleLimitFor("pinterest");
	return titleLimitFor(platform);
}

const TITLE_FIELDS = new Set(["title", "youtube_title", "pinterest_title"]);

export type RuleField = "title" | "description" | "hashtags";

export interface RequiredTextRule {
	id: string;
	scopeMode: "platform" | "account";
	platform: string;
	accountId?: string;
	field: string;
	/** "merge" = prepend/append around AI output. "replace" = skip AI entirely. */
	mode?: "merge" | "replace";
	position: "prepend" | "append";
	text: string;
}

// ─── Field + platform matching ──────────────────────────────────────────────

/** The generated / stored fields each rule field lives in. CTA is never one. */
export const RULE_TARGET_FIELDS: Record<RuleField, readonly string[]> = {
	title: ["title", "youtube_title", "pinterest_title"],
	description: ["description"],
	hashtags: ["tags"],
};

/** The rule field a generated field belongs to, or null (CTA, category, …). */
export function ruleFieldFor(field: string): RuleField | null {
	for (const [ruleField, fields] of Object.entries(RULE_TARGET_FIELDS) as Array<[RuleField, readonly string[]]>) {
		if (fields.includes(field)) return ruleField;
	}
	return null;
}

export function ruleMatchesTarget(
	rule: Pick<RequiredTextRule, "scopeMode" | "platform" | "accountId">,
	platform: string,
	accountId?: string,
): boolean {
	if (rule.scopeMode === "account") return !!accountId && rule.accountId === accountId;
	return rule.platform === "all" || rule.platform === platform;
}

/** Rules for one field of one platform (+ account). */
export function rulesForField<T extends RequiredTextRule>(
	rules: readonly T[],
	field: string,
	platform: string,
	accountId?: string,
): T[] {
	const ruleField = ruleFieldFor(field);
	if (!ruleField) return [];
	return rules.filter((r) => r.field === ruleField && !!r.text?.trim() && ruleMatchesTarget(r, platform, accountId));
}

// ─── Exactly once ───────────────────────────────────────────────────────────

function escapeRegExp(value: string): string {
	return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Matches `needle` case- and whitespace-insensitively, on token boundaries. */
function needlePattern(needle: string): RegExp | null {
	const tokens = needle.trim().split(/\s+/).filter(Boolean);
	if (tokens.length === 0) return null;
	const body = tokens.map(escapeRegExp).join("\\s+");
	const lead = /^[\p{L}\p{N}_#@]/u.test(tokens[0]) ? "(?<![\\p{L}\\p{N}_])" : "";
	const last = tokens[tokens.length - 1];
	const tail = /[\p{L}\p{N}_]$/u.test(last) ? "(?![\\p{L}\\p{N}_])" : "";
	return new RegExp(`${lead}${body}${tail}`, "giu");
}

/** How often `needle` appears in `text` (case/whitespace-insensitive). */
export function countText(text: string, needle: string): number {
	const re = needlePattern(needle);
	if (!re || !text) return 0;
	return [...text.matchAll(re)].length;
}

export function containsText(text: string, needle: string): boolean {
	return countText(text, needle) > 0;
}

function tidyAfterRemoval(text: string): string {
	return text
		.replace(/[ \t]{2,}/g, " ")
		.replace(/ +([,.!?;:])/g, "$1")
		.replace(/ +\n/g, "\n")
		.replace(/\n +/g, "\n")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/** Remove every occurrence of `needle` from `text`. */
export function removeText(text: string, needle: string): string {
	const re = needlePattern(needle);
	if (!re || !text) return text;
	return tidyAfterRemoval(text.replace(re, ""));
}

/**
 * `needle` exactly once in `text`. Absent: added at `position` on its own
 * line. Present once: unchanged (a reviewer's placement is kept). Present
 * more than once: the copy nearest `position` is kept, the rest removed.
 */
export function ensureTextOnce(
	text: string,
	needle: string,
	position: "prepend" | "append" = "append",
	separator = "\n",
): string {
	const piece = needle.trim();
	const base = (text ?? "").trim();
	if (!piece) return base;
	const re = needlePattern(piece);
	if (!re) return base;
	const hits = [...base.matchAll(re)];
	if (hits.length === 1) return base;
	if (hits.length === 0) {
		if (!base) return piece;
		return position === "prepend" ? `${piece}${separator}${base}` : `${base}${separator}${piece}`;
	}
	const keep = position === "prepend" ? hits[0] : hits[hits.length - 1];
	let out = "";
	let at = 0;
	for (const hit of hits) {
		const start = hit.index ?? 0;
		out += base.slice(at, start);
		if (hit === keep) out += hit[0];
		at = start + hit[0].length;
	}
	out += base.slice(at);
	return tidyAfterRemoval(out);
}

/** Hashtag tokens of a rule text ("#ad #sponsored" → ["ad", "sponsored"]). */
export function ruleHashtags(text: string): string[] {
	return text
		.split(/[\s,]+/)
		.map((t) => t.replace(/^#+/, "").replace(/[^\p{L}\p{N}_]/gu, ""))
		.filter((t) => t.length > 0);
}

// ─── Rule echoes (the model riffing on rule text) ───────────────────────────

const ECHO_STOP = new Set(
	"a an and or the of to in on at for by with from is are was be this that it its as not no rule text".split(" "),
);

function tokensOf(text: string): string[] {
	return (text ?? "")
		.toLowerCase()
		.replace(/[’']/g, "")
		.split(/[^\p{L}\p{N}]+/u)
		.filter((t) => t.length >= 2);
}

/** Rule words that are not in the clip's own text: the ones a model can only have copied. */
export function ruleEchoTokens(ruleTexts: readonly string[], ground: string): Set<string> {
	const groundTokens = new Set(tokensOf(ground));
	const out = new Set<string>();
	for (const text of ruleTexts) {
		for (const t of tokensOf(text)) {
			if (ECHO_STOP.has(t) || /^\d+$/.test(t)) continue;
			if (!groundTokens.has(t)) out.add(t);
		}
	}
	return out;
}

/** Can `word` be cut entirely into tokens from `vocab`? */
function segmentable(word: string, vocab: Set<string>): boolean {
	if (!word) return false;
	const ok: boolean[] = new Array(word.length + 1).fill(false);
	ok[0] = true;
	for (let i = 1; i <= word.length; i++) {
		for (let j = 0; j < i; j++) {
			if (ok[j] && vocab.has(word.slice(j, i))) {
				ok[i] = true;
				break;
			}
		}
	}
	return ok[word.length];
}

/**
 * A hashtag the model built from rule text: made only of rule words (with at
 * least one that the clip never says — #QAretest), or carrying a rule-only
 * word as one of its camel-case parts (#QAProcess).
 */
export function isEchoHashtag(tag: string, ruleTexts: readonly string[], echo: Set<string>): boolean {
	if (echo.size === 0) return false;
	const raw = tag.replace(/^#+/, "");
	const lower = raw.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
	if (!lower) return false;
	const vocab = new Set(ruleTexts.flatMap((t) => tokensOf(t)));
	if (segmentable(lower, vocab) && [...echo].some((t) => lower.includes(t))) return true;
	// Camel parts: only rule words from its prose, not its own hashtags (a "#ad"
	// rule does not make #AdTech an echo).
	const prose = new Set(ruleTexts.flatMap((t) => tokensOf(t.replace(/#[\p{L}\p{N}_]+/gu, " "))));
	const parts = raw.match(/\p{Lu}+(?!\p{Ll})|\p{Lu}?\p{Ll}+|\p{N}+/gu) ?? [];
	if (parts.length > 1 && parts.some((p) => echo.has(p.toLowerCase()) && prose.has(p.toLowerCase()))) return true;
	return false;
}

/**
 * Drop what the model derived from rule text: hashtags made of rule words,
 * and sentences that repeat two or more rule-only words in a row. The exact
 * rule text itself is handled by ensureTextOnce.
 */
export function stripRuleEchoes(value: string, ruleTexts: readonly string[], ground: string): string {
	const texts = ruleTexts.map((t) => t.trim()).filter(Boolean);
	if (!value || texts.length === 0) return value;
	const echo = ruleEchoTokens(texts, ground);
	if (echo.size === 0) return value;
	// Hashtags first.
	let out = value.replace(/(^|\s)#([\p{L}\p{N}_]+)/gu, (match, lead: string, tag: string) => {
		const isRuleTag = texts.some((t) => ruleHashtags(t).some((h) => h.toLowerCase() === tag.toLowerCase()));
		if (isRuleTag) return match; // ensureTextOnce settles the rule's own tags
		return isEchoHashtag(tag, texts, echo) ? lead : match;
	});
	// Then sentences that repeat a rule-only phrase ("this QA retest shows…").
	const sentences = out.split(/(?<=[.!?])\s+|\n/);
	const kept = sentences.filter((sentence) => {
		if (texts.some((t) => containsText(sentence, t))) return true;
		const toks = tokensOf(sentence);
		for (let i = 0; i + 1 < toks.length; i++) {
			if (echo.has(toks[i]) && echo.has(toks[i + 1])) return false;
		}
		return true;
	});
	if (kept.length > 0 && kept.length < sentences.length) {
		out = kept.join(out.includes("\n") ? "\n" : " ");
	}
	return tidyAfterRemoval(out);
}

/** Tags without the ones built from rule text. */
export function dropEchoTags(tags: readonly string[], ruleTexts: readonly string[], ground: string): string[] {
	const texts = ruleTexts.map((t) => t.trim()).filter(Boolean);
	if (texts.length === 0) return [...tags];
	const echo = ruleEchoTokens(texts, ground);
	const ruleTags = new Set(texts.flatMap((t) => ruleHashtags(t).map((h) => h.toLowerCase())));
	return tags.filter((tag) => ruleTags.has(tag.replace(/^#/, "").toLowerCase()) || !isEchoHashtag(tag, texts, echo));
}

// ─── Apply ──────────────────────────────────────────────────────────────────

/** The replace rule for a field, when one applies. */
export function replacementFor<T extends RequiredTextRule>(
	rules: readonly T[],
	field: string,
	platform: string,
	accountId?: string,
): T | null {
	const matching = rulesForField(rules, field, platform, accountId).filter((r) => r.mode === "replace");
	return matching[0] ?? null;
}

/**
 * Apply the rules for one text field (title / description / youtube_* /
 * pinterest_title). Idempotent: running it again changes nothing. Returns the
 * value with each matching rule's text exactly once. A replace rule sets the
 * whole field, and merge rules are then left out.
 */
export function applyRulesToTextField(
	value: string,
	field: string,
	platform: string,
	rules: readonly RequiredTextRule[],
	accountId?: string,
): string {
	const matching = rulesForField(rules, field, platform, accountId);
	if (matching.length === 0) return value ?? "";
	const replace = replacementFor(matching, field, platform, accountId);
	const isTitle = TITLE_FIELDS.has(field);
	const merges = replace ? [] : matching.filter((rule) => rule.mode !== "replace");
	let base = replace ? replace.text.trim() : (value ?? "").trim();
	if (isTitle && !replace) {
		// The title has a platform limit: shorten the AI part, to a complete
		// sentence or clause, so the required text is never what gets cut.
		const missing = merges.filter((r) => !containsText(base, r.text));
		const room = titleFieldLimit(field, platform) - missing.reduce((n, r) => n + r.text.trim().length + 1, 0);
		if (missing.length && base.length > room) base = room > 0 ? fitTitle(base, room).text : "";
	}
	let out = base;
	for (const rule of merges) out = ensureTextOnce(out, rule.text, rule.position, isTitle ? " " : "\n");
	return out.trim();
}

/** Apply hashtag rules to a tag list: each rule hashtag once, prepended or appended. */
export function applyRulesToTags(
	tags: readonly string[],
	platform: string,
	rules: readonly RequiredTextRule[],
	accountId?: string,
): string[] {
	const matching = rulesForField(rules, "tags", platform, accountId);
	if (matching.length === 0) return [...tags];
	const replace = replacementFor(matching, "tags", platform, accountId);
	let out = replace ? ruleHashtags(replace.text) : tags.map((t) => t.replace(/^#+/, ""));
	for (const rule of matching) {
		if (rule === replace || rule.mode === "replace") continue;
		if (replace) continue;
		const wanted = ruleHashtags(rule.text);
		const lowerWanted = new Set(wanted.map((t) => t.toLowerCase()));
		const rest = out.filter((t) => !lowerWanted.has(t.toLowerCase()));
		out = rule.position === "prepend" ? [...wanted, ...rest] : [...rest, ...wanted];
	}
	const seen = new Set<string>();
	return out.filter((t) => {
		const k = t.toLowerCase();
		if (!t || seen.has(k)) return false;
		seen.add(k);
		return true;
	});
}

export interface PlatformCopy {
	platform: string;
	title?: string;
	description?: string;
	tags?: string[];
	call_to_action?: string;
	youtube_title?: string;
	youtube_description?: string;
	pinterest_title?: string;
	[key: string]: unknown;
}

/** Copy fields that are never posted: rule text is taken out of them. */
export const UNPOSTED_COPY_FIELDS = ["call_to_action", "youtube_description"] as const;

/** Rule texts that were missing from `before` and are in `after`. */
function readdedTexts(before: string, after: string, rules: readonly RequiredTextRule[]): string[] {
	return rules.filter((r) => !containsText(before, r.text) && containsText(after, r.text)).map((r) => r.text.trim());
}

/**
 * Apply every matching rule to one platform's copy (a social_meta.platforms[]
 * entry or an account variant). Rule text is also removed from
 * call_to_action and youtube_description, which are never posted. Returns the
 * copy and the rule texts that had to be put back.
 */
export function applyRulesToPlatformCopy<T extends PlatformCopy>(
	copy: T,
	rules: readonly RequiredTextRule[],
	accountId?: string,
): { copy: T; readded: string[] } {
	const platform = String(copy.platform ?? "");
	const next: T = { ...copy };
	const readded = new Set<string>();
	for (const field of ["title", "youtube_title", "pinterest_title", "description"] as const) {
		const before = typeof next[field] === "string" ? (next[field] as string) : "";
		// Platform-specific fields only exist on their platform; leave others absent.
		if (!before && field !== "title" && field !== "description") continue;
		const after = applyRulesToTextField(before, field, platform, rules, accountId);
		for (const text of readdedTexts(before, after, rulesForField(rules, field, platform, accountId))) readded.add(text);
		(next as Record<string, unknown>)[field] = after;
	}
	if (Array.isArray(next.tags) || rulesForField(rules, "tags", platform, accountId).length > 0) {
		const before = Array.isArray(next.tags) ? next.tags.map(String) : [];
		const after = applyRulesToTags(before, platform, rules, accountId);
		for (const rule of rulesForField(rules, "tags", platform, accountId)) {
			const wanted = ruleHashtags(rule.text).map((t) => t.toLowerCase());
			const had = new Set(before.map((t) => t.replace(/^#/, "").toLowerCase()));
			if (wanted.some((t) => !had.has(t))) readded.add(rule.text.trim());
		}
		next.tags = after;
	}
	const platformRules = rules.filter((r) => ruleMatchesTarget(r, platform, accountId) && r.field !== "title");
	for (const field of UNPOSTED_COPY_FIELDS) {
		const value = next[field];
		if (typeof value !== "string" || !value) continue;
		let out = value;
		for (const rule of platformRules) out = removeText(out, rule.text);
		(next as Record<string, unknown>)[field] = out;
	}
	return { copy: next, readded: [...readded] };
}

/** "#a #b" string ↔ list, for review overrides. */
export function hashtagStringToList(value: string): string[] {
	return (value ?? "")
		.split(/[\s,]+/)
		.map((t) => t.replace(/^#+/, "").replace(/[^\p{L}\p{N}_]/gu, ""))
		.filter(Boolean);
}

export function hashtagListToString(tags: readonly string[]): string {
	return tags.map((t) => `#${t.replace(/^#+/, "")}`).join(" ");
}

/**
 * The final guarantee on the text that is posted: body = caption + hashtags,
 * and the title. Description and hashtag rules each appear exactly once in
 * the body (a hashtag already in the caption is not added again in the tag
 * line), title rules once in the title. Returns what had to be put back.
 */
export function applyRulesToPost(input: {
	caption: string;
	hashtags: readonly string[];
	title: string;
	platform: string;
	accountId?: string;
	rules: readonly RequiredTextRule[];
}): { caption: string; hashtags: string[]; title: string; readded: string[] } {
	const { platform, accountId, rules } = input;
	const readded = new Set<string>();
	let caption = input.caption ?? "";
	let hashtags = input.hashtags.map((t) => t.replace(/^#+/, "")).filter(Boolean);
	let title = input.title ?? "";

	for (const rule of rulesForField(rules, "description", platform, accountId)) {
		const body = `${caption}\n${hashtagListToString(hashtags)}`;
		if (!containsText(body, rule.text)) readded.add(rule.text.trim());
		// The tag line never carries description text twice: a hashtag inside a
		// description rule ("@TrySparkl #SparklPartner #ad") is posted by the
		// caption, so it is not repeated in the tag line.
		const ruleTags = new Set(
			(rule.text.match(/#[\p{L}\p{N}_]+/gu) ?? []).map((t) => t.slice(1).toLowerCase()),
		);
		if (ruleTags.size > 0) hashtags = hashtags.filter((t) => !ruleTags.has(t.toLowerCase()));
		caption = ensureTextOnce(caption, rule.text, rule.position);
	}
	const hashtagRules = rulesForField(rules, "tags", platform, accountId);
	if (hashtagRules.length > 0) {
		const before = new Set([...hashtags.map((t) => t.toLowerCase()), ...hashtagStringToList(caption).map((t) => t.toLowerCase())]);
		for (const rule of hashtagRules) {
			if (ruleHashtags(rule.text).some((t) => !before.has(t.toLowerCase()))) readded.add(rule.text.trim());
		}
		// At post time a replace rule only has to be present: a reviewer's tags stay.
		const asMerge = rules.map((r) => (r.mode === "replace" ? { ...r, mode: "merge" as const, position: "append" as const } : r));
		hashtags = applyRulesToTags(hashtags, platform, asMerge, accountId);
		// A rule hashtag already in the caption is not repeated in the tag line.
		const inCaption = new Set(
			(caption.match(/#[\p{L}\p{N}_]+/gu) ?? []).map((t) => t.slice(1).toLowerCase()),
		);
		const ruleTagSet = new Set(hashtagRules.flatMap((r) => ruleHashtags(r.text).map((t) => t.toLowerCase())));
		hashtags = hashtags.filter((t) => !(ruleTagSet.has(t.toLowerCase()) && inCaption.has(t.toLowerCase())));
	}
	for (const rule of rulesForField(rules, "title", platform, accountId)) {
		if (!title.trim()) continue;
		if (!containsText(title, rule.text)) readded.add(rule.text.trim());
	}
	if (title.trim()) {
		const asMerge = rules.map((r) => (r.mode === "replace" ? { ...r, mode: "merge" as const } : r));
		title = applyRulesToTextField(title, "title", platform, asMerge, accountId);
	}
	return { caption: caption.trim(), hashtags, title, readded: [...readded] };
}

/**
 * Apply rules to a whole social_meta: platforms[], account_variants (by
 * account id; its platform comes from the variant) and review overrides in
 * per_account (`accountPlatforms` maps account id → platform; overrides with
 * no known platform get only "all"-platform and account rules).
 */
export function applyRulesToSocialMeta(
	meta: Record<string, unknown>,
	rules: readonly RequiredTextRule[],
	accountPlatforms: Record<string, string> = {},
): { meta: Record<string, unknown>; readded: Array<{ where: string; text: string }> } {
	if (rules.length === 0) return { meta, readded: [] };
	const readded: Array<{ where: string; text: string }> = [];
	const next: Record<string, unknown> = { ...meta };
	if (Array.isArray(meta.platforms)) {
		next.platforms = (meta.platforms as PlatformCopy[]).map((entry) => {
			if (!entry || typeof entry !== "object") return entry;
			const { copy, readded: back } = applyRulesToPlatformCopy(entry, rules);
			for (const text of back) readded.push({ where: String(entry.platform), text });
			return copy;
		});
	}
	const variants = meta.account_variants;
	if (variants && typeof variants === "object" && !Array.isArray(variants)) {
		const out: Record<string, unknown> = {};
		for (const [accountId, variant] of Object.entries(variants as Record<string, PlatformCopy>)) {
			if (!variant || typeof variant !== "object") {
				out[accountId] = variant;
				continue;
			}
			const { copy, readded: back } = applyRulesToPlatformCopy(variant, rules, accountId);
			for (const text of back) readded.push({ where: `account ${accountId}`, text });
			out[accountId] = copy;
		}
		next.account_variants = out;
	}
	const perAccount = meta.per_account;
	if (perAccount && typeof perAccount === "object" && !Array.isArray(perAccount)) {
		const out: Record<string, unknown> = {};
		for (const [accountId, raw] of Object.entries(perAccount as Record<string, Record<string, unknown>>)) {
			if (!raw || typeof raw !== "object") {
				out[accountId] = raw;
				continue;
			}
			const settings = (raw.settings && typeof raw.settings === "object" ? raw.settings : {}) as Record<string, unknown>;
			const result = applyRulesToPost({
				caption: String(raw.content ?? ""),
				hashtags: hashtagStringToList(String(raw.hashtags ?? "")),
				title: typeof settings.title === "string" ? settings.title : "",
				platform: accountPlatforms[accountId] ?? "",
				accountId,
				rules,
			});
			for (const text of result.readded) readded.push({ where: `account ${accountId}`, text });
			const { description: _unposted, ...postedSettings } = settings;
			out[accountId] = {
				...raw,
				content: result.caption,
				hashtags: hashtagListToString(result.hashtags),
				...(typeof settings.title === "string"
					? { settings: { ...postedSettings, title: result.title } }
					: "description" in settings
						? { settings: postedSettings }
						: {}),
			};
		}
		next.per_account = out;
	}
	if (meta.platform_settings && typeof meta.platform_settings === "object" && !Array.isArray(meta.platform_settings)) {
		next.platform_settings = withoutUnpostedDescriptions(meta.platform_settings as Record<string, unknown>);
	}
	return { meta: next, readded };
}

/**
 * platform_settings without the per-platform `description` copies. GHL never
 * reads one (buildGhlPayloadForAccount posts the caption as the body), so a
 * copy there is only the description's rule text shown a second time.
 */
export function withoutUnpostedDescriptions(settings: Record<string, unknown>): Record<string, unknown> {
	const out: Record<string, unknown> = {};
	for (const [platform, value] of Object.entries(settings)) {
		if (value && typeof value === "object" && !Array.isArray(value) && "description" in value) {
			const { description: _unposted, ...rest } = value as Record<string, unknown>;
			out[platform] = rest;
		} else {
			out[platform] = value;
		}
	}
	return out;
}

/** One sentence for a tool result / toast. Empty when nothing was put back. */
export function readdedNote(readded: ReadonlyArray<{ where?: string; text: string } | string>): string {
	const texts = [...new Set(readded.map((r) => (typeof r === "string" ? r : r.text)))];
	if (texts.length === 0) return "";
	const quoted = texts.map((t) => `"${t.length > 60 ? `${t.slice(0, 57)}…` : t}"`).join(", ");
	return `Required text was missing and has been added back: ${quoted}. Edit the pipeline's required-text rules to change it.`;
}
