/**
 * lib/mcp/tools/handoff.ts — Links for the three things a chat client can't do
 * inline: hand over a file, capture live audio/video, and complete an OAuth
 * connect flow.
 *
 * An MCP client can't upload a 2GB camera file, open a microphone, or finish a
 * platform login. So instead of pretending, these tools mint a URL the user
 * opens in a normal browser. What comes back is bounded:
 *
 *   - `account_upload_link` — signed, with file-count and byte caps baked into
 *     the token and enforced per part server-side, bound to the first browser
 *     that starts an upload through it (lib/upload/auth.ts, lib/upload/link-ledger.ts).
 *   - `account_record_link` — signed recorder token, already project-scoped
 *     (lib/recorder/auth.ts).
 *   - `account_connect_link` — signed and expiring (lib/posting/connect-token.ts):
 *     whoever holds it can connect social accounts INTO the caller's account,
 *     so an account id on its own is not enough. It carries no budget, unlike
 *     the upload link: the platform's own login still does the authenticating.
 */

import { requireAppOrigin } from "@/lib/site/app-origin";
import { hostedPostingEnabled, POSTING_KEYS_PATH } from "@/lib/posting/hosted";
import { socialConnectUrl } from "@/lib/posting/connect-token";
import {
	assertPipelineAccess,
	PipelineAccessError,
} from "@/lib/pipeline/access";
import {
	isRecorderAuthConfigured,
	mintRecorderToken,
} from "@/lib/recorder/auth";
import {
	DEFAULT_MAX_FILES,
	DEFAULT_MAX_TOTAL_BYTES,
	isUploadAuthConfigured,
	MAX_FILES_LIMIT,
	MAX_TOTAL_BYTES_LIMIT,
	mintUploadToken,
} from "@/lib/upload/auth";
import {
	createUploadLinkLedgerRow,
	revokeUploadLink,
} from "@/lib/upload/link-ledger";
import {
	type McpToolContext,
	McpToolError,
	NEXT_STEP_SCHEMA,
	optString,
	type ToolDef,
} from "../types";
import { nextStepAfterHandoffLink } from "../workflow";

/**
 * Public origin the minted links point at. Not WORKER_APP_BASE_URL: that is the
 * address boxes load the app from (the vercel.app host on production), and on
 * 2026-11-18 it put an upload link in front of a user on that host.
 */
function appOrigin(): string {
	return requireAppOrigin({}, "Upload and record links");
}

const RECORDING_MODES = ["mic", "system", "screen", "webcam"] as const;

function optNumber(
	args: Record<string, unknown>,
	key: string,
): number | undefined {
	const raw = args[key];
	if (typeof raw !== "number" || !Number.isFinite(raw)) return undefined;
	return raw;
}

/** A pipeline the caller may not edit must not become an upload destination. */
async function assertPipelineEditable(
	ctx: McpToolContext,
	pipelineId: string,
): Promise<void> {
	try {
		await assertPipelineAccess(ctx.supabase, pipelineId, ctx.userId, "editor");
	} catch (e) {
		if (e instanceof PipelineAccessError)
			throw new McpToolError(e.message, e.status);
		throw e;
	}
}

function formatBytes(bytes: number): string {
	const gib = bytes / (1024 * 1024 * 1024);
	if (gib >= 1) return `${Math.round(gib * 10) / 10} GB`;
	return `${Math.round(bytes / (1024 * 1024))} MB`;
}

/**
 * The link claim that asks for a library row as well. The claim is still
 * named projectId and holds any non-empty value: the id is not read.
 * `projectId` from an older client counts as the flag.
 */
function libraryFlag(args: Record<string, unknown>): string | null {
	if (args.saveToLibrary === true) return "library";
	return optString(args, "projectId") ? "library" : null;
}

export const handoffTools: ToolDef[] = [
	{
		name: "account_upload_link",
		description:
			"Mint a link the user opens in any browser to upload files (video/audio/images) straight into their account — use this whenever the user has a file you cannot fetch: a local recording, a camera card, or anything behind a login (YouTube/Vimeo/private Drive). No app login needed: the link carries a signed token. Pass pipelineId to auto-select the uploads as that pipeline's sources (then generate_run picks them up), and/or projectId to also add them to that project's media library. The link is BOUNDED and single-session: it allows at most maxFiles files and maxTotalBytes total (defaults 10 files / 10GB, enforced server-side per part), works only from the browser that starts the first upload (reload/reopen there is fine), and expires (default 6h). Tell the user not to forward it. Returns { url, expiresAt, maxFiles, maxTotalBytes, note }.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				pipelineId: {
					type: "string",
					description:
						"Optional. Auto-select each upload as a source for this pipeline (requires editor access).",
				},
				saveToLibrary: {
					type: "boolean",
					description:
						"Optional. true also adds each upload to the uploader's library.",
				},
				folderId: {
					type: "string",
					description: "Optional library folder, with saveToLibrary.",
				},
				maxFiles: {
					type: "number",
					default: DEFAULT_MAX_FILES,
					description: `How many files the link may add (max ${MAX_FILES_LIMIT}).`,
				},
				maxTotalBytes: {
					type: "number",
					default: DEFAULT_MAX_TOTAL_BYTES,
					description: `Total bytes the link may add (max ${MAX_TOTAL_BYTES_LIMIT}). Size it to the job: a smaller cap limits a leaked link.`,
				},
				ttlHours: {
					type: "number",
					default: 6,
					description: "Link lifetime in hours (max 24).",
				},
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: {
				url: { type: "string" },
				expiresAt: { type: "string" },
				maxFiles: { type: "number" },
				maxTotalBytes: { type: "number" },
				pipelineId: { type: ["string", "null"] },
				savesToLibrary: { type: "boolean" },
				note: { type: "string" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["url", "expiresAt", "maxFiles", "maxTotalBytes"],
		},
		async handler(args, ctx) {
			if (!isUploadAuthConfigured()) {
				throw new McpToolError(
					"Hosted upload links are not configured on this deployment (missing signing secret).",
					503,
				);
			}
			const pipelineId = optString(args, "pipelineId");
			if (pipelineId) await assertPipelineEditable(ctx, pipelineId);

			const ttlHours = optNumber(args, "ttlHours");
			const { token, claims } = mintUploadToken({
				userId: ctx.userId,
				pipelineId: pipelineId ?? null,
				projectId: libraryFlag(args),
				folderId: optString(args, "folderId") ?? null,
				maxFiles: optNumber(args, "maxFiles"),
				maxTotalBytes: optNumber(args, "maxTotalBytes"),
				ttlMs: ttlHours ? ttlHours * 60 * 60 * 1000 : undefined,
			});
			// Record the budget from the claims we just signed, so enforcement never
			// reads a cap out of a request body.
			await createUploadLinkLedgerRow(claims, ctx.supabase);

			const url = `${appOrigin()}/upload/authorize?token=${encodeURIComponent(token)}`;
			return {
				url,
				nextStep: nextStepAfterHandoffLink("account_upload_link", {
					url,
					pipelineId: claims.pipelineId,
				}),
				expiresAt: new Date(claims.exp).toISOString(),
				maxFiles: claims.maxFiles,
				maxTotalBytes: claims.maxTotalBytes,
				pipelineId: claims.pipelineId,
				savesToLibrary: !!claims.projectId,
				note: `Send this link to the user and ask them to open it in their own browser. It allows ${claims.maxFiles} file(s) up to ${formatBytes(claims.maxTotalBytes)} total, works only from the browser that starts the first upload (they can reload or reopen it there), and expires on its own. ${
					claims.pipelineId
						? "Uploads are selected as pipeline sources automatically; after they confirm, generate_run renders from them when the user asks for videos."
						: "After they confirm, the files are in their media library."
				}`,
			};
		},
	},
	{
		name: "account_record_link",
		description:
			"Mint a link that opens a recording page in the user's browser so they can capture microphone audio, system/computer audio, their screen, or their webcam straight into their account — use this when the user needs to record narration or a screen walkthrough and you have no way to capture audio yourself. Pass modes to preselect sources, projectId to drop the recording into a project's media library, pipelineId to auto-select it as that pipeline's source. purpose:'voice-clone' mints a mic-only link whose page will not accept a take shorter than 12 seconds (a short sample doesn't fail at record time, it fails inside the clone) — when they confirm, call account_recordings to get the URL and pass it to ai_create_cloned_voice. The link is signed and expires (2h). Returns { url, modes, expiresAt, note }.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				modes: {
					type: "array",
					items: { type: "string", enum: [...RECORDING_MODES] },
					default: ["mic"],
					description: "Sources to preselect; system is computer audio.",
				},
				purpose: {
					type: "string",
					enum: ["general", "voice-clone"],
					description:
						"voice-clone forces a mic-only link and returns clone-specific guidance.",
				},
				saveToLibrary: {
					type: "boolean",
					description:
						"Optional. true also adds the recording to the user's library.",
				},
				pipelineId: {
					type: "string",
					description:
						"Optional. Select the finished recording as a source for this pipeline (requires editor access).",
				},
				folderId: { type: "string" },
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: {
				url: { type: "string" },
				modes: { type: "array", items: { type: "string" } },
				expiresAt: { type: "string" },
				pipelineId: { type: ["string", "null"] },
				note: { type: "string" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["url", "modes", "expiresAt"],
		},
		async handler(args, ctx) {
			if (!isRecorderAuthConfigured()) {
				throw new McpToolError(
					"The recorder link is not configured on this deployment (missing signing secret).",
					503,
				);
			}
			const forClone = optString(args, "purpose") === "voice-clone";
			const requested = Array.isArray(args.modes)
				? (args.modes as unknown[]).filter(
						(m): m is (typeof RECORDING_MODES)[number] =>
							typeof m === "string" &&
							(RECORDING_MODES as readonly string[]).includes(m),
					)
				: [];
			const modes = forClone
				? ["mic"]
				: requested.length > 0
					? [...new Set(requested)]
					: ["mic"];

			const projectId = libraryFlag(args);
			const pipelineId = optString(args, "pipelineId") ?? null;
			if (pipelineId) await assertPipelineEditable(ctx, pipelineId);
			const token = mintRecorderToken({
				userId: ctx.userId,
				projectId,
				pipelineId,
				folderId: optString(args, "folderId") ?? null,
				voiceClone: forClone,
			});
			const url = `${appOrigin()}/recorder/authorize?token=${encodeURIComponent(
				token,
			)}&modes=${encodeURIComponent(modes.join(","))}`;
			return {
				url,
				modes,
				pipelineId,
				nextStep: nextStepAfterHandoffLink("account_record_link", { url }),
				// Mirrors RECORDER_TOKEN_MAX_AGE_MS.
				expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
				note: forClone
					? "Ask the user to open this link and read at least 12 seconds of clean, continuous speech in a quiet room — the page won't let them stop before that. When they confirm, call account_recordings (kind:'voice-clone-sample') for the URL and pass it to ai_create_cloned_voice."
					: `Ask the user to open this link in their own browser, record, and confirm when it's saved. The recording lands in their media library${
							projectId ? " and their library folders" : ""
						}${pipelineId ? ", and is selected as a pipeline source" : ""}. account_recordings lists what has arrived.`,
			};
		},
	},
	{
		name: "account_upload_links",
		description:
			"Follow up on links minted by account_upload_link: op:'list' shows the caller's recent links with how much of each budget has been spent (files/bytes used, whether a browser has claimed it, expiry) — use it to answer \"did they upload yet?\" without guessing; op:'revoke' turns one off immediately by its id, for when a link was shared by mistake. Returns { links:[...] } or { ok, revoked }.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				op: { type: "string", enum: ["list", "revoke"] },
				id: {
					type: "string",
					description: "Link id (from op:'list') — required for revoke.",
				},
				limit: {
					type: "number",
					default: 10,
					description: "How many links to list (max 50).",
				},
			},
			required: ["op"],
		},
		outputSchema: {
			type: "object",
			properties: {
				ok: { type: "boolean" },
				revoked: { type: "boolean" },
				links: {
					type: "array",
					items: {
						type: "object",
						properties: {
							id: { type: "string" },
							pipelineId: { type: ["string", "null"] },
							filesUsed: { type: "number" },
							maxFiles: { type: "number" },
							bytesUsed: { type: "number" },
							maxTotalBytes: { type: "number" },
							claimed: { type: "boolean" },
							revoked: { type: "boolean" },
							expiresAt: { type: "string" },
							createdAt: { type: "string" },
						},
						additionalProperties: true,
					},
				},
			},
			additionalProperties: true,
		},
		async handler(args, ctx) {
			const op = optString(args, "op");
			if (op === "revoke") {
				const id = optString(args, "id");
				if (!id)
					throw new McpToolError("id is required to revoke a link.", 400);
				const revoked = await revokeUploadLink(id, ctx.userId, ctx.supabase);
				return {
					ok: true,
					revoked,
					note: revoked
						? "The link is off. Any browser still holding it can no longer upload."
						: "That link was already off (or does not belong to you).",
				};
			}
			if (op !== "list") {
				throw new McpToolError("op must be 'list' or 'revoke'.", 400);
			}
			const limitRaw = optNumber(args, "limit") ?? 10;
			const limit = Math.min(Math.max(1, Math.floor(limitRaw)), 50);
			const { data, error } = await ctx.supabase
				.from("upload_link_usage")
				.select(
					"jti, pipeline_id, project_id, files_used, max_files, bytes_used, max_total_bytes, session_id, revoked_at, expires_at, created_at",
				)
				.eq("user_id", ctx.userId)
				.order("created_at", { ascending: false })
				.limit(limit);
			if (error) throw new McpToolError(error.message, 500);
			return {
				links: (data ?? []).map((r) => ({
					id: r.jti as string,
					pipelineId: (r.pipeline_id as string | null) ?? null,
					projectId: (r.project_id as string | null) ?? null,
					filesUsed: Number(r.files_used ?? 0),
					maxFiles: Number(r.max_files ?? 0),
					bytesUsed: Number(r.bytes_used ?? 0),
					maxTotalBytes: Number(r.max_total_bytes ?? 0),
					claimed: r.session_id != null,
					revoked: r.revoked_at != null,
					expiresAt: String(r.expires_at),
					createdAt: String(r.created_at),
				})),
			};
		},
	},
	{
		name: "account_recordings",
		description:
			"List what the user has actually recorded through an account_record_link, newest first — this is how you answer \"are they done?\" and how you get the URL a recording landed on. Each entry is { url, name, kind, sizeBytes, createdAt }; kind is 'voice-clone-sample' for a purpose:'voice-clone' link and 'recording' otherwise, so pass kind:'voice-clone-sample' after minting a clone link and hand the newest url straight to ai_create_cloned_voice. An empty list means they haven't finished (or haven't started) — say so rather than assuming failure.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				kind: {
					type: "string",
					enum: ["recording", "voice-clone-sample", "any"],
					default: "any",
					description: "Filter by what the take was for.",
				},
				sinceMinutes: {
					type: "number",
					description:
						"Only takes saved in the last N minutes — use the link's age to avoid picking up an older recording.",
				},
				limit: {
					type: "number",
					default: 10,
					description: "How many to return (max 50).",
				},
			},
			required: [],
		},
		outputSchema: {
			type: "object",
			properties: {
				recordings: {
					type: "array",
					items: {
						type: "object",
						properties: {
							url: { type: "string" },
							name: { type: ["string", "null"] },
							kind: { type: ["string", "null"] },
							contentType: { type: ["string", "null"] },
							sizeBytes: { type: ["number", "null"] },
							projectId: { type: ["string", "null"] },
							createdAt: { type: "string" },
						},
						additionalProperties: true,
					},
				},
				note: { type: "string" },
			},
			required: ["recordings"],
		},
		async handler(args, ctx) {
			const kind = optString(args, "kind") ?? "any";
			const limitRaw = optNumber(args, "limit") ?? 10;
			const limit = Math.min(Math.max(1, Math.floor(limitRaw)), 50);
			const sinceMinutes = optNumber(args, "sinceMinutes");

			let filtered = ctx.supabase
				.from("storage_objects")
				.select(
					"url, filename, kind, content_type, size_bytes, project_id, created_at",
				)
				.eq("user_id", ctx.userId)
				.is("deleted_at", null);
			filtered =
				kind === "any"
					? filtered.in("kind", ["recording", "voice-clone-sample"])
					: filtered.eq("kind", kind);
			if (sinceMinutes && sinceMinutes > 0) {
				filtered = filtered.gte(
					"created_at",
					new Date(Date.now() - sinceMinutes * 60_000).toISOString(),
				);
			}

			const { data, error } = await filtered
				.order("created_at", { ascending: false })
				.limit(limit);
			if (error) throw new McpToolError(error.message, 500);
			const recordings = (data ?? []).map((r) => ({
				url: r.url as string,
				name: (r.filename as string | null) ?? null,
				kind: (r.kind as string | null) ?? null,
				contentType: (r.content_type as string | null) ?? null,
				sizeBytes: r.size_bytes == null ? null : Number(r.size_bytes),
				projectId: (r.project_id as string | null) ?? null,
				createdAt: String(r.created_at),
			}));
			return {
				recordings,
				note:
					recordings.length === 0
						? "Nothing recorded yet. If you just sent a link, the user still has it open — ask them to confirm when they've saved, then check again."
						: `Newest first. ${recordings[0].name ?? recordings[0].url} was saved at ${recordings[0].createdAt}.`,
			};
		},
	},
	{
		name: "account_connect_link",
		description:
			"Return the link the user opens to connect a social account (TikTok, Instagram, YouTube, …) so clips can actually publish. Use it when social_accounts_list comes back with hasAccounts:false, or when the user wants to add another account. Signed and expires after a week — it opens the connect page for this account, where the platform's own login does the authenticating. Returns { url, note }.",
		runtime: "server",
		inputSchema: { type: "object", properties: {}, required: [] },
		outputSchema: {
			type: "object",
			properties: {
				url: { type: "string" },
				note: { type: "string" },
				nextStep: NEXT_STEP_SCHEMA,
			},
			required: ["url"],
		},
		async handler(_args, ctx) {
			// Own keys: Settings → Keys holds the Upload-Post key and the HighLevel import.
			if (!hostedPostingEnabled()) {
				const url = `${appOrigin()}${POSTING_KEYS_PATH}`;
				return {
					url,
					nextStep: nextStepAfterHandoffLink("account_connect_link", { url }),
					note: "Ask the user to open this link (Settings → Keys) and either paste their own Upload-Post API key (a free Upload-Post account works) and connect social accounts there, or import the accounts from their own HighLevel (it has a free trial). Then call social_accounts_list again to pick up the new account ids.",
				};
			}
			const url = socialConnectUrl(ctx.userId, appOrigin());
			return {
				url,
				nextStep: nextStepAfterHandoffLink("account_connect_link", { url }),
				note: "Ask the user to open this link and connect the account(s) they want to post to, then call social_accounts_list again to pick up the new account ids.",
			};
		},
	},
];
