/**
 * HMAC tokens for the OBS Browser Source player.
 * Format: base64url(json).base64url(hmac). Purpose-locked to obs-player, and
 * signed with a key derived for OBS links only (lib/auth/capability-key.ts), so
 * a link is never itself a session cookie.
 */

import { capabilitySecret, capabilitySignatureValid, signCapabilityBody } from "@/lib/auth/capability-key";

export interface ObsPlayerTokenClaims {
	userId: string;
	playlistId: string;
	/** The link was made from a worker box's session: the session it opens stays a box's. */
	fromBox?: boolean;
	purpose: "obs-player";
	exp: number;
}

export const OBS_PLAYER_TOKEN_MAX_AGE_MS = 24 * 60 * 60 * 1000;
export const OBS_PLAYER_TOKEN_HARD_MAX_MS = 7 * 24 * 60 * 60 * 1000;

export function isObsPlayerAuthConfigured(): boolean {
	return capabilitySecret() !== null;
}

export function mintObsPlayerToken(input: {
	userId: string;
	playlistId: string;
	ttlMs?: number;
	fromBox?: boolean;
}): { token: string; claims: ObsPlayerTokenClaims } {
	const ttl = Math.min(
		Math.max(1_000, input.ttlMs ?? OBS_PLAYER_TOKEN_MAX_AGE_MS),
		OBS_PLAYER_TOKEN_HARD_MAX_MS,
	);
	const claims: ObsPlayerTokenClaims = {
		userId: input.userId,
		playlistId: input.playlistId,
		...(input.fromBox ? { fromBox: true } : {}),
		purpose: "obs-player",
		exp: Date.now() + ttl,
	};
	const body = Buffer.from(JSON.stringify(claims)).toString("base64url");
	return { token: `${body}.${signCapabilityBody("obs-player", body)}`, claims };
}

export function verifyObsPlayerToken(
	token: string | null | undefined,
): ObsPlayerTokenClaims | null {
	if (!token) return null;
	if (!isObsPlayerAuthConfigured()) return null;
	const [body, sig] = token.split(".");
	if (!body || !sig) return null;
	if (!capabilitySignatureValid("obs-player", body, sig)) return null;
	let claims: ObsPlayerTokenClaims;
	try {
		claims = JSON.parse(
			Buffer.from(body, "base64url").toString(),
		) as ObsPlayerTokenClaims;
	} catch {
		return null;
	}
	if (!claims.userId || !claims.playlistId) return null;
	if (claims.purpose !== "obs-player") return null;
	if (!claims.exp || Date.now() > claims.exp) return null;
	return claims;
}

export function mintObsPlayerUrl(opts: {
	appBaseUrl: string;
	userId: string;
	playlistId: string;
	ttlMs?: number;
	fromBox?: boolean;
}): { url: string; token: string; expiresAt: string } {
	const { token, claims } = mintObsPlayerToken(opts);
	const base = opts.appBaseUrl.replace(/\/$/, "");
	return {
		url: `${base}/live/obs/authorize?token=${encodeURIComponent(token)}`,
		token,
		expiresAt: new Date(claims.exp).toISOString(),
	};
}
