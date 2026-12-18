import { PipelineAccessError } from "@/lib/pipeline/access";
import {
	InspirationAccessError,
	assertInspirationAccess,
	listAccessibleLibraries,
	resolvePendingInspirationInvites,
} from "@/lib/inspiration/access";
import {
	listActiveTopics,
	listDiscoverReferences,
	loadHashtagSuggestions,
	loadPatternCard,
} from "@/lib/inspiration/catalog";
import {
	addAccountToLibrary,
	addVideoToLibrary,
	createLibrary,
	mintLibraryInvite,
	shareLibrary,
} from "@/lib/inspiration/libraries";
import { FORMAT_LABELS, type FormatId } from "@/lib/inspiration/format-taxonomy";
import { parseUnifiedCategoryId } from "@/lib/inspiration/platform-categories";
import { classifyInspirationEmbed } from "@/lib/inspiration/embed-link";
import {
	type JsonSchemaNode,
	type ToolDef,
	McpToolError,
	optString,
	reqString,
} from "../types";

function accessErr(e: unknown): never {
	if (e instanceof InspirationAccessError || e instanceof PipelineAccessError) {
		throw new McpToolError(e.message, e.status);
	}
	throw e;
}

function publicReference(row: Record<string, unknown>) {
	const url = typeof row.canonical_url === "string" ? row.canonical_url : "";
	const embed = url ? classifyInspirationEmbed(url) : null;
	const formatId = typeof row.format_id === "string" ? row.format_id : null;
	return {
		id: row.id,
		platform: row.platform,
		embedId: row.embed_id ?? null,
		embedSrc: embed && embed.ok ? embed.embedSrc : null,
		publishedAt: row.published_at ?? null,
		views: row.views ?? null,
		comments: row.comments ?? null,
		velocity: row.velocity ?? null,
		isAd: row.is_ad === true,
		formatId,
		formatLabel: formatId
			? FORMAT_LABELS[formatId as FormatId] ?? formatId
			: null,
		thumbnailUrl: row.thumbnail_url ?? null,
	};
}

const REF_OUT: JsonSchemaNode = { type: "object", additionalProperties: true };

export const inspirationTools: ToolDef[] = [
	{
		name: "inspiration_list",
		description:
			"List currently-viral embeds (official players only) plus this week's topics. Never returns a download URL. Filter by scope overall|vertical, window 7|30, optional format, and optional category (creators, gaming, howto, … — one product category maps across YouTube / TikTok ids).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				scope: { type: "string", enum: ["overall", "vertical"] },
				window: { type: "number", enum: [7, 30], default: 7 },
				formatId: { type: "string" },
				niche: { type: "string" },
				category: { type: "string" },
			},
		},
		outputSchema: {
			type: "object",
			properties: {
				items: { type: "array", items: REF_OUT },
				topics: { type: "array", items: { type: "object", additionalProperties: true } },
			},
			required: ["items"],
		},
		async handler(args, ctx) {
			const windowDays = args.window === 30 ? 30 : 7;
			const scope = args.scope === "vertical" ? "vertical" : "overall";
			const [references, topics] = await Promise.all([
				listDiscoverReferences(ctx.supabase, {
					scope,
					windowDays,
					formatId: optString(args, "formatId") ?? null,
					niche: optString(args, "niche") ?? null,
					category: parseUnifiedCategoryId(optString(args, "category")),
				}),
				listActiveTopics(ctx.supabase, {
					limit: 20,
					niche: optString(args, "niche") ?? null,
				}),
			]);
			return {
				items: references.map((r) => publicReference(r as Record<string, unknown>)),
				topics,
			};
		},
	},
	{
		name: "inspiration_get_card",
		description:
			"Read the 7-day (or 30-day) format card for a niche: rising/fading formats and Active topics. Used as clip formatHint. Empty catalog is fine — clipping stays unchanged.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				niche: { type: "string" },
				window: { type: "number", enum: [7, 30], default: 7 },
			},
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const niche = optString(args, "niche") ?? "overall";
			const windowDays = args.window === 30 ? 30 : 7;
			const card = await loadPatternCard(ctx.supabase, niche, windowDays);
			const hashtags = await loadHashtagSuggestions(ctx.supabase, { niche, max: 5 });
			return { card, hashtags, niche, windowDays };
		},
	},
	{
		name: "inspiration_library_list",
		description:
			"List inspiration libraries you own or that were shared with you (viewer or editor).",
		runtime: "server",
		inputSchema: { type: "object", properties: {} },
		outputSchema: {
			type: "object",
			properties: {
				libraries: { type: "array", items: { type: "object", additionalProperties: true } },
			},
			required: ["libraries"],
		},
		async handler(_args, ctx) {
			await resolvePendingInspirationInvites(ctx.supabase, ctx.userId);
			const libraries = await listAccessibleLibraries(ctx.supabase, ctx.userId);
			return { libraries };
		},
	},
	{
		name: "inspiration_library_create",
		description: "Create a named inspiration library (embeds and accounts to follow — not My Files).",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				name: { type: "string" },
			},
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			const library = await createLibrary(ctx.supabase, {
				userId: ctx.userId,
				name: optString(args, "name"),
			});
			return { library };
		},
	},
	{
		name: "inspiration_library_add",
		description:
			"Add a video URL (embed only — never ingested as a Source) or an account handle to a library. Requires editor.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				libraryId: { type: "string" },
				kind: { type: "string", enum: ["video", "account"] },
				url: { type: "string" },
				handleOrUrl: { type: "string" },
				viralReferenceId: { type: "string" },
				followingId: { type: "string" },
			},
			required: ["libraryId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			try {
				const libraryId = reqString(args, "libraryId");
				if (args.kind === "account") {
					const item = await addAccountToLibrary(ctx.supabase, {
						libraryId,
						userId: ctx.userId,
						handleOrUrl: optString(args, "handleOrUrl") ?? optString(args, "url") ?? "",
						followingId: optString(args, "followingId") ?? null,
					});
					return { item, ingested: false };
				}
				const item = await addVideoToLibrary(ctx.supabase, {
					libraryId,
					userId: ctx.userId,
					url: optString(args, "url"),
					viralReferenceId: optString(args, "viralReferenceId") ?? null,
				});
				return { item, ingested: false };
			} catch (e) {
				accessErr(e);
			}
		},
	},
	{
		name: "inspiration_library_share",
		description:
			"Share a library (owner only). Pass identifier (email / @handle / user id) plus role viewer|editor, or link:true to mint an invite URL.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				libraryId: { type: "string" },
				identifier: { type: "string" },
				role: { type: "string", enum: ["viewer", "editor"] },
				link: { type: "boolean" },
			},
			required: ["libraryId"],
		},
		outputSchema: { type: "object", additionalProperties: true },
		async handler(args, ctx) {
			try {
				const libraryId = reqString(args, "libraryId");
				const role = args.role === "viewer" ? "viewer" : "editor";
				if (args.link === true) {
					const invite = await mintLibraryInvite(ctx.supabase, {
						libraryId,
						ownerId: ctx.userId,
						role,
					});
					return { invite: { ...invite, path: `/inspiration-invite/${invite.token}` } };
				}
				const identifier = optString(args, "identifier");
				if (!identifier) throw new McpToolError("identifier or link is required");
				const { resolveUserIdentifier } = await import("@/lib/share/members");
				const resolved = await resolveUserIdentifier(ctx.supabase, identifier);
				if (!resolved.ok) throw new McpToolError(resolved.error, resolved.status);
				await shareLibrary(ctx.supabase, {
					libraryId,
					ownerId: ctx.userId,
					targetUserId: resolved.userId,
					role,
				});
				return { ok: true };
			} catch (e) {
				accessErr(e);
			}
		},
	},
];
