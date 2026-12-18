/**
 * The user id inside an authorize URL's token payload.
 *
 * The signature is checked by the app when the page loads. This only reads the
 * payload so a box can refuse to open one user's Chrome with another user's
 * token. That would replace the cookie for every page in the profile, and the
 * first user's pipeline would then see the second user's files instead of
 * their own and the files shared with them.
 *
 * @param {string} authorizeUrl
 * @returns {string | null}
 */
export function userIdFromAuthorizeUrl(authorizeUrl) {
	try {
		const token = new URL(authorizeUrl).searchParams.get("token");
		if (!token) return null;
		const body = token.split(".")[0];
		if (!body) return null;
		const json = JSON.parse(Buffer.from(body, "base64url").toString("utf8"));
		return typeof json.userId === "string" && json.userId ? json.userId : null;
	} catch {
		return null;
	}
}
