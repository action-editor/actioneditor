/**
 * Public settings a browser needs (a PayPal client id, a Stripe publishable
 * key): the `PUBLIC_*` names. Pure and browser-safe.
 *
 * Next writes a `PUBLIC_*` value into the bundle when the app is built,
 * so one entered later on the setup page (lib/settings/store.ts) is not in
 * it. Code that reads a public setting therefore asks here, passing the built
 * value it would have read:
 *
 *   publicSetting("PUBLIC_PAYPAL_CLIENT_ID", process.env.PUBLIC_PAYPAL_CLIENT_ID)
 *
 * The built value wins. Without one, the server reads the value the setup
 * page stored (applied to `process.env` after the build), and the browser the
 * values the server handed it ({@link setPublicSettings}; the checkout sheet
 * gets them with the list of payment methods).
 */

const handed = new Map<string, string>();

/** Browser: take the public settings the server answered with. */
export function setPublicSettings(values: Record<string, string> | null | undefined): void {
	for (const [name, value] of Object.entries(values ?? {})) {
		if (!name.startsWith("PUBLIC_")) continue;
		const trimmed = typeof value === "string" ? value.trim() : "";
		if (trimmed) handed.set(name, trimmed);
		else handed.delete(name);
	}
}

/** The value of a public setting, or "" when it is set nowhere. `built` is the literal `process.env.PUBLIC_…` read. */
export function publicSetting(name: string, built: string | undefined): string {
	const fromBuild = built?.trim();
	if (fromBuild) return fromBuild;
	const fromServer = handed.get(name);
	if (fromServer) return fromServer;
	// On the server a stored value sits in the environment; read by a computed name, so the build leaves it alone.
	if (typeof window === "undefined" && typeof process !== "undefined") return process.env[name]?.trim() ?? "";
	return "";
}
