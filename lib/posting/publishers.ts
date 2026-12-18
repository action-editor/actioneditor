/**
 * PLUGGABLE SEAM: social publishers (index: docs/PLUGGABLE-SEAMS.md)
 *
 * Every social publisher the app has: the list
 * (`ALL_PUBLISHERS`) and the lookups core posts through. The contract is
 * ./types.ts (`Publisher`).
 *
 * What plugs in: a `Publisher`, one vendor's way to put a post on an account.
 * Built-in code only: a folder under integrations/ in this repository. A
 * site's settings, a data pack or an editor plugin cannot add one.
 *
 * To add one (integrations/AGENTS.md, "A publisher"):
 * 1. integrations/<id>/publisher.ts exports a `Publisher` whose `id` is the
 *    folder name: the value stored in user_social_connections.publisher.
 * 2. One line in `ALL_PUBLISHERS` below.
 * 3. Where people bring their own vendor account, the publisher declares
 *    `connect` (a `PublisherConnect` whose `publisher` is the same id). There
 *    is no second list: ./connections.ts reads `connect` off this one.
 * 4. Its manifest (`kind: "publishing"`) in INTEGRATIONS (integrations/index.ts).
 *
 * Keep in step:
 * - .env.example, where SOCIAL_PUBLISHERS is described.
 * - Who reads `publisherSchedules`: ./accounts.ts (`canSchedule`),
 *   ./schedule-check.ts (the refusal), ./queue.ts and ./direct.ts (at send),
 *   and the pages through lib/posting/can-schedule.ts.
 * - The descriptions that give service names as examples ("HighLevel,
 *   Upload-Post"): lib/mcp/tools/accounts.ts and ListedPostingAccount in
 *   ./accounts.ts. Words only; nothing reads them.
 *
 * Do not: branch on a publisher's id at a call site (`publisher.id ===
 * "highlevel"`). Add a field to `Publisher` in ./types.ts, declare it in the
 * plugin, and read it through `publisherFor` / `knownPublisher`. The one id
 * core names is LEGACY_DEFAULT_PUBLISHER (./types.ts), and
 * test/posting-capabilities.test.ts fails on any other in the files it lists.
 *
 * Not pluggable yet:
 * - A publisher with `scheduling.supported: false` posts now only: core
 *   refuses a later time (./queue.ts, ./direct.ts) and does not fire such
 *   posts itself (plan D6, not built).
 * - `canSchedule` (`can_schedule` on an account) turns the schedule controls
 *   off in the review card and the chat's publish card, and
 *   ./schedule-check.ts refuses the write. The Upcoming list only shows
 *   that refusal, and a post given a time without a person (Auto post on
 *   approve, queue_auto_schedule) is refused when it is sent.
 *
 * Tests: test/posting-can-schedule.test.ts (the flag and the refusal),
 * test/posting-capabilities.test.ts (what each publisher declares, the
 * connects against this list, no id in core), test/posting-queue.test.ts (the
 * rules, with a fake publisher), test/posting-webhook.test.ts,
 * test/posting-upload-post.test.ts, test/integrations-manifest.test.ts.
 *
 * SOCIAL_PUBLISHERS (a comma list of ids, or `none`) narrows them, as
 * STORAGE_PROVIDERS and MARKETING_PROVIDERS do. An account whose publisher is
 * not present here is listed as unavailable and refuses to post; it is never
 * posted another way.
 *
 * Server only: it imports the plugins. Client code reads lib/posting/types.ts.
 */

import { highLevelPublisher } from "@/integrations/highlevel";
import { uploadPostPublisher } from "@/integrations/upload-post";
import { webhookPublisher } from "@/integrations/webhook-publisher";
import {
	LEGACY_DEFAULT_PUBLISHER,
	normalizePlatform,
	type PostKind,
	type Publisher,
	type PublisherContext,
	type PublisherInfo,
	publisherSchedules,
	publisherSupports,
} from "./types";

export const ALL_PUBLISHERS: readonly Publisher[] = [highLevelPublisher, uploadPostPublisher, webhookPublisher];

/** Pure: the publishers present on this install. */
export function activePublishers(
	env: Record<string, string | undefined> = process.env,
	all: readonly Publisher[] = ALL_PUBLISHERS,
): Publisher[] {
	const listed = env.SOCIAL_PUBLISHERS?.trim().toLowerCase();
	if (!listed) return [...all];
	if (listed === "none") return [];
	const allowed = new Set(
		listed
			.split(",")
			.map((s) => s.trim())
			.filter(Boolean),
	);
	return all.filter((p) => allowed.has(p.id));
}

/** The publisher an account's row names, when it is present here. */
export function publisherFor(
	publisherId: string | null | undefined,
	env: Record<string, string | undefined> = process.env,
	all: readonly Publisher[] = ALL_PUBLISHERS,
): Publisher | null {
	// A row with no publisher value is from before the column: see LEGACY_DEFAULT_PUBLISHER.
	const id = (publisherId || LEGACY_DEFAULT_PUBLISHER).trim().toLowerCase();
	return activePublishers(env, all).find((p) => p.id === id) ?? null;
}

/**
 * The publisher an id names, whether or not SOCIAL_PUBLISHERS lists it here:
 * for reading what it declares about rows and receipts it already has (a
 * label, a payload's summary), never for posting.
 */
export function knownPublisher(publisherId: string | null | undefined, all: readonly Publisher[] = ALL_PUBLISHERS): Publisher | null {
	const id = (publisherId || LEGACY_DEFAULT_PUBLISHER).trim().toLowerCase();
	return all.find((p) => p.id === id) ?? null;
}

/** A publisher's name for a badge; the id itself when nothing here knows it. */
export function publisherLabel(publisherId: string | null | undefined, all: readonly Publisher[] = ALL_PUBLISHERS): string {
	return knownPublisher(publisherId, all)?.label ?? (publisherId || LEGACY_DEFAULT_PUBLISHER);
}

/**
 * The line the post history shows for a receipt's stored payload. A payload
 * with a `summary` says it itself; otherwise the publisher that stored it
 * reads its own shape (`summarizePost`). With no publisher named, each is asked.
 */
export function summarizePostPayload(
	payload: unknown,
	publisherId?: string | null,
	all: readonly Publisher[] = ALL_PUBLISHERS,
): string {
	if (!payload || typeof payload !== "object") return "";
	const said = (payload as { summary?: unknown }).summary;
	if (typeof said === "string") return said;
	const ask = publisherId ? [knownPublisher(publisherId, all)] : all;
	for (const p of ask) {
		const line = p?.summarizePost?.(payload);
		if (line) return line;
	}
	return "";
}

/** What Settings is told about one publisher: what it declares, with nothing secret and no functions. */
export async function describePublisher(
	p: Publisher,
	ctx: PublisherContext,
	env: Record<string, string | undefined> = process.env,
): Promise<PublisherInfo> {
	const own = p.connect?.ownAccount;
	return {
		id: p.id,
		label: p.label,
		signupUrl: p.guide?.signupUrl ?? p.signupUrl(env),
		signupCoupon: p.signupCoupon?.(env) ?? false,
		methods: await p.connectMethods(ctx),
		platforms: p.platforms.map((s) => s.platform),
		guide: p.guide ?? null,
		credentialFields: [...(p.connect?.credentialFields ?? [])],
		emptyText: p.connect?.emptyText ?? null,
		emptyTextKey: p.connect?.messageKeys?.emptyText ?? null,
		ownAccount: own
			? {
					label: own.label,
					startUrl: own.start(ctx).url,
					importAccounts: own.importAccounts ?? null,
					messageKeys: own.messageKeys ?? {},
				}
			: null,
		canAddAccounts: !!p.connect?.connectUrl,
		canSchedule: publisherSchedules(p),
	};
}

/** Every publisher present here, as Settings lists them (GET /api/posting/connections). */
export function describePublishers(
	ctx: PublisherContext,
	env: Record<string, string | undefined> = process.env,
	all: readonly Publisher[] = ALL_PUBLISHERS,
): Promise<PublisherInfo[]> {
	return Promise.all(activePublishers(env, all).map((p) => describePublisher(p, ctx, env)));
}

/** Whether an account can be posted to here: its publisher is present and takes its platform. */
export function canPostTo(
	connection: { publisher?: string | null; platform?: string | null },
	kind?: PostKind,
	env: Record<string, string | undefined> = process.env,
	all: readonly Publisher[] = ALL_PUBLISHERS,
): boolean {
	const publisher = publisherFor(connection.publisher, env, all);
	return !!publisher && publisherSupports(publisher, normalizePlatform(connection.platform), kind);
}
