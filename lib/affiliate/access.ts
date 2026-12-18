import type { AppRequest } from "@/src/web/http";
import { type AccountRequestAuth, authorizeAccountRequest } from "@/lib/auth/account-request";

export type AffiliateAuth = AccountRequestAuth;

/**
 * Affiliate programs belong to the person who made them: an API key or the
 * editor's session. There is no workspace scope: programs filed on the one
 * install were open to everyone.
 */
export function authorizeAffiliate(request: AppRequest): Promise<AffiliateAuth> {
	return authorizeAccountRequest(request);
}
