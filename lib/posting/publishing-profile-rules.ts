/**
 * publishing-profile-rules.ts — one home for a pipeline's required text.
 *
 * Required text lives in generation_settings.requiredText.rules: that is what
 * generation, review saves and posting read (lib/clip/copy-context.ts
 * pipelineRulesFromSettings).
 *
 * The pipeline drawer edits those rules inside its publishing-profile cards
 * (each card's `textRules`), and it used to store them there as well, so a
 * pipeline held every line twice (Sparkl, QA 2026-11-09). Now:
 *   - stored publishingProfiles[].textRules is always empty;
 *   - the drawer fills its cards from requiredText.rules when it loads
 *     (attachRulesToProfiles), and writes requiredText.rules when it saves;
 *   - profile textRules written by an old tab or an MCP call are folded into
 *     requiredText.rules once (foldProfileTextRules); a line already there is
 *     dropped, not added a second time.
 *
 * Pure: no browser or server imports.
 */

import type { RequiredTextRule } from "@/lib/posting/required-text-rules";

/** The rule shape a publishing-profile card holds (scope comes from the card). */
export interface ProfileTextRuleLike {
	id?: string;
	field?: string;
	mode?: "merge" | "replace" | string;
	position?: "prepend" | "append" | string;
	text?: string;
	sources?: unknown;
}

export interface ProfileLike {
	id?: string;
	scope?: "account" | "platform" | "all" | string;
	accountId?: string;
	accountName?: string;
	platform?: string;
	textRules?: unknown;
}

function textKey(text: string): string {
	return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function scopeKeyOfRule(rule: Pick<RequiredTextRule, "scopeMode" | "platform" | "accountId">): string {
	if (rule.scopeMode === "account") return `account:${rule.accountId ?? ""}`;
	return rule.platform && rule.platform !== "all" ? `platform:${rule.platform}` : "all";
}

function scopeKeyOfProfile(profile: ProfileLike): string {
	if (profile.scope === "account") return `account:${profile.accountId ?? ""}`;
	if (profile.scope === "platform" && profile.platform && profile.platform !== "all") return `platform:${profile.platform}`;
	return "all";
}

/** Same field, same scope, same text (case/whitespace-insensitive): the same line. */
export function sameRuleLine(
	a: Pick<RequiredTextRule, "scopeMode" | "platform" | "accountId" | "field" | "text">,
	b: Pick<RequiredTextRule, "scopeMode" | "platform" | "accountId" | "field" | "text">,
): boolean {
	return a.field === b.field && scopeKeyOfRule(a) === scopeKeyOfRule(b) && textKey(a.text) === textKey(b.text);
}

function profileRuleList(profile: ProfileLike): ProfileTextRuleLike[] {
	return Array.isArray(profile.textRules)
		? (profile.textRules as unknown[]).filter((r): r is ProfileTextRuleLike => !!r && typeof r === "object")
		: [];
}

/** Every profile card's textRules as RequiredTextRule[] (the card supplies the scope). */
export function profileTextRulesToRequired(profiles: readonly ProfileLike[]): RequiredTextRule[] {
	const out: RequiredTextRule[] = [];
	let n = 0;
	for (const profile of profiles) {
		if (!profile || typeof profile !== "object") continue;
		for (const tr of profileRuleList(profile)) {
			const text = typeof tr.text === "string" ? tr.text : "";
			const field = typeof tr.field === "string" ? tr.field : "";
			if (!text.trim() || !field) continue;
			const account = profile.scope === "account";
			out.push({
				id: typeof tr.id === "string" && tr.id ? tr.id : `profile_rule_${n}`,
				scopeMode: account ? "account" : "platform",
				platform: profile.scope === "platform" && profile.platform ? profile.platform : "all",
				...(account && profile.accountId ? { accountId: profile.accountId } : {}),
				field,
				mode: tr.mode === "replace" ? "replace" : "merge",
				position: tr.position === "prepend" ? "prepend" : "append",
				text,
			});
			n++;
		}
	}
	return out;
}

/** Profiles with no stored textRules (the rules live in requiredText.rules). */
export function stripProfileTextRules<T extends ProfileLike>(profiles: readonly T[]): T[] {
	return profiles.map((p) => (p && typeof p === "object" ? { ...p, textRules: [] } : p));
}

/**
 * Fold profile textRules into requiredText.rules. A line already in
 * `requiredRules` (same field, scope and text) is dropped: the stored rule
 * wins. Returns the merged rules, the profiles with empty
 * textRules, and what moved / was dropped.
 */
export function foldProfileTextRules<T extends ProfileLike>(
	requiredRules: readonly RequiredTextRule[],
	profiles: readonly T[],
): { rules: RequiredTextRule[]; profiles: T[]; moved: RequiredTextRule[]; duplicates: RequiredTextRule[] } {
	const rules = [...requiredRules];
	const moved: RequiredTextRule[] = [];
	const duplicates: RequiredTextRule[] = [];
	const ids = new Set(rules.map((r) => r.id));
	for (const rule of profileTextRulesToRequired(profiles)) {
		if (rules.some((r) => sameRuleLine(r, rule))) {
			duplicates.push(rule);
			continue;
		}
		const id = ids.has(rule.id) ? `${rule.id}_p${rules.length}` : rule.id;
		ids.add(id);
		const next = { ...rule, id };
		rules.push(next);
		moved.push(next);
	}
	return { rules, profiles: stripProfileTextRules(profiles), moved, duplicates };
}

/**
 * Fill each profile card's textRules from requiredText.rules (for the drawer).
 * Stored profile textRules are replaced, not added to. A rule whose scope has
 * no card gets a new card from `makeProfile`. When `requiredRules` is empty the
 * stored profile textRules are kept (an old pipeline that only had them there;
 * the next save moves them into requiredText.rules).
 */
export function attachRulesToProfiles<T extends ProfileLike>(
	profiles: readonly T[],
	requiredRules: readonly RequiredTextRule[] | null | undefined,
	makeProfile: (scope: { scope: "account" | "platform" | "all"; accountId?: string; platform?: string }) => T,
): T[] {
	// A rule saved for old campaign clips (sources: { campaignIds }) follows nothing now.
	const rules = Array.isArray(requiredRules)
		? requiredRules.filter((r) => {
				if (!r || typeof r.text !== "string" || !r.text.trim()) return false;
				const sources = (r as { sources?: unknown }).sources;
				return !(sources && typeof sources === "object");
			})
		: [];
	if (rules.length === 0) return [...profiles];
	const out: T[] = profiles.map((p) => ({ ...p, textRules: [] as ProfileTextRuleLike[] }));
	for (const rule of rules) {
		const key = scopeKeyOfRule(rule);
		let card = out.find((p) => scopeKeyOfProfile(p) === key);
		if (!card) {
			card =
				rule.scopeMode === "account" && rule.accountId
					? makeProfile({ scope: "account", accountId: rule.accountId, platform: rule.platform !== "all" ? rule.platform : undefined })
					: rule.platform && rule.platform !== "all"
						? makeProfile({ scope: "platform", platform: rule.platform })
						: makeProfile({ scope: "all" });
			card = { ...card, textRules: [] as ProfileTextRuleLike[] };
			out.push(card);
		}
		(card.textRules as ProfileTextRuleLike[]).push({
			id: rule.id,
			field: rule.field,
			mode: rule.mode ?? "merge",
			position: rule.position,
			text: rule.text,
		});
	}
	return out;
}
