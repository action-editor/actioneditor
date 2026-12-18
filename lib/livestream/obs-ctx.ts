import type { McpToolContext } from "@/lib/mcp/types";
import {
	mintObsPlayerToken,
	verifyObsPlayerToken,
	type ObsPlayerTokenClaims,
} from "@/lib/livestream/obs-player-auth";
import { getServiceSupabase } from "@/lib/supabase/service";

export function obsContextFromToken(
	token: string | null | undefined,
): { ctx: McpToolContext; claims: ObsPlayerTokenClaims } | null {
	const claims = verifyObsPlayerToken(token);
	if (!claims) return null;
	return {
		claims,
		ctx: {
			userId: claims.userId,
			supabase: getServiceSupabase(),
		},
	};
}

export function maybeRefreshObsToken(
	claims: ObsPlayerTokenClaims,
): string | null {
	const remain = claims.exp - Date.now();
	if (remain > 2 * 60 * 60 * 1000) return null;
	try {
		return mintObsPlayerToken({
			userId: claims.userId,
			playlistId: claims.playlistId,
			fromBox: claims.fromBox === true,
		}).token;
	} catch {
		return null;
	}
}
