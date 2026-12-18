/**
 * POST /api/hosts/launch: turn a site-signed launch token into who is
 * editing and on whose account. Storage is injected (integrations/hosts/store.ts).
 *
 * Order: read `iss` → load the site (unknown or revoked: refuse) → verify the
 * signature, audience, site URL (`url` claim) and times against the site's
 * public key and connected URL → record the
 * jti (a second use is refused) → record the host user → work out the
 * tier that actually applies and the account that pays for cloud work.
 *
 * A launch never signs anyone in to Action Editor: no tier sets `ae_session`.
 * A signed-in host user gets a host session instead
 * (integrations/hosts/session.ts), which only routes that opt in accept.
 */

import { getHostApp } from "./apps";
import { decodeLaunchTokenUnverified, type LaunchTier, verifyLaunchToken } from "./launch-token";
import { issueHostSession, HOST_SESSION_HEADER } from "./session";
import type { HostConnection, HostUser, HostStore } from "./store";

export interface LaunchResult {
	connectionId: string;
	hostAppId: string;
	/** The connection's external id (for a site_key app, the site's address). */
	externalId: string;
	/** A short label for it ("example.com/blog"). */
	label: string;
	/** The tier in effect: the token's, lowered to "free" when no account applies. */
	tier: LaunchTier;
	/** The tier the site asked for. */
	requestedTier: LaunchTier;
	hostUser: { id: string; role: string; caps: string[] };
	linkedUserId: string | null;
	/** The site's account mode, so the editor knows whether to offer own-account linking. */
	accountMode: HostConnection["accountMode"];
	/**
	 * Account cloud work is charged to: the site owner ("site"), the linked
	 * account ("own"), or null ("free"). Billing only: never a session for it.
	 */
	billingUserId: string | null;
	/** The site's public key, which the site session is bound to (a re-key ends it). */
	sitePublicKey: string;
	/**
	 * Whether the site proved it holds its key at its URL (integrations/hosts/proof.ts).
	 * An unverified site gets the free and site tiers only: no own-account linking.
	 */
	verified: boolean;
}

export type LaunchOutcome = { ok: true; value: LaunchResult } | { ok: false; status: number; error: string };

/**
 * Which account pays for this launch's cloud work.
 * - "site": the owner, when the owner has site billing on and the mode allows site accounts.
 * - "own": the host user's linked account, when the mode allows own
 *   accounts and the site is verified (an unverified site cannot hold links;
 *   this is the second lock).
 * Anything else falls back to the free tier (browser only, nobody billed).
 */
export function effectiveLaunchTier(
	site: Pick<HostConnection, "accountMode" | "ownerUserId" | "verifiedAt" | "siteBilling">,
	requested: LaunchTier,
	siteUser: Pick<HostUser, "userId"> | null,
): { tier: LaunchTier; billingUserId: string | null } {
	if (requested === "site" && site.accountMode !== "own" && site.siteBilling && site.ownerUserId) {
		return { tier: "site", billingUserId: site.ownerUserId };
	}
	if (requested === "own" && site.accountMode !== "site" && site.verifiedAt !== null && siteUser?.userId) {
		return { tier: "own", billingUserId: siteUser.userId };
	}
	return { tier: "free", billingUserId: null };
}

export async function processLaunch(
	store: HostStore,
	args: { token: unknown; audiences: readonly string[]; nowMs: number },
): Promise<LaunchOutcome> {
	const claimed = decodeLaunchTokenUnverified(args.token);
	if (!claimed) return { ok: false, status: 400, error: "malformed" };
	const site = await store.getConnection(claimed.iss);
	if (!site) return { ok: false, status: 401, error: "unknown_site" };
	if (site.revokedAt !== null) return { ok: false, status: 401, error: "site_revoked" };

	const nowSec = Math.floor(args.nowMs / 1000);
	const verified = verifyLaunchToken(args.token, {
		publicKey: site.publicKey,
		audience: args.audiences,
		hostAppId: site.hostAppId,
		externalId: site.externalId,
		nowSec,
	});
	if (!verified.ok) return { ok: false, status: 401, error: verified.error };
	const p = verified.payload;

	// Kept until a little past the token's own expiry, then safe to delete.
	if (!(await store.recordLaunchNonce(p.jti, site.id, (p.exp + 120) * 1000))) {
		return { ok: false, status: 401, error: "replayed" };
	}

	// Visitors ("0") are not recorded: one row per visit would fill the table.
	const siteUser = p.sub === "0" ? null : await store.touchHostUser(site.id, p.sub, p.role, args.nowMs);
	const { tier, billingUserId } = effectiveLaunchTier(site, p.tier, siteUser);
	return {
		ok: true,
		value: {
			connectionId: site.id,
			hostAppId: site.hostAppId,
			externalId: site.externalId,
			label: getHostApp(site.hostAppId)?.label(site.externalId) ?? site.externalId,
			tier,
			requestedTier: p.tier,
			hostUser: { id: p.sub, role: p.role, caps: p.caps },
			linkedUserId: siteUser?.userId ?? null,
			accountMode: site.accountMode,
			billingUserId,
			sitePublicKey: site.publicKey,
			verified: site.verifiedAt !== null,
		},
	};
}

export interface LaunchHttpDeps {
	store: HostStore;
	/** Origins the launch token's `aud` may name (this server's). */
	audiences: readonly string[];
	/** The origin this request was made to; a browser `Origin` header must equal it. */
	origin: string;
	nowMs: number;
	/** Session signing secret; defaults to GHL_SHARED_SECRET. */
	secret?: string;
}

/**
 * The launch route's whole behaviour, with storage and time injected so it is
 * tested in memory. Response body (200):
 *   { hostAppId, connectionId, externalId, label, tier, requestedTier, hostUser: { id, role, caps },
 *     linked: boolean, payer: "site_owner" | "linked_user" | null,
 *     accountMode: "site" | "site_plus_own" | "own", linkAllowed: boolean,
 *     verified: boolean,
 *     session: boolean, sessionToken?: string, sessionHeader?: string, sessionExpiresAt?: number }
 * `sessionToken` (a host session) is given to a signed-in host
 * user at any tier, and to nobody for a visitor (sub "0"). It is sent back in
 * the `sessionHeader` header by the editor. No cookie is ever set.
 * `verified: false` means the site never proved it holds its key at its URL
 * (it could not be reached when it connected): free and site tiers work, own
 * accounts cannot be linked (`linkAllowed` is false), and the editor should
 * say so rather than offer "Use my Action Editor account".
 */
export async function handleHostLaunch(request: Request, deps: LaunchHttpDeps): Promise<Response> {
	const noStore = { "Cache-Control": "no-store" };
	// Same-origin only. The response is a bearer token a cross-origin page could
	// not read anyway (no CORS), but there is no reason to serve one.
	const from = request.headers.get("origin");
	if (from && from !== deps.origin) {
		return Response.json({ error: "forbidden_origin" }, { status: 403, headers: noStore });
	}
	const body = (await request.json().catch(() => null)) as { token?: unknown } | null;
	if (!body || typeof body.token !== "string") {
		return Response.json({ error: "invalid_request" }, { status: 400, headers: noStore });
	}
	const outcome = await processLaunch(deps.store, {
		token: body.token,
		audiences: deps.audiences,
		nowMs: deps.nowMs,
	});
	if (!outcome.ok) return Response.json({ error: outcome.error }, { status: outcome.status, headers: noStore });

	const v = outcome.value;
	const payer = v.tier === "site" ? "site_owner" : v.tier === "own" ? "linked_user" : null;
	const issued =
		v.hostUser.id === "0"
			? null
			: issueHostSession(
					{
						connectionId: v.connectionId,
						hostAppId: v.hostAppId,
						hostUserId: v.hostUser.id,
						role: v.hostUser.role,
						caps: v.hostUser.caps,
						tier: v.tier,
						billingUserId: v.billingUserId,
						sitePublicKey: v.sitePublicKey,
					},
					{ nowMs: deps.nowMs, secret: deps.secret },
				);
	return Response.json(
		{
			connectionId: v.connectionId,
			hostAppId: v.hostAppId,
			externalId: v.externalId,
			label: v.label,
			tier: v.tier,
			requestedTier: v.requestedTier,
			hostUser: v.hostUser,
			linked: v.linkedUserId !== null,
			payer,
			accountMode: v.accountMode,
			// A visitor has no host user to link; an unverified site cannot link at all.
			linkAllowed: v.accountMode !== "site" && v.hostUser.id !== "0" && v.verified,
			verified: v.verified,
			session: issued !== null,
			...(issued
				? { sessionToken: issued.token, sessionHeader: HOST_SESSION_HEADER, sessionExpiresAt: issued.expiresAt }
				: {}),
		},
		{ headers: noStore },
	);
}
