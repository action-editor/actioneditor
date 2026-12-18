/**
 * Who counts as an app admin: an address in the `ADMIN_EMAILS` list. The
 * users.is_campaign_admin flag that also made one was dropped with campaigns
 * (2026-12-02).
 *
 * Pure: the row is passed in.
 */
export function adminEmails(raw: string | undefined = process.env.ADMIN_EMAILS): Set<string> {
	return new Set(
		(raw ?? "")
			.split(",")
			.map((s) => s.trim().toLowerCase())
			.filter(Boolean),
	);
}

export function isAppAdmin(
	user: { email?: string | null } | null | undefined,
	emails: Set<string> = adminEmails(),
): boolean {
	if (!user) return false;
	const email = (user.email ?? "").trim().toLowerCase();
	return email.length > 0 && emails.has(email);
}

/**
 * Who may open the setup page and enter the install's payment and email keys
 * (lib/settings): only an address in `ADMIN_EMAILS`, the same list as
 * {@link isAppAdmin}. Kept apart so the two can differ again: whoever holds
 * the keys decides where the money goes.
 */
export function isInstallOwner(
	user: { email?: string | null } | null | undefined,
	emails: Set<string> = adminEmails(),
): boolean {
	const email = (user?.email ?? "").trim().toLowerCase();
	return email.length > 0 && emails.has(email);
}
