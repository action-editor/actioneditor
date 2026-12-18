/**
 * Auto-post destinations are only accounts with `post: true`.
 * Social copy is written for accounts unless `generate` is explicitly false.
 * All / platform profiles set text and publish rules — they never expand
 * to every connected account.
 */

export interface PublishingPostTarget {
	scope: "account" | "platform" | "all";
	accountId?: string;
	platform?: string;
	/** Account cards only. When true, unattended posting may send to this account. */
	post?: boolean;
	/**
	 * Account cards only. When false, skip this account for social copy.
	 * Unset means generate (adding an account card is for captions).
	 */
	generate?: boolean;
}

export interface ConnectedAccount {
	id: string;
	platform?: string;
}

export function accountGeneratesCopy(entry: PublishingPostTarget): boolean {
	return entry.scope === "account" && !!entry.accountId && entry.generate !== false;
}

export function accountAutoPosts(entry: PublishingPostTarget): boolean {
	return entry.scope === "account" && !!entry.accountId && entry.post === true;
}

export function accountIdsFromPublishingProfiles(
	entries: PublishingPostTarget[],
	_accounts: ConnectedAccount[] = [],
): string[] {
	const ids = new Set<string>();
	for (const e of entries) {
		if (accountAutoPosts(e) && e.accountId) ids.add(e.accountId);
	}
	return [...ids];
}

/** Account ids that should receive generated captions / title variants. */
export function accountIdsForSocialCopy(
	entries: PublishingPostTarget[],
): string[] {
	const ids = new Set<string>();
	for (const e of entries) {
		if (accountGeneratesCopy(e) && e.accountId) ids.add(e.accountId);
	}
	return [...ids];
}

/** Collapsed Publish header: copy vs auto-post, and never claim posting in review. */
export function publishingAccountsHeader(opts: {
	entries: PublishingPostTarget[];
	leaveInReview: boolean;
}): string {
	const copyCount = accountIdsForSocialCopy(opts.entries).length;
	const postCount = accountIdsFromPublishingProfiles(opts.entries).length;
	const copy =
		copyCount === 1 ? "1 account copy" : `${copyCount} accounts copy`;
	if (opts.leaveInReview) return `${copy} · leave in review`;
	const post =
		postCount === 1 ? "1 auto-post" : `${postCount} auto-post`;
	return `${copy} · ${post}`;
}
