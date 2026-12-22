/**
 * lib/mcp/tools/accounts.ts — Server-runtime MCP tool for discovering the
 * caller's connected social accounts (user_social_connections).
 *
 * `queue_approve`, `queue_schedule`, and `queue_post_now` all take `accountIds`
 * (user_social_connections ids), and GHL only actually posts when a queue row
 * has selected_account_ids. This tool lets the AI list the connected accounts
 * (so it can ask the user which to post to) and, when none exist, surface the
 * connect link so the user can add one.
 *
 * Mirrors GET /api/social-connections: without a pipelineId it returns the
 * caller's own accounts plus accounts shared with them; with a pipelineId it
 * returns the pipeline OWNER's accounts (posts for a shared pipeline publish
 * through the owner's connections), gated by pipeline viewer access.
 */

import { requireAppOrigin } from "@/lib/site/app-origin";
import { postingAbility } from "@/lib/posting/accounts";
import { hostedPostingEnabled, POSTING_KEYS_PATH } from "@/lib/posting/hosted";
import { publisherIdOf } from "@/lib/posting/types";
import { socialConnectUrl } from "@/lib/posting/connect-token";
import {
	assertPipelineAccess,
	PipelineAccessError,
} from "@/lib/pipeline/access";
import {
	type JsonSchemaNode,
	type McpToolContext,
	type ToolDef,
	McpToolError,
	optString,
} from "../types";

const CONNECTION_COLUMNS =
	"id, user_id, platform, ghl_account_id, display_name, account_type, avatar_url, profile_url, publisher, hosting, status, created_at, updated_at";

/**
 * One list whatever service holds an account (owner, 2026-12-01): the service,
 * whether it can post here and why not. Accounts that cannot post are kept so
 * the agent can say why, but come last. user_id is not returned, nor the
 * HighLevel account id of a row that is not the viewer's.
 *
 * `postingAbility` reads the publisher list (lib/posting/publishers.ts); this
 * file names no publisher. `can_schedule` is the publisher's
 * `scheduling.supported`, as GET /api/social-connections sends it.
 */
function describe(rows: ReadonlyArray<Record<string, unknown>>, viewerId: string) {
	const seen = new Set<string>();
	const out: Array<Record<string, unknown>> = [];
	for (const row of rows) {
		const id = String(row.id);
		if (seen.has(id)) continue;
		seen.add(id);
		const { user_id: owner, ...rest } = row;
		if (owner !== viewerId) delete rest.ghl_account_id;
		const ability = postingAbility({
			publisher: publisherIdOf(row.publisher as string | null),
			platform: (row.platform as string) ?? "",
			hosting: row.hosting === "own" ? "own" : "hosted",
			needsReconnect: row.status === "needs_reconnect",
		});
		out.push({
			...rest,
			publisher: publisherIdOf(row.publisher as string | null),
			source: ability.source,
			can_post: ability.canPost,
			...(ability.reason ? { cannot_post_reason: ability.reason } : {}),
			can_schedule: ability.canSchedule,
			is_owner: owner === viewerId,
		});
	}
	return out.sort((a, b) => Number(b.can_post) - Number(a.can_post));
}

/** Accounts shared with `userId`. */
async function sharedConnections(ctx: McpToolContext, userId: string): Promise<Array<Record<string, unknown>>> {
	const { data: shareRows } = await ctx.supabase.from("social_connection_shares").select("connection_id").eq("user_id", userId);
	const ids = (shareRows ?? []).map((s) => s.connection_id as string);
	if (ids.length === 0) return [];
	const { data } = await ctx.supabase
		.from("user_social_connections")
		.select(CONNECTION_COLUMNS)
		.in("id", ids)
		.order("created_at", { ascending: false });
	return data ?? [];
}

/** Public link the user can open to connect a social account (mirrors the app). */
function appOrigin(): string {
	return requireAppOrigin({}, "Account connect links");
}

/**
 * The link for connecting accounts into `ownerId`: signed and expiring
 * (lib/posting/connect-token.ts). Only ever minted for the caller's own
 * account; for a pipeline someone else owns there is no link to hand out.
 */
function connectUrlFor(ownerId: string, callerId: string): string {
	// People connect accounts with their own Upload-Post key or HighLevel, in Settings → Keys,
	// unless this install offers its shared HighLevel location.
	if (!hostedPostingEnabled()) return `${appOrigin()}${POSTING_KEYS_PATH}`;
	if (ownerId !== callerId) return "";
	try {
		return socialConnectUrl(ownerId, appOrigin());
	} catch {
		return "";
	}
}

const SOCIAL_ACCOUNT: JsonSchemaNode = {
	type: "object",
	properties: {
		id: { type: "string", description: "user_social_connections id — pass as accountIds." },
		platform: { type: "string" },
		display_name: { type: ["string", "null"] },
		account_type: { type: ["string", "null"] },
		avatar_url: { type: ["string", "null"] },
		profile_url: { type: ["string", "null"] },
		is_owner: { type: "boolean" },
		source: { type: "string", description: "Service that posts for it (HighLevel, Upload-Post)." },
		can_post: { type: "boolean", description: "False: pick another account; cannot_post_reason says why." },
		can_schedule: { type: "boolean", description: "False: its service only posts now. queue_schedule refuses it; use queue_post_now." },
		created_at: { type: ["string", "null"] },
	},
	required: ["id", "platform"],
	additionalProperties: true,
};

async function ownedConnections(ctx: McpToolContext, userId: string) {
	const { data, error } = await ctx.supabase
		.from("user_social_connections")
		.select(CONNECTION_COLUMNS)
		.eq("user_id", userId)
		.order("created_at", { ascending: false });
	if (error) throw new McpToolError(error.message, 500);
	return data ?? [];
}

export const accountTools: ToolDef[] = [
	{
		name: "social_accounts_list",
		description:
			"List the connected social accounts the caller can post to (their own + accounts shared with them; pass pipelineId to instead list the pipeline OWNER's accounts, which is what a shared pipeline actually posts through). Use this BEFORE queue_approve / queue_schedule / queue_post_now to get the account id(s) to pass as `accountIds`, and to ask the user which account(s) to publish to. Returns { accounts:[{ id, platform, display_name, profile_url, ... }], count, hasAccounts, connectUrl }. When hasAccounts is false, tell the user to open connectUrl (or the app's Integrations page) to connect an account, then retry — posts won't go anywhere without a connected account.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: {
					type: "string",
					description:
						"Optional. When set, returns the pipeline OWNER's accounts (the ones a shared pipeline posts through). Requires viewer access to the pipeline.",
				},
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: {
				accounts: { type: "array", items: SOCIAL_ACCOUNT },
				count: { type: "number" },
				hasAccounts: { type: "boolean" },
				scope: { type: "string", enum: ["own", "pipeline-owner"] },
				connectUrl: { type: "string" },
				note: { type: "string" },
			},
			required: ["accounts", "count", "hasAccounts", "connectUrl"],
		},
		async handler(args, ctx) {
			const pipelineId = optString(args, "pipelineId");

			// Pipeline-scoped: return the OWNER's accounts (what actually posts).
			if (pipelineId) {
				let ownerId: string;
				try {
					const membership = await assertPipelineAccess(
						ctx.supabase,
						pipelineId,
						ctx.userId,
						"viewer",
					);
					ownerId = membership.ownerId;
				} catch (e) {
					if (e instanceof PipelineAccessError) {
						throw new McpToolError(e.message, e.status);
					}
					throw e;
				}
				const rows = [...(await ownedConnections(ctx, ownerId)), ...(await sharedConnections(ctx, ownerId))];
				const accounts = describe(rows, ctx.userId);
				return {
					accounts,
					count: accounts.length,
					hasAccounts: accounts.some((a) => a.can_post === true),
					scope: "pipeline-owner" as const,
					connectUrl: connectUrlFor(ownerId, ctx.userId),
					note:
						!accounts.some((a) => a.can_post === true)
							? `The pipeline owner has no connected social accounts, so scheduled/posted clips won't publish anywhere. ${ownerId === ctx.userId ? "Share connectUrl with the user to connect an account." : "Ask the pipeline owner to connect an account."}`
							: "Pass the chosen account id(s) as accountIds to queue_approve / queue_schedule / queue_post_now.",
				};
			}

			// Default: caller's own + accounts shared with them.
			const accounts = describe(
				[...(await ownedConnections(ctx, ctx.userId)), ...(await sharedConnections(ctx, ctx.userId))],
				ctx.userId,
			);
			return {
				accounts,
				count: accounts.length,
				hasAccounts: accounts.some((a) => a.can_post === true),
				scope: "own" as const,
				connectUrl: connectUrlFor(ctx.userId, ctx.userId),
				note:
					!accounts.some((a) => a.can_post === true)
						? "No social accounts connected. Share connectUrl with the user (or have them open the app's Integrations page) to connect an account, then retry — clips can be approved/scheduled but won't post anywhere until an account is connected and assigned."
						: "Pass the chosen account id(s) as accountIds to queue_approve / queue_schedule / queue_post_now.",
			};
		},
	},
	{
		name: "social_accounts_import_own",
		description:
			"Import the social accounts in the Social Planner of the caller's own HighLevel (every location they linked by signing in to HighLevel, not our shared one) so they can be posted to. Any plan, Free included: these never count toward the plan's social account limit. Use it when the user says they connected accounts in their own HighLevel, or when social_accounts_list is missing them. Returns { locations:[{ locationId, locationName, imported, missing, error? }], connectHighLevelUrl }. An empty locations list means no HighLevel of their own is linked yet: share connectHighLevelUrl so they sign in to HighLevel, then call this again. Then call social_accounts_list for the account ids.",
		runtime: "server",
		inputSchema: { type: "object", properties: {}, required: [] },
		outputSchema: {
			type: "object",
			properties: {
				locations: {
					type: "array",
					items: {
						type: "object",
						properties: {
							locationId: { type: "string" },
							locationName: { type: ["string", "null"] },
							imported: { type: "number" },
							missing: { type: "number" },
							error: { type: "string" },
						},
						required: ["locationId", "imported", "missing"],
					},
				},
				connectHighLevelUrl: { type: "string" },
				note: { type: "string" },
			},
			required: ["locations", "connectHighLevelUrl"],
		},
		async handler(_args, ctx) {
			const { importOwnHighLevelAccounts } = await import("@/lib/ghl/own-accounts");
			const locations = await importOwnHighLevelAccounts(ctx.supabase, ctx.userId);
			const connectHighLevelUrl = `${appOrigin()}/api/ghl/auth/start`;
			const imported = locations.reduce((n, l) => n + l.imported, 0);
			return {
				locations,
				connectHighLevelUrl,
				note:
					locations.length === 0
						? "No HighLevel of the user's own is linked. Share connectHighLevelUrl; after they sign in to HighLevel, call this tool again."
						: `Imported ${imported} account(s). Call social_accounts_list for their ids.`,
			};
		},
	},
];
