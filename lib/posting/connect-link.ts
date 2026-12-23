/**
 * Connect links for a person's OWN posting services: a page anyone with the
 * link can open to connect their social accounts straight into that person's
 * account at a publisher (an Upload-Post profile, a HighLevel location), with
 * no sign-in and no plan needed: the person pays the service themselves.
 *
 *   /connect/own/<token>                  the page (app/(auth)/connect/own/[token])
 *   /api/posting/connect-link/<token>     GET sends the visitor on to the service's own connect page;
 *                                         POST adds what they signed in to (a HighLevel channel or page)
 *
 * A link names one of two things, and which publishers offer each is read
 * from what they declare (lib/posting/types.ts), never from an id:
 *   - a stored connection (publisher_connections) whose publisher has a
 *     `connectUrl`;
 *   - a workspace of a publisher with a sign-in flow (`connect.ownAccount`):
 *     a HighLevel location.
 *
 * The token is signed (lib/ghl/sso.ts signState), so it cannot be made from a
 * user id. Removing the connection or unlinking the workspace ends the link.
 * Server-only.
 */

import { requireAppOrigin } from "@/lib/site/app-origin";
import type { SupabaseClient } from "@supabase/supabase-js";
import { signState, verifyState } from "@/lib/ghl/sso";
import { allPublisherConnects, listPublisherConnections, publisherConnect, publisherConnectUrl, syncPublisherAccounts } from "./connections";
import { activePublishers, publisherLabel } from "./publishers";
import {
	type ConnectAttachRequest,
	type ConnectAttachResult,
	LEGACY_DEFAULT_PUBLISHER,
	PublisherConnectError,
	type PublisherOwnAccount,
} from "./types";

export type ConnectLinkTarget =
	/** A stored connection: `c` is the publisher_connections id. */
	| { v: 1; k: "publisher"; u: string; c: string }
	/** A workspace `w` at publisher `p`, linked by signing in. */
	| { v: 1; k: "workspace"; u: string; p: string; w: string };

/**
 * The form workspace links had before publishers declared their sign-in flow:
 * `l` is a location of LEGACY_DEFAULT_PUBLISHER. Links already sent to clients
 * carry it, so it is still read; none is made.
 */
type LegacyWorkspaceTarget = { v: 1; k: typeof LEGACY_DEFAULT_PUBLISHER; u: string; l: string };

export interface OwnConnectLink {
	/** The publisher id. */
	service: string;
	/** The publisher's name. */
	serviceLabel: string;
	/** The profile or workspace name, for telling several apart. */
	name: string;
	url: string;
}

export function appOrigin(): string {
	return requireAppOrigin({}, "Connect links");
}

export function connectLinkToken(target: ConnectLinkTarget): string {
	return signState(target);
}

export function readConnectLinkToken(token: string | null | undefined): ConnectLinkTarget | null {
	const t = verifyState<ConnectLinkTarget | LegacyWorkspaceTarget>(token ? decodeURIComponent(token) : null);
	if (!t || t.v !== 1 || typeof t.u !== "string" || !t.u) return null;
	if (t.k === "publisher" && typeof t.c === "string" && t.c) return t;
	if (t.k === "workspace" && typeof t.p === "string" && t.p && typeof t.w === "string" && t.w) return t;
	if (t.k === LEGACY_DEFAULT_PUBLISHER && typeof t.l === "string" && t.l) {
		return { v: 1, k: "workspace", u: t.u, p: LEGACY_DEFAULT_PUBLISHER, w: t.l };
	}
	return null;
}

/** The sign-in flow a workspace link goes through, when its publisher is present here and declares one. */
function ownAccountOf(publisherId: string): PublisherOwnAccount | null {
	return publisherConnect(publisherId)?.ownAccount ?? null;
}

export function connectLinkUrl(token: string, origin = appOrigin()): string {
	return `${origin}/connect/own/${encodeURIComponent(token)}`;
}

/** One link per own connection: each stored connection whose publisher has a connect page, and each workspace linked by signing in. */
export async function ownConnectLinks(supabase: SupabaseClient, userId: string, origin = appOrigin()): Promise<OwnConnectLink[]> {
	const out: OwnConnectLink[] = [];
	const present = new Set(activePublishers().map((p) => p.id));
	const signIns = allPublisherConnects().filter((c) => present.has(c.publisher) && c.ownAccount?.workspaces);
	const [connections, workspaces] = await Promise.all([
		listPublisherConnections(supabase, userId).catch(() => []),
		Promise.all(
			signIns.map(async (c) => ({
				publisher: c.publisher,
				list: (await c.ownAccount?.workspaces?.({ userId }).catch(() => [])) ?? [],
			})),
		),
	]);
	for (const c of connections) {
		if (!publisherConnect(c.publisher)?.connectUrl) continue;
		out.push({
			service: c.publisher,
			serviceLabel: c.label,
			name: c.displayName,
			url: connectLinkUrl(connectLinkToken({ v: 1, k: "publisher", u: userId, c: c.id }), origin),
		});
	}
	for (const { publisher, list } of workspaces) {
		for (const w of list) {
			out.push({
				service: publisher,
				serviceLabel: publisherLabel(publisher),
				name: w.name,
				url: connectLinkUrl(connectLinkToken({ v: 1, k: "workspace", u: userId, p: publisher, w: w.id }), origin),
			});
		}
	}
	return out;
}

/** What the page shows: the service and name, or null when the connection is gone. */
export async function describeConnectLink(
	supabase: SupabaseClient,
	target: ConnectLinkTarget,
): Promise<{ service: string; serviceLabel: string; name: string; platforms: readonly string[] | null } | null> {
	if (target.k === "publisher") {
		const c = (await listPublisherConnections(supabase, target.u).catch(() => [])).find((x) => x.id === target.c);
		// The vendor's own page lists its platforms: one button.
		return c ? { service: c.publisher, serviceLabel: c.label, name: c.displayName, platforms: null } : null;
	}
	const own = ownAccountOf(target.p);
	const w = ((await own?.workspaces?.({ userId: target.u }, [target.w]).catch(() => [])) ?? [])[0];
	return w ? { service: target.p, serviceLabel: publisherLabel(target.p), name: w.name, platforms: own?.connectPlatforms ?? null } : null;
}

/**
 * Where to send the visitor: the service's connect page. For a workspace this
 * is the publisher's own page for one platform there (HighLevel: the Social
 * Planner's OAuth start on the person's own location).
 */
export async function startConnect(
	supabase: SupabaseClient,
	target: ConnectLinkTarget,
	opts: { platform?: string; returnUrl: string },
): Promise<{ redirect: string } | { html: string; contentType: string } | { error: string; status: number }> {
	if (target.k === "publisher") {
		try {
			return { redirect: await publisherConnectUrl(supabase, target.u, target.c, { returnUrl: opts.returnUrl }) };
		} catch (err) {
			return { error: err instanceof Error ? err.message : "Could not open the connect page.", status: 502 };
		}
	}
	const own = ownAccountOf(target.p);
	if (!own?.connectPage) return { error: "This service is no longer available here.", status: 404 };
	try {
		return await own.connectPage(target.w, opts, { userId: target.u });
	} catch (err) {
		if (err instanceof PublisherConnectError) return { error: err.message, status: err.status };
		throw err;
	}
}

/**
 * After the vendor's sign-in window closes: add what was signed in to. Only a
 * workspace whose publisher asks for it (`attachAccount`) has this step; for
 * the rest the sign-in itself adds the account, and this answers `null`.
 */
export async function attachAfterConnect(
	target: ConnectLinkTarget,
	opts: ConnectAttachRequest,
): Promise<ConnectAttachResult | { error: string; status: number } | null> {
	if (target.k !== "workspace") return null;
	const own = ownAccountOf(target.p);
	if (!own?.attachAccount) return null;
	try {
		return await own.attachAccount(target.w, opts, { userId: target.u });
	} catch (err) {
		if (err instanceof PublisherConnectError) return { error: err.message, status: err.status };
		throw err;
	}
}

/** After the visitor comes back: bring the new social accounts in. */
export async function importAfterConnect(supabase: SupabaseClient, target: ConnectLinkTarget): Promise<number> {
	if (target.k === "publisher") return (await syncPublisherAccounts(supabase, target.u, target.c)).imported ?? 0;
	return (await ownAccountOf(target.p)?.importWorkspace?.(target.w, { userId: target.u })) ?? 0;
}
