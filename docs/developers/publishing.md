# Publishing

- **Seam:** social publishers
- **Defining file:** `lib/posting/publishers.ts`
- **What plugs in:** A `Publisher`: one vendor's way to put a post on an account. The contract is `lib/posting/types.ts`
- **Who can add one today:** A site's code only: a folder under `integrations/` in the repository. A site's settings, a data pack or an editor plugin cannot add one. **Publishers are added in the codebase, not at run time**

There are three publishers: HighLevel (`integrations/highlevel/publisher.ts`), Upload-Post (`integrations/upload-post/publisher.ts`) and the webhook publisher (`integrations/webhook-publisher/publisher.ts`).

Core owns the records and the rules: the accounts, the one post history, a person's own key, plan limits, the queue's status flow, and never sending again after no answer. A publisher owns everything that knows the vendor. It reports what happened and never writes a table.

To add a publisher you need your own copy of the code and your own site: see [Run your own site](/developers/run-your-own-site). If all you need is to send posts somewhere else, the webhook publisher below needs no code.

## Functions and types

The contract (`lib/posting/types.ts`):

```ts
export interface Publisher {
	id: string;
	label: string;
	signupUrl(env?: Record<string, string | undefined>): string | null;
	signupCoupon?(env?: Record<string, string | undefined>): boolean;
	levels(env?: Record<string, string | undefined>): { hosted: boolean; own: boolean };
	platforms: readonly PlatformSupport[];
	supportsPlatform?(platform: string, kind?: PostKind): boolean;
	scheduling: PublisherScheduling;
	reportsStatus: boolean;
	idempotent: boolean;
	mediaFetchedAt: "accept" | "publish";
	hosted?: {
		enabled(env?: Record<string, string | undefined>): boolean;
		endedMessage: string;
	};
	legacyAccountIdColumn?: boolean;
	connect?: PublisherConnect;
	guide?: PublisherGuide;
	summarizePost?(payload: unknown): string;

	connectMethods(ctx: PublisherContext): Promise<ConnectMethod[]>;
	publish(req: PublishRequest, ctx: PublisherContext): Promise<PublishOutcome>;
	reschedule?(receipt: Receipt, scheduledFor: string, ctx: PublisherContext): Promise<PublishOutcome>;
	cancel(receipt: Receipt, ctx: PublisherContext): Promise<CancelResult>;
	status?(receipt: Receipt, ctx: PublisherContext): Promise<PublishOutcome>;
}
```

The list and its lookups (`lib/posting/publishers.ts`):

```ts
export const ALL_PUBLISHERS: readonly Publisher[] = [highLevelPublisher, uploadPostPublisher, webhookPublisher];

export function activePublishers(
	env: Record<string, string | undefined> = process.env,
	all: readonly Publisher[] = ALL_PUBLISHERS,
): Publisher[]
export function publisherFor(
	publisherId: string | null | undefined,
	env: Record<string, string | undefined> = process.env,
	all: readonly Publisher[] = ALL_PUBLISHERS,
): Publisher | null
export function knownPublisher(publisherId: string | null | undefined, all: readonly Publisher[] = ALL_PUBLISHERS): Publisher | null
export function publisherLabel(publisherId: string | null | undefined, all: readonly Publisher[] = ALL_PUBLISHERS): string
export function describePublishers(
	ctx: PublisherContext,
	env: Record<string, string | undefined> = process.env,
	all: readonly Publisher[] = ALL_PUBLISHERS,
): Promise<PublisherInfo[]>
export function canPostTo(
	connection: { publisher?: string | null; platform?: string | null },
	kind?: PostKind,
	env: Record<string, string | undefined> = process.env,
	all: readonly Publisher[] = ALL_PUBLISHERS,
): boolean
```

`publisherFor` is the publisher an account's row names, when it is present on this install; it is what core posts through. `knownPublisher` answers whether or not the install lists it, for reading what a publisher declares about rows and receipts it already has, never for posting.

## Id rules

A publisher's `id` is its folder name under `integrations/`, and it is the value stored in `user_social_connections.publisher`. A row with no publisher value is from before the column and reads as `LEGACY_DEFAULT_PUBLISHER`.

`SOCIAL_PUBLISHERS` (a comma list of ids, or `none`) narrows the publishers on an install. An account whose publisher is not present is listed as unavailable and refuses to post; it is never posted another way.

## Add one

1. `integrations/<id>/publisher.ts` exports a `Publisher` whose `id` is the folder name. A pure `map.ts` beside it turns a resolved post into the vendor's fields and reads its answers.
2. Add one line to `ALL_PUBLISHERS`.
3. Where people bring their own vendor account, the publisher declares `connect` (a `PublisherConnect` whose `publisher` is the same id). There is no second list: `lib/posting/connections.ts` reads `connect` off this one. Core stores the credential encrypted and hands it back through `ctx.credentials()`.
4. Add its manifest (`kind: "publishing"`) to `INTEGRATIONS` in `integrations/index.ts`.
5. A timeout is `{ state: "unknown" }`, never a failure: core does not send again.
6. Add cases with recorded answers to a test of its own, and run the fake-publisher rules in `test/posting-queue.test.ts`.

`integrations/AGENTS.md` ("A publisher") has the same steps with the folder's layout.

## Keep in step

- `.env.example`, where `SOCIAL_PUBLISHERS` is described.
- The descriptions that give service names as examples: `lib/mcp/tools/accounts.ts` and `ListedPostingAccount` in `lib/posting/accounts.ts`. Words only; nothing reads them.

Do not branch on a publisher's id at a call site (`publisher.id === "highlevel"`). Add a field to `Publisher`, declare it in the plugin, and read it through `publisherFor` or `knownPublisher`. The one id core names is `LEGACY_DEFAULT_PUBLISHER`, and `test/posting-capabilities.test.ts` fails on any other in the files it lists.

## The webhook publisher

The webhook publisher is one of the three publishers, not a seam of its own. It is the way to reach a service that has no publisher without writing one: it sends each post to an https address of the person's own as signed JSON, for Zapier, Make, n8n, a vendor's shim or a script.

- A person adds it in Settings → Keys, under Webhook: an **address** (https, on the public internet) and a **signing secret** they make up. Both are stored encrypted. One account then appears on the platform `webhook`.
- `publish` sends the resolved post and reads a 2xx as the receipt. Nothing is reported afterwards and nothing can be taken back.
- **It posts now only.** A webhook cannot hold a post until a time, and core does not yet fire such posts itself, so it declares `scheduling.supported: false` and a later time is refused.
- It needs nothing set up on the install. A `SOCIAL_PUBLISHERS` list without `webhook-publisher` removes it.

`integrations/webhook-publisher/README.md` has the request's shape and how to check its signature.

## Whether an account can be scheduled

`publisherSchedules` (`lib/posting/types.ts`) reads `scheduling.supported`. It reaches every reader as one flag:

- `GET /api/social-connections` sends `can_schedule` on each account, the `social_accounts_list` tool returns the same, and `GET /api/posting/connections` sends `canSchedule` per publisher.
- The review card (`app/(workspace)/workspace/media/components/review-card.tsx`) and the chat's publish card (`packages/actioneditor-editor/tour/PublishCard.tsx`) turn their schedule controls off, and say why, while a selected account has the flag false (`lib/posting/can-schedule.ts`). Settings marks such a publisher as posting now only.
- The server refuses before the queue row is written: `PATCH /api/pipeline-queue` answers 409 with `code: "cannot_schedule"`, and `queue_schedule` fails with the same sentence (`lib/posting/schedule-check.ts`). A time inside the publisher's lead time is a post now and is not refused.

## Not pluggable yet

- A publisher cannot be added at run time, by a setting, a pack or an editor plugin.
- A publisher with `scheduling.supported: false` posts now only: core refuses a later time and does not fire such posts itself.
- The Upcoming list does not turn its time control off for such an account; it shows the server's refusal. Posts that are given a time without a person choosing one (Auto post on approve, `queue_auto_schedule`, the posting agent) are refused per account when they are sent, not before.

## Tests

`test/posting-capabilities.test.ts` (what each publisher declares, the connects against the list, no id in core), `test/posting-queue.test.ts` (the rules, with a fake publisher), `test/posting-webhook.test.ts`, `test/posting-can-schedule.test.ts` (the flag, the refusal), `test/posting-upload-post.test.ts`, `test/integrations-manifest.test.ts`.
