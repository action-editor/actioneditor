/**
 * The publisher contract: what core asks of anything that can put a post on a
 * social account.
 *
 * Core (lib/posting) owns the records and the rules: accounts
 * (user_social_connections), the post history (publish_receipts), plan limits,
 * required text, avatar uniqueness, holds and the queue's status flow. A
 * publisher is a plugin in integrations/<id>/ that knows one vendor: its API,
 * its connect flow and how a resolved post maps to its payload. It reports
 * what happened and never writes core's tables.
 *
 * The contract of the "social publishers" seam; the list and the steps to add
 * a publisher are in ./publishers.ts. What differs between vendors is a field
 * of `Publisher` here that core reads (`scheduling`, `hosted`,
 * `legacyAccountIdColumn`, `connect`, `guide`), never a test of a publisher's
 * id. A field added to `Publisher` that Settings should see is also added to
 * `PublisherInfo` below and filled in `describePublisher` (./publishers.ts).
 *
 * Types only and browser-safe, as lib/storage/providers/types.ts is.
 */

export type FetchLike = typeof fetch;

/**
 * The publisher of a row that names none. Rows written before the publisher
 * columns existed are HighLevel's, and the columns' database default is
 * 'highlevel', so
 * an empty value means this one publisher and no other. It is the only place
 * core names a publisher: everything else reads what a publisher declares.
 */
export const LEGACY_DEFAULT_PUBLISHER = "highlevel";

/** `publisher` of an account no service holds, so nothing can post to it: one the person typed in (lib/social/typed-accounts.ts), or proved with a code. */
export const NO_PUBLISHER = "none";

/** Pure: the publisher id a row's `publisher` value means. */
export function publisherIdOf(value: string | null | undefined): string {
	return value || LEGACY_DEFAULT_PUBLISHER;
}

export type PostMediaKind = "video" | "image";

export interface PostMedia {
	url: string;
	/** A full MIME type ("video/mp4"), guessed from the address when nothing better is known. */
	mime: string;
	kind: PostMediaKind;
}

/**
 * What to say on one account, with every rule already applied: the reviewer's
 * per-account override, the account variant, the platform copy, required text
 * and the title fallbacks. Vendor-neutral: a publisher maps it, never rewrites it.
 */
export interface ResolvedPost {
	platform: string;
	/** The body as posted: the text with the hashtag line appended. */
	caption: string;
	/** The body before the hashtag line, for vendors with a separate tags field. */
	text: string;
	/** One "#tag" token each. */
	hashtags: string[];
	/** Never empty: the configured or generated title, the clip title, or the caption's first line. */
	title: string;
	media: PostMedia[];
	/** This account's platform settings (social_meta.platform_settings[platform] merged with its override). */
	options: Record<string, unknown>;
	/** True when the media was made by AI generation, for vendors that can flag it. */
	aiGenerated?: boolean;
}

export type PostKind = "video" | "image" | "carousel" | "text" | "story";

export interface PlatformSupport {
	/** A platform id as stored on user_social_connections.platform. */
	platform: string;
	kinds: PostKind[];
	captionMax?: number;
	titleMax?: number;
	/** Posts per account per 24 hours, when the vendor has a cap. */
	dailyCap?: number;
	/** It can flag a post as AI-made. */
	aiDisclosure?: boolean;
	/** Instagram: it can post a reel as a trial reel (./trial-reels.ts). */
	trialReels?: boolean;
}

export interface PublisherScheduling {
	/** The vendor fires the post at the time. False: core has to (plan D6). */
	native: boolean;
	/**
	 * False: a post cannot be scheduled through this publisher at all, only
	 * posted now. Core refuses a later time instead of sending it early. A
	 * publisher with `native: false` declares this until core fires such posts
	 * itself (plan D6, not built). Absent means true.
	 */
	supported?: boolean;
	/** A time nearer than this is posted now. HighLevel: five minutes. */
	minLeadMs: number;
	/** A scheduled post's time can be changed in place. */
	edit: boolean;
	/** No edits or cancels this close to the time. */
	editLockMs?: number;
	cancel: boolean;
}

/** How a connection is held: on this install's workspace at the vendor, or in the person's own vendor account. */
export type Hosting = "hosted" | "own";

export type ConnectMethodId = "hosted" | "own-account" | "own-key";

export interface ConnectMethod {
	id: ConnectMethodId;
	/** False when this install lacks what the method needs. */
	available: boolean;
	/** Why not, as a message key under socialAccounts.unavailable. */
	why?: string;
}

/** An account as the vendor lists it, for core to upsert into user_social_connections. */
export interface ExternalAccount {
	platform: string;
	/** The vendor's id for the account; a handle where the vendor addresses by profile and platform. */
	externalAccountId: string;
	/** The vendor's workspace it sits in: a HighLevel location, an Upload-Post profile. */
	externalWorkspaceId: string | null;
	displayName: string | null;
	avatarUrl?: string | null;
	profileUrl?: string | null;
	/** The platform's own id for the profile, when the vendor gives one: what tells two connections of one profile apart. */
	originId?: string | null;
	needsReconnect?: boolean;
}

/** The account a post goes to, as core stored it. */
export interface PublishAccount {
	/** user_social_connections.id */
	connectionId: string;
	platform: string;
	externalAccountId: string;
	externalWorkspaceId: string | null;
	originId: string | null;
	hosting: Hosting;
	/**
	 * Who the account belongs to (user_social_connections.user_id). Not the
	 * poster when the account was shared with them: the post then goes through
	 * the owner's key or HighLevel link (owner's decision, 2026-12-01).
	 */
	ownerUserId?: string | null;
}

export interface PublishRequest {
	/** Stable for one intent to put this post on this account. */
	idempotencyKey: string;
	account: PublishAccount;
	post: ResolvedPost;
	/** Null: now. A time inside the publisher's minLeadMs is also sent as now by core. */
	scheduledFor: string | null;
}

export type PublishErrorCode =
	/** The account's sign-in at the vendor no longer works. */
	| "needs_reconnect"
	/** This install, or this person, has not set the publisher up. */
	| "not_configured"
	/** Our plan, or the person's tier at the vendor, does not allow it. */
	| "plan"
	| "rate_limited"
	| "daily_cap"
	| "media_rejected"
	/** The publisher cannot post this kind of thing to this platform. */
	| "unsupported"
	/** The vendor failed or answered in a way we do not understand. */
	| "provider";

export type PublishOutcome =
	| {
			state: "accepted" | "published";
			externalPostId?: string;
			/** The vendor's id for a request still being processed. */
			requestId?: string;
			postUrl?: string;
			/** The vendor's current id for the account, when it differs from the one stored: core keeps it. */
			accountId?: string;
			/** What was sent and what came back, kept on the receipt. Never a credential. */
			payload?: unknown;
			response?: unknown;
	  }
	| { state: "failed"; code: PublishErrorCode; message: string; payload?: unknown; response?: unknown }
	/** No answer (a timeout). Resolved by status(), never by sending again. */
	| { state: "unknown"; requestId?: string; message?: string; payload?: unknown };

/** A row of publish_receipts, as a publisher sees it. */
export interface Receipt {
	id: string;
	userId: string;
	connectionId: string | null;
	publisher: string;
	platform: string | null;
	status: ReceiptStatus;
	scheduledFor: string | null;
	externalPostId: string | null;
	externalRequestId: string | null;
	externalWorkspaceId: string | null;
	externalAccountId: string | null;
	payload: unknown;
}

export type ReceiptStatus = "pending" | "accepted" | "published" | "failed" | "cancelled" | "unknown";

/** A post on a social account, with its numbers. Null is one the service does not give. */
export interface AccountPost {
	/** The platform's id for the post where the service gives it. */
	postId: string;
	url: string;
	text: string;
	postedAt: string | null;
	views: number | null;
	likes: number | null;
	comments: number | null;
	shares: number | null;
	/** How long the video is, where the service says. */
	seconds?: number;
}

export type CancelResult = "cancelled" | "already_gone" | "failed";

/** Who a call is for. The user id always comes from a session or a job row, never a request body. */
export interface PublisherContext {
	userId: string;
	fetch?: FetchLike;
	/** Scratch space for one batch of calls (one queue item's accounts), so a publisher looks a workspace up once. */
	cache?: Map<string, unknown>;
	/**
	 * The person's own credential at the vendor for an account (a
	 * user_social_connections id), as the plugin's connect stored it. Core
	 * decrypts it; null when the account has none or it cannot be read.
	 */
	credentials?(connectionId: string | null): Promise<unknown | null>;
}

/** A person's own account at a vendor, for core to store (publisher_connections). The plugin never writes the table. */
export interface NewPublisherConnection {
	/** The vendor's id for the account the key belongs to: connecting it again replaces the row. */
	accountId: string;
	displayName: string;
	method: "own-key" | "own-account";
	/** Encrypted by core before it is stored. */
	stored: unknown;
	/** Nothing secret: a plan name, the vendor profile new accounts are connected under. */
	meta?: Record<string, unknown>;
}

export type PublisherConnectErrorCode = "invalid" | "not_configured" | "plan" | "provider";

export class PublisherConnectError extends Error {
	constructor(
		public code: PublisherConnectErrorCode,
		message: string,
		public status = code === "invalid" ? 400 : code === "plan" ? 402 : code === "not_configured" ? 503 : 502,
	) {
		super(message);
		this.name = "PublisherConnectError";
	}
}

/**
 * One thing a person types to connect (most vendors: one key; a webhook: an
 * address and a signing secret). The shape of ProviderCredentialField
 * (integrations/define.ts), with a line of help.
 */
export interface PublisherCredentialField {
	/** The name `fromInput` reads it by. */
	key: string;
	/** English. Settings shows `messageKeys.label` when the language has it, this otherwise. */
	label: string;
	/** True: typed into a password box. Every field is stored encrypted and never shown again. */
	secret: boolean;
	placeholder?: string;
	help?: string;
	/** Message keys under accountSettings.posting (given `{service}`), for fields core already has words for. */
	messageKeys?: { label?: string; help?: string };
}

/** Why and how to choose this service, for the "Choosing a service" card in Settings. English, with optional message keys. */
export interface PublisherGuide {
	/** Where to open an account. Absent: the publisher's `signupUrl()`. */
	signupUrl?: string | null;
	/** What the service is good for, in a sentence or two. */
	body: string;
	/** The words of the sign-up link. */
	linkLabel: string;
	/** Said after the body when the sign-up link is ours and carries a coupon (`signupCoupon()`). */
	couponNote?: string;
	/** What the person does, in order, when a list reads better than the body alone. */
	steps?: readonly string[];
	/** Message keys under accountSettings.posting. */
	messageKeys?: { body?: string; linkLabel?: string; couponNote?: string };
}

/** A page's answer to opening a vendor page: go there, or show what the vendor sent. */
export type ConnectPageResult = { redirect: string } | { html: string; contentType: string };

/** What a connect link's page sends after the vendor's sign-in window closes. */
export interface ConnectAttachRequest {
	platform: string;
	accountId: string;
	/** The one picked from `ConnectAttachResult.profiles`. */
	selectedOriginId?: string;
	/** The vendor's own list of accounts this sign-in renews, passed back as given. */
	reconnectAccounts?: string[];
}

/** One thing the sign-in can add: a channel, a page, a profile. */
export interface ConnectAttachProfile {
	originId: string;
	name: string;
	avatar: string;
	type: string;
	isConnected: boolean;
}

export type ConnectAttachResult = { attached: { name: string } } | { needsSelection: true; profiles: ConnectAttachProfile[] };

/**
 * "Connect my own account": the person signs in at the vendor instead of
 * typing a key (HighLevel). The sign-in routes and tokens stay where they are;
 * this declares where the flow starts and what core may ask of it.
 */
export interface PublisherOwnAccount {
	/** The words of the button that starts the sign-in. */
	label: string;
	/** Where the sign-in starts: a path on this site, or an https address. */
	start(ctx?: PublisherContext): { url: string };
	/**
	 * Bringing in the social accounts of what was linked: a path on this site
	 * that takes a POST and answers `{ imported?: number }` or
	 * `{ locations: [{ imported }] }` (an empty `locations` means nothing is linked yet).
	 */
	importAccounts?: { label: string; path: string };
	/** Message keys under accountSettings.posting; `imported` is given `{count}`. */
	messageKeys?: { label?: string; importLabel?: string; imported?: string; notLinked?: string };
	/** The vendor workspaces the person linked (HighLevel locations): one connect link each. */
	workspaces?(ctx: PublisherContext, onlyIds?: readonly string[]): Promise<Array<{ id: string; name: string }>>;
	/** The platforms a connect link offers, one button each. Absent: the vendor's own page lists them. */
	connectPlatforms?: readonly string[];
	/** The vendor's page for connecting a social account in one workspace. Throws PublisherConnectError. */
	connectPage?(workspaceId: string, opts: { platform?: string; returnUrl: string }, ctx: PublisherContext): Promise<ConnectPageResult>;
	/**
	 * After the vendor's sign-in for one platform: add what was signed in to
	 * (a channel, a page) to the workspace. `accountId` is what the vendor's
	 * last page told the opener. With several to pick from and no
	 * `selectedOriginId`, answers the list instead. Absent: the sign-in alone
	 * adds the account. Throws PublisherConnectError.
	 */
	attachAccount?(workspaceId: string, opts: ConnectAttachRequest, ctx: PublisherContext): Promise<ConnectAttachResult>;
	/** Copy a workspace's social accounts into core's list; the number imported. */
	importWorkspace?(workspaceId: string, ctx: PublisherContext): Promise<number>;
}

/** How a publisher connects a person's own vendor account. Server only in practice; the type is plain. */
export interface PublisherConnect {
	publisher: string;
	/** What the person types to connect, in order. Empty: nothing is typed (a sign-in only). */
	credentialFields: readonly PublisherCredentialField[];
	/** Said in Settings while nothing is connected. English, with an optional message key. */
	emptyText?: string;
	messageKeys?: { emptyText?: string };
	/** The sign-in flow, when the publisher has one. */
	ownAccount?: PublisherOwnAccount;
	/** A connection from what the person typed (`credentialFields`), checked against the vendor first. */
	fromInput?(input: Record<string, unknown>, ctx: PublisherContext): Promise<NewPublisherConnection>;
	/** The social accounts the vendor account holds now. */
	listAccounts?(stored: unknown, meta: Record<string, unknown>, ctx: PublisherContext): Promise<ExternalAccount[]>;
	/** A page at the vendor where the person connects more social accounts, when it has one. */
	connectUrl?(
		stored: unknown,
		meta: Record<string, unknown>,
		opts: { returnUrl: string; platforms?: string[] },
		ctx: PublisherContext,
	): Promise<{ url: string; meta?: Record<string, unknown> }>;
}

export interface Publisher {
	/** The plugin's folder name; the value stored in user_social_connections.publisher. */
	id: string;
	label: string;
	/** Where a person opens an account with the vendor (the promotional link). */
	signupUrl(env?: Record<string, string | undefined>): string | null;
	/** Whether signupUrl is our own affiliate link carrying a coupon (an install that sets its own link gets no coupon note). */
	signupCoupon?(env?: Record<string, string | undefined>): boolean;
	/** What this install can offer: its own workspace at the vendor, and people's own accounts. */
	levels(env?: Record<string, string | undefined>): { hosted: boolean; own: boolean };
	platforms: readonly PlatformSupport[];
	/** Overrides the `platforms` list where a publisher takes whatever its vendor lists (HighLevel: everything but X). */
	supportsPlatform?(platform: string, kind?: PostKind): boolean;
	scheduling: PublisherScheduling;
	/** False: a scheduled post counts as posted once its time passes. */
	reportsStatus: boolean;
	/** True: the vendor honours our key for a while. The receipt is the guard either way. */
	idempotent: boolean;
	/** When the vendor fetches the media: how long core's media address must live. */
	mediaFetchedAt: "accept" | "publish";
	/**
	 * Declared when this install can hold accounts on its own workspace at the
	 * vendor (HighLevel's shared location). Core refuses a post to a hosted
	 * account while `enabled` is false, with `endedMessage`. Absent: every
	 * account is the person's own.
	 */
	hosted?: {
		enabled(env?: Record<string, string | undefined>): boolean;
		/** What a person is told when a hosted account cannot post. */
		endedMessage: string;
	};
	/**
	 * True when the vendor reissues account ids and its rows also keep the id
	 * in the older `ghl_account_id` column, which older readers use: core
	 * writes a new id to both.
	 */
	legacyAccountIdColumn?: boolean;
	/** How a person connects their own account here: typed keys, a sign-in, or both. */
	connect?: PublisherConnect;
	/** The "Choosing a service" card. Absent: the service is listed without one. */
	guide?: PublisherGuide;
	/** The line the post history shows for a payload this publisher stored on a receipt. */
	summarizePost?(payload: unknown): string;

	connectMethods(ctx: PublisherContext): Promise<ConnectMethod[]>;
	publish(req: PublishRequest, ctx: PublisherContext): Promise<PublishOutcome>;
	/** Move a scheduled post. Absent, or an outcome that is not accepted: core cancels and creates again. */
	reschedule?(receipt: Receipt, scheduledFor: string, ctx: PublisherContext): Promise<PublishOutcome>;
	cancel(receipt: Receipt, ctx: PublisherContext): Promise<CancelResult>;
	status?(receipt: Receipt, ctx: PublisherContext): Promise<PublishOutcome>;
	/** The account's newest published posts with their numbers, at most `limit`. Throws when they cannot be read. Absent: this service gives none. */
	posts?(account: PublishAccount, limit: number, ctx: PublisherContext): Promise<AccountPost[]>;
}

/** Pure: whether a post can be given a later time at this publisher (see PublisherScheduling.supported). */
export function publisherSchedules(publisher: Pick<Publisher, "scheduling">): boolean {
	return publisher.scheduling.supported !== false;
}

/** What Settings is told about a publisher (GET /api/posting/connections). Nothing secret; no functions. */
export interface PublisherInfo {
	id: string;
	label: string;
	signupUrl: string | null;
	signupCoupon: boolean;
	methods: ConnectMethod[];
	platforms: string[];
	guide: PublisherGuide | null;
	credentialFields: PublisherCredentialField[];
	emptyText: string | null;
	emptyTextKey: string | null;
	ownAccount: {
		label: string;
		startUrl: string;
		importAccounts: { label: string; path: string } | null;
		messageKeys: NonNullable<PublisherOwnAccount["messageKeys"]>;
	} | null;
	/** It has a page where more social accounts are connected under a connection. */
	canAddAccounts: boolean;
	/** `publisherSchedules`. False: Settings says it posts now only (components/posting-connections.tsx). */
	canSchedule: boolean;
}

/** Pure: whether a publisher can put this kind of post on this platform. */
export function publisherSupports(
	publisher: Pick<Publisher, "platforms" | "supportsPlatform">,
	platform: string,
	kind?: PostKind,
): boolean {
	const name = normalizePlatform(platform);
	if (publisher.supportsPlatform) return publisher.supportsPlatform(name, kind);
	const support = publisher.platforms.find((p) => p.platform === name);
	if (!support) return false;
	return kind ? support.kinds.includes(kind) : true;
}

/** Pure: one spelling per platform ("twitter" is "x"). */
export function normalizePlatform(platform: string | null | undefined): string {
	const name = (platform ?? "").trim().toLowerCase();
	if (name === "twitter") return "x";
	if (name === "gmb" || name === "google") return "google_business";
	return name;
}
