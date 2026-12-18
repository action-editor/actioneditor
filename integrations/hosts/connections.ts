/**
 * Connecting and disconnecting a "site_key" host such as a WordPress site
 * (POST/DELETE /api/hosts/connections; apps in integrations/hosts/apps.ts).
 *
 * The key is the site's identity; its URL is a claim. The OAuth token (scope
 * `host:connect`) proves only which Action Editor account is connecting.
 * It proves nothing about the site: OAuth clients are public and
 * self-registered, so a redirect URI on the site's origin can be registered
 * by anyone (and a sibling site on one origin has a genuine one). Until
 * 2026-11-17 that was taken as proof and any account could re-key a connected
 * URL, then sign launch tokens as the site and spend its linked users' plans.
 *
 * What proves a site now (integrations/hosts/proof.ts):
 *   - a pull proof: we GET the URL's proof route once and the site signs our
 *     challenge with the key being registered (only while its own connect is
 *     in flight: it must echo the `proof_nonce` from this very request);
 *   - for re-keying a row that is already verified: a `rotation_signature` by
 *     the row's current key over the new key, the site id and the URL.
 *
 * Rules (rows are one per (account, URL); a row's owner and URL never change):
 *   - New row: proof → verified; no proof → unverified (`verified_at` null),
 *     unless another account holds a verified row for the URL (409
 *     `site_verified_elsewhere`: an unverified claim never rides beside a
 *     verified one).
 *   - A verified claim (a successful proof) supersedes every other live row
 *     for the URL, verified or not: they are revoked and their links cleared.
 *     The connecting account's own row is updated (or created).
 *   - Own verified, live row, same key: settings only (name, account mode,
 *     role policy). New key: needs `rotation_signature` or a proof; without
 *     them, 409 `proof_required` and nothing changes (a stolen Action Editor
 *     session cannot swap a verified site's key).
 *   - Own verified row that was disconnected: reconnecting needs a proof.
 *   - Own unverified row: the same account may re-key or reconnect it
 *     without proof (it never carried more than that account's word, and it
 *     can hold no links); a proof verifies it.
 *   - Any key change clears every own-account link on the row; site
 *     sessions die on their key fingerprint (`kid`, integrations/hosts/session.ts).
 *
 * Body: { host_app (e.g. "wordpress"), site_url, public_key, site_billing?: boolean (default false), name?, account_mode?, role_policy?,
 *   proof_nonce?: 22–128 chars [A-Za-z0-9_-] (enables the pull proof),
 *   rotation_signature?: base64url Ed25519 by the current key }.
 */

import { isEd25519PublicKey } from "./launch-token";
import { rotationMessage, runSiteProof, type SiteProofDeps, verifySiteSignature } from "./proof";
import { getHostApp, type HostAppDefinition } from "./apps";
import {
	ACCOUNT_MODES,
	type HostAccountMode,
	type HostRolePolicy,
	type HostConnection,
	HostConnectionConflictError,
	type HostStore,
} from "./store";

export type SiteResult<T> = { ok: true; value: T } | { ok: false; status: number; error: string; message: string };

const err = (status: number, error: string, message: string) => ({ ok: false as const, status, error, message });

/** Drop ASCII control characters (the name is shown in the app). */
function stripControlChars(s: string): string {
	return [...s].filter((ch) => ch.charCodeAt(0) > 31 && ch.charCodeAt(0) !== 127).join("");
}

const ROLE_SLUG = /^[a-z0-9_-]{1,64}$/;
const MAX_ROLES = 50;
const MAX_MONTHLY_CREDITS = 10_000_000;

export function parseRolePolicy(raw: unknown): HostRolePolicy | null {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
	const entries = Object.entries(raw as Record<string, unknown>);
	if (entries.length > MAX_ROLES) return null;
	const out: HostRolePolicy = {};
	for (const [role, value] of entries) {
		if (!ROLE_SLUG.test(role)) return null;
		if (!value || typeof value !== "object" || Array.isArray(value)) return null;
		const credits = (value as Record<string, unknown>).monthlyCredits;
		if (credits === undefined || credits === null) {
			out[role] = {};
			continue;
		}
		if (typeof credits !== "number" || !Number.isInteger(credits) || credits < 0 || credits > MAX_MONTHLY_CREDITS) {
			return null;
		}
		out[role] = { monthlyCredits: credits };
	}
	return out;
}

export interface ConnectOutcome {
	site: HostConnection;
	created: boolean;
	/** A verified row of another account for this URL was superseded (revoked) by this connect. */
	ownerChanged: boolean;
	/** Whether the row is verified after this connect. */
	verified: boolean;
	/** Why the pull proof did not verify the row this time (null when it did, or none was needed). */
	proofError: string | null;
	/** The row's key changed (its own-account links were cleared). */
	rekeyed: boolean;
	/** Own-account links cleared on this row and on superseded rows. */
	linksCleared: number;
}

interface Settings {
	name: string | null;
	accountMode?: HostAccountMode;
	siteBilling?: boolean;
	rolePolicy?: HostRolePolicy;
}

type Parsed = { app: HostAppDefinition; siteUrl: string; publicKey: string; settings: Settings; nonce: unknown; rotationSignature: unknown };

function parseBody(body: Record<string, unknown>): SiteResult<Parsed> {
	const app = getHostApp(body.host_app);
	if (!app) return err(400, "invalid_host_app", "host_app must name a host app, e.g. \"wordpress\".");
	if (app.authMethod !== "site_key") {
		return err(400, "invalid_host_app", `${app.name} does not connect with a site key.`);
	}
	const siteUrl = app.normalizeExternalId(body.site_url);
	if (!siteUrl) {
		return err(400, "invalid_site_url", "site_url must be an https URL (http only for localhost or 127.0.0.1).");
	}
	if (!isEd25519PublicKey(body.public_key)) {
		return err(400, "invalid_public_key", "public_key must be a base64 Ed25519 public key (32 bytes).");
	}
	let name: string | null = null;
	if (body.name !== undefined && body.name !== null) {
		if (typeof body.name !== "string") return err(400, "invalid_name", "name must be a string.");
		name = stripControlChars(body.name).trim().slice(0, 200) || null;
	}
	let accountMode: HostAccountMode | undefined;
	if (body.account_mode !== undefined) {
		if (!ACCOUNT_MODES.includes(body.account_mode as HostAccountMode)) {
			return err(400, "invalid_account_mode", `account_mode must be one of: ${ACCOUNT_MODES.join(", ")}.`);
		}
		accountMode = body.account_mode as HostAccountMode;
	}
	let rolePolicy: HostRolePolicy | undefined;
	if (body.role_policy !== undefined) {
		const parsed = parseRolePolicy(body.role_policy);
		if (!parsed) {
			return err(400, "invalid_role_policy", "role_policy must map role slugs to { monthlyCredits?: non-negative integer }.");
		}
		rolePolicy = parsed;
	}
	let siteBilling: boolean | undefined;
	if (body.site_billing !== undefined) {
		if (typeof body.site_billing !== "boolean") return err(400, "invalid_site_billing", "site_billing must be true or false.");
		siteBilling = body.site_billing;
	}
	if (body.rotation_signature !== undefined && typeof body.rotation_signature !== "string") {
		return err(400, "invalid_rotation_signature", "rotation_signature must be a base64url string.");
	}
	return {
		ok: true,
		value: {
			app,
			siteUrl,
			publicKey: body.public_key as string,
			settings: { name, accountMode, siteBilling, rolePolicy },
			nonce: body.proof_nonce,
			rotationSignature: body.rotation_signature,
		},
	};
}

function settingsPatch(existing: HostConnection | null, s: Settings) {
	return {
		name: s.name ?? existing?.name ?? null,
		...(s.accountMode ? { accountMode: s.accountMode } : {}),
		...(s.siteBilling !== undefined ? { siteBilling: s.siteBilling } : {}),
		...(s.rolePolicy ? { rolePolicy: s.rolePolicy } : {}),
	};
}

const isLiveVerified = (s: HostConnection) => s.verifiedAt !== null && s.revokedAt === null;

export async function connectHost(
	store: HostStore,
	args: {
		userId: string;
		body: Record<string, unknown>;
		now: number;
		/** How to reach the site for the pull proof (injected; the route passes siteProofDeps()). */
		proof: SiteProofDeps;
	},
): Promise<SiteResult<ConnectOutcome>> {
	const parsed = parseBody(args.body);
	if (!parsed.ok) return parsed;
	const { app, siteUrl, publicKey, settings } = parsed.value;
	const { userId, now } = args;
	try {
		const rows = await store.listConnectionsByExternalId(app.id, siteUrl);
		const mine = rows.find((r) => r.ownerUserId === userId) ?? null;
		const verifiedElsewhere = rows.find((r) => r.ownerUserId !== userId && isLiveVerified(r)) ?? null;

		// 1. This account's live verified row with the same key: settings only.
		if (mine && isLiveVerified(mine) && mine.publicKey === publicKey) {
			const site = await store.updateConnection(mine.id, { ...settingsPatch(mine, settings), updatedAt: now });
			if (!site) return err(409, "conflict", "The site changed while connecting. Try again.");
			return ok(site, { created: false, verified: true });
		}

		// 2. Rotation: the current key signs the new one. Only for this account's
		// live verified row; it never moves a site to another account (a copied
		// key is not control of the URL) and never revives a disconnected one.
		if (mine && isLiveVerified(mine) && parsed.value.rotationSignature !== undefined) {
			const good = verifySiteSignature(
				mine.publicKey,
				rotationMessage(mine.id, siteUrl, publicKey),
				parsed.value.rotationSignature,
			);
			if (!good) {
				return err(
					403,
					"invalid_rotation_signature",
					"rotation_signature is not a signature by the site's current key over the new key. Nothing was changed.",
				);
			}
			const site = await store.updateConnection(mine.id, {
				...settingsPatch(mine, settings),
				publicKey,
				updatedAt: now,
			});
			if (!site) return err(409, "conflict", "The site changed while connecting. Try again.");
			const cleared = await store.clearConnectionLinks(mine.id);
			return ok(site, { created: false, verified: true, rekeyed: true, linksCleared: cleared });
		}

		// 3. Everything else may change who speaks for the URL: ask the URL.
		const proof = await runSiteProof(args.proof, { app, siteUrl, publicKey, nonce: parsed.value.nonce });

		if (proof.ok) {
			// A verified claim supersedes every other live row for the URL.
			let linksCleared = 0;
			let ownerChanged = false;
			for (const r of rows) {
				if (r.id === mine?.id || r.revokedAt !== null) continue;
				if (isLiveVerified(r)) ownerChanged = true;
				await store.updateConnection(r.id, { revokedAt: now, updatedAt: now });
				linksCleared += await store.clearConnectionLinks(r.id);
			}
			if (mine) {
				const rekeyed = mine.publicKey !== publicKey;
				const site = await store.updateConnection(mine.id, {
					...settingsPatch(mine, settings),
					publicKey,
					verifiedAt: now,
					meta: { ...mine.meta, ...proof.meta },
					revokedAt: null,
					updatedAt: now,
				});
				if (!site) return err(409, "conflict", "The site changed while connecting. Try again.");
				if (rekeyed) linksCleared += await store.clearConnectionLinks(mine.id);
				return ok(site, { created: false, ownerChanged, verified: true, rekeyed, linksCleared });
			}
			const site = await store.insertConnection({
				hostAppId: app.id,
				externalId: siteUrl,
				publicKey,
				ownerUserId: userId,
				...settingsPatch(null, settings),
				accountMode: settings.accountMode ?? "site_plus_own",
				siteBilling: settings.siteBilling ?? false,
				rolePolicy: settings.rolePolicy ?? {},
				createdAt: now,
				updatedAt: now,
				revokedAt: null,
				verifiedAt: now,
				meta: proof.meta,
			});
			return ok(site, { created: true, ownerChanged, verified: true, linksCleared });
		}

		// 4. No proof.
		if (mine && mine.verifiedAt !== null) {
			// A verified row (live with a new key, or disconnected) never changes on an account's word alone.
			return err(
				409,
				"proof_required",
				`This site is verified, so changing its key or reconnecting it needs proof from the site itself (${proof.error}). Nothing was changed.`,
			);
		}
		if (verifiedElsewhere) {
			return err(
				409,
				"site_verified_elsewhere",
				`Another Action Editor account has verified this site address. Connect from the site itself, reachable from the internet, to take it over (${proof.error}).`,
			);
		}
		if (mine) {
			const rekeyed = mine.publicKey !== publicKey;
			const site = await store.updateConnection(mine.id, {
				...settingsPatch(mine, settings),
				publicKey,
				revokedAt: null,
				updatedAt: now,
			});
			if (!site) return err(409, "conflict", "The site changed while connecting. Try again.");
			const linksCleared = rekeyed ? await store.clearConnectionLinks(mine.id) : 0;
			return ok(site, { created: false, verified: false, proofError: proof.error, rekeyed, linksCleared });
		}
		const site = await store.insertConnection({
			hostAppId: app.id,
			externalId: siteUrl,
			publicKey,
			ownerUserId: userId,
			...settingsPatch(null, settings),
			accountMode: settings.accountMode ?? "site_plus_own",
			siteBilling: settings.siteBilling ?? false,
			rolePolicy: settings.rolePolicy ?? {},
			createdAt: now,
			updatedAt: now,
			revokedAt: null,
			verifiedAt: null,
			meta: {},
		});
		return ok(site, { created: true, verified: false, proofError: proof.error });
	} catch (e) {
		if (e instanceof HostConnectionConflictError) {
			return err(409, "conflict", "Another connect for this site address finished first. Try again.");
		}
		throw e;
	}
}

function ok(
	site: HostConnection,
	o: Partial<Omit<ConnectOutcome, "site">> & { created: boolean; verified: boolean },
): SiteResult<ConnectOutcome> {
	return {
		ok: true,
		value: {
			site,
			created: o.created,
			ownerChanged: o.ownerChanged ?? false,
			verified: o.verified,
			proofError: o.proofError ?? null,
			rekeyed: o.rekeyed ?? false,
			linksCleared: o.linksCleared ?? 0,
		},
	};
}

/** Disconnect: only the owning account; the site row stays, marked revoked. */
export async function disconnectHost(
	store: HostStore,
	args: { userId: string; connectionId: unknown; now: number },
): Promise<SiteResult<{ connectionId: string }>> {
	if (typeof args.connectionId !== "string" || !args.connectionId) return err(400, "invalid_request", "connectionId is required.");
	const site = await store.getConnection(args.connectionId);
	// Another account's site answers like a missing one.
	if (!site || site.ownerUserId !== args.userId) return err(404, "not_found", "No such connected site.");
	if (site.revokedAt === null) await store.updateConnection(site.id, { revokedAt: args.now, updatedAt: args.now });
	return { ok: true, value: { connectionId: site.id } };
}
