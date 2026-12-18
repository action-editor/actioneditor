/**
 * Whether a post can be given a later time on the accounts picked for it.
 * A publisher that only posts now (`scheduling.supported: false`,
 * `publisherSchedules`) is refused before the queue row is written, so a
 * person or an agent is told at once and nothing is left half scheduled.
 * ./queue.ts and ./direct.ts still refuse per account when a post is sent.
 *
 * Reads what the account's publisher declares (./publishers.ts); names no
 * publisher. Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { loadPostingAccounts, type PostingAccount } from "./accounts";
import { ALL_PUBLISHERS, publisherFor } from "./publishers";
import { insideLeadTime } from "./queue";
import { type Publisher, publisherSchedules } from "./types";

export interface CannotSchedule {
	accountId: string;
	/** The account's name, or its platform when it has none. */
	name: string;
	/** The publisher's label. */
	source: string;
}

interface CheckOptions {
	env?: Record<string, string | undefined>;
	publishers?: readonly Publisher[];
	now?: number;
}

/**
 * Pure: the accounts whose publisher cannot take `scheduledFor`. A time
 * inside the publisher's lead time is a post now, as ./queue.ts reads it, and
 * is never refused. An account whose publisher is not present here is left to
 * the checks that already answer for it (`postingAbility`).
 */
export function accountsThatCannotSchedule(
	accounts: ReadonlyArray<Pick<PostingAccount, "connectionId" | "publisher" | "platform" | "displayName">>,
	scheduledFor: string | null | undefined,
	opts: CheckOptions = {},
): CannotSchedule[] {
	if (!scheduledFor) return [];
	const out: CannotSchedule[] = [];
	for (const account of accounts) {
		const publisher = publisherFor(account.publisher, opts.env ?? process.env, opts.publishers ?? ALL_PUBLISHERS);
		if (!publisher || publisherSchedules(publisher)) continue;
		if (insideLeadTime(scheduledFor, publisher.scheduling.minLeadMs, opts.now ?? Date.now())) continue;
		out.push({ accountId: account.connectionId, name: account.displayName || account.platform, source: publisher.label });
	}
	return out;
}

/** Pure: the sentence a person or an agent is shown. Null when every account can schedule. */
export function cannotScheduleMessage(refused: readonly CannotSchedule[]): string | null {
	if (refused.length === 0) return null;
	const sources = [...new Set(refused.map((r) => r.source))].join(", ");
	const names = refused.map((r) => r.name).join(", ");
	return `${sources} cannot schedule a post, so this was not scheduled (${names}). Post to ${refused.length === 1 ? "that account" : "those accounts"} now instead, or take ${refused.length === 1 ? "it" : "them"} off this post.`;
}

/**
 * The refusal for scheduling a post of `userId` to `accountIds` at
 * `scheduledFor`, or null when it may be scheduled. A failed read is not a
 * refusal: the send-time check in ./queue.ts still holds.
 */
export async function scheduleRefusal(
	supabase: SupabaseClient,
	userId: string,
	accountIds: readonly string[],
	scheduledFor: string | null | undefined,
	opts: CheckOptions = {},
): Promise<string | null> {
	if (!scheduledFor || accountIds.length === 0) return null;
	const loaded = await loadPostingAccounts(supabase, userId, accountIds);
	if (loaded.error) return null;
	return cannotScheduleMessage(accountsThatCannotSchedule(loaded.accounts, scheduledFor, opts));
}
