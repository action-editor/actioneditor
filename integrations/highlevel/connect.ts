/**
 * Connecting a person's own HighLevel as a posting service: what core
 * (lib/posting) is told about the flow. Nothing is typed: the person signs in
 * to HighLevel (`/api/ghl/auth/start`), and the Social Planner accounts of the
 * locations they linked are imported (lib/ghl/own-accounts.ts).
 *
 * HighLevel's tokens, location records and sign-in routes stay core
 * (lib/ghl): a HighLevel link is also storage and sign-in. This file only
 * names where the flow starts and answers what a connect link
 * (lib/posting/connect-link.ts) asks about a location.
 *
 * Core reaches it as the HighLevel publisher's `connect` (./publisher.ts,
 * listed in lib/posting/publishers.ts). What core may ask of a sign-in is
 * `PublisherOwnAccount` (lib/posting/types.ts): a new question is a field
 * there, answered here.
 *
 * Server only.
 */

import { getValidLocationToken } from "@/lib/ghl";
import { importOwnHighLevelAccounts, ownHighLevelLocations } from "@/lib/ghl/own-accounts";
import { extractAllProfiles, signInPlatform } from "@/lib/ghl/social-profiles";
import { type PublisherConnect, PublisherConnectError } from "@/lib/posting/types";
import { getServiceSupabase } from "@/lib/supabase/service";

/** HighLevel's Social Planner can connect these; a connect link shows one button each. */
export const HIGHLEVEL_CONNECT_PLATFORMS = [
	"facebook",
	"instagram",
	"google",
	"youtube",
	"linkedin",
	"tiktok",
	"pinterest",
	"threads",
] as const;

/** HighLevel refused the location's token: it was issued before the app asked for the Social Planner sign-in permissions. */
const NEEDS_RELINK =
	"This HighLevel location has to be linked again before accounts can be added through a link. Ask the person who sent this link to remove HighLevel in Action Editor's settings and connect it again, then send you a new link.";

export const highLevelConnect: PublisherConnect = {
	publisher: "highlevel",
	// A sign-in only: there is no key to type.
	credentialFields: [],

	ownAccount: {
		label: "Connect your HighLevel",
		start: () => ({ url: "/api/ghl/auth/start" }),
		importAccounts: { label: "Import accounts from your HighLevel", path: "/api/social-connections/import-own" },
		messageKeys: {
			label: "highlevelConnect",
			importLabel: "highlevelImport",
			imported: "highlevelImported",
			notLinked: "highlevelNotLinked",
		},
		connectPlatforms: HIGHLEVEL_CONNECT_PLATFORMS,

		/** The person's own linked locations: active, with a real token, not the shared one. */
		async workspaces(ctx, onlyIds) {
			const locations = await ownHighLevelLocations(getServiceSupabase(), ctx.userId, onlyIds);
			return locations.map((l) => ({ id: l.location_id, name: l.location_name || l.location_id }));
		},

		/**
		 * The Social Planner's OAuth start for one platform on the person's own
		 * location, made with that location's token.
		 */
		async connectPage(workspaceId, opts, ctx) {
			const platform = (opts.platform ?? "").toLowerCase();
			if (!(HIGHLEVEL_CONNECT_PLATFORMS as readonly string[]).includes(platform)) {
				throw new PublisherConnectError("invalid", "Pick a platform to connect.");
			}
			const supabase = getServiceSupabase();
			const { data: loc } = await supabase
				.from("ghl_locations")
				.select("id, connection_id, location_id")
				.eq("location_id", workspaceId)
				.eq("is_active", true)
				.limit(1)
				.maybeSingle();
			if (!loc || !(await ownHighLevelLocations(supabase, ctx.userId, [workspaceId])).length) {
				throw new PublisherConnectError("invalid", "This HighLevel location is no longer connected.", 404);
			}
			const { data: conn } = await supabase.from("ghl_connections").select("ghl_user_id").eq("id", loc.connection_id).maybeSingle();
			const token = await getValidLocationToken(loc.id as string);
			const base = process.env.GHL_API_BASE || "https://services.leadconnectorhq.com";
			const url = new URL(`${base}/social-media-posting/oauth/${encodeURIComponent(platform)}/start`);
			url.searchParams.set("locationId", workspaceId);
			if (conn?.ghl_user_id) url.searchParams.set("userId", conn.ghl_user_id as string);
			const res = await (ctx.fetch ?? fetch)(url, {
				headers: { Accept: "text/html,application/json", Authorization: `Bearer ${token}`, Version: "2021-07-28" },
				redirect: "manual",
			});
			if (res.status >= 300 && res.status < 400 && res.headers.get("location")) return { redirect: res.headers.get("location") as string };
			const body = await res.text();
			if (!res.ok) {
				let detail = `HighLevel answered ${res.status}`;
				try {
					const j = JSON.parse(body) as { message?: unknown };
					if (j.message) detail = Array.isArray(j.message) ? j.message.join(", ") : String(j.message);
				} catch {}
				throw new PublisherConnectError("provider", detail);
			}
			try {
				// Some HighLevel versions answer JSON with the page's address.
				const j = JSON.parse(body) as { url?: unknown; redirectUrl?: unknown };
				const next = typeof j.url === "string" ? j.url : typeof j.redirectUrl === "string" ? j.redirectUrl : "";
				if (next.startsWith("https://")) return { redirect: next };
			} catch {}
			return { html: body, contentType: res.headers.get("content-type") || "text/html" };
		},

		/**
		 * HighLevel's sign-in window ends with an account id and nothing added
		 * yet: the channels or pages behind it are read with the location's
		 * token, and the chosen one is attached to the location.
		 */
		async attachAccount(workspaceId, opts, ctx) {
			const { platform, signedInAs } = signInPlatform(opts.platform ?? "");
			if (!(HIGHLEVEL_CONNECT_PLATFORMS as readonly string[]).includes(platform)) {
				throw new PublisherConnectError("invalid", "Pick a platform to connect.");
			}
			const accountId = (opts.accountId ?? "").trim();
			if (!accountId || accountId.length > 200) throw new PublisherConnectError("invalid", "The sign-in did not finish. Try again.");
			const supabase = getServiceSupabase();
			const { data: loc } = await supabase
				.from("ghl_locations")
				.select("id, location_id")
				.eq("location_id", workspaceId)
				.eq("is_active", true)
				.limit(1)
				.maybeSingle();
			if (!loc || !(await ownHighLevelLocations(supabase, ctx.userId, [workspaceId])).length) {
				throw new PublisherConnectError("invalid", "This HighLevel location is no longer connected.", 404);
			}
			const token = await getValidLocationToken(loc.id as string);
			const base = process.env.GHL_API_BASE || "https://services.leadconnectorhq.com";
			const accountsUrl = (as: string) =>
				`${base}/social-media-posting/oauth/${encodeURIComponent(workspaceId)}/${encodeURIComponent(as)}/accounts/${encodeURIComponent(accountId)}`;
			const headers = { Accept: "application/json", Authorization: `Bearer ${token}`, Version: "2021-07-28" };
			const doFetch = ctx.fetch ?? fetch;

			const listRes = await doFetch(accountsUrl(signedInAs), { headers });
			if (listRes.status === 401 || listRes.status === 403) {
				// The location was linked before the app asked for socialplanner/oauth.*: only linking it again grants them.
				console.warn("[highlevel connect] the location's token may not add social accounts", listRes.status, (await listRes.text().catch(() => "")).slice(0, 300));
				throw new PublisherConnectError("provider", NEEDS_RELINK);
			}
			if (!listRes.ok) {
				console.warn("[highlevel connect] reading the sign-in's accounts failed", listRes.status, (await listRes.text().catch(() => "")).slice(0, 300));
				throw new PublisherConnectError("provider", `HighLevel could not list what was signed in to (${listRes.status}). Try again.`);
			}
			const profiles = extractAllProfiles(platform, (await listRes.json()) as Record<string, unknown>);
			if (profiles.length === 0) {
				throw new PublisherConnectError("provider", "HighLevel found nothing to connect on that sign-in. Check that the account has a channel or page, then try again.", 422);
			}
			if (profiles.length > 1 && !opts.selectedOriginId) {
				return {
					needsSelection: true,
					profiles: profiles.map((p) => ({ originId: p.originId, name: p.name, avatar: p.avatar, type: p.type, isConnected: p.isConnected })),
				};
			}
			const chosen = opts.selectedOriginId ? profiles.find((p) => p.originId === opts.selectedOriginId) : profiles[0];
			if (!chosen) throw new PublisherConnectError("invalid", "That choice is not on the list. Try again.");

			const reconnectAccounts = (opts.reconnectAccounts ?? []).filter((a) => typeof a === "string" && a.length <= 200).slice(0, 20);
			const attachRes = await doFetch(accountsUrl(platform), {
				method: "POST",
				headers: { ...headers, "Content-Type": "application/json" },
				body: JSON.stringify({
					type: chosen.attachType,
					originId: chosen.originId,
					name: chosen.name,
					avatar: chosen.avatar,
					...(reconnectAccounts.length ? { reconnectAccounts } : {}),
				}),
			});
			if (attachRes.status === 401 || attachRes.status === 403) {
				console.warn("[highlevel connect] the location's token may not add social accounts", attachRes.status, (await attachRes.text().catch(() => "")).slice(0, 300));
				throw new PublisherConnectError("provider", NEEDS_RELINK);
			}
			if (!attachRes.ok) {
				console.warn("[highlevel connect] attach failed", attachRes.status, (await attachRes.text().catch(() => "")).slice(0, 300));
				throw new PublisherConnectError("provider", `HighLevel did not add ${chosen.name || "the account"} (${attachRes.status}). Try again.`);
			}
			return { attached: { name: chosen.name } };
		},

		async importWorkspace(workspaceId, ctx) {
			const [r] = await importOwnHighLevelAccounts(getServiceSupabase(), ctx.userId, { locationIds: [workspaceId] });
			return r?.imported ?? 0;
		},
	},
};
