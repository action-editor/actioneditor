/**
 * Reading what HighLevel's Social Planner answers after a platform sign-in:
 * the profiles, pages and channels the person may attach to a location
 * (GET /social-media-posting/oauth/<location>/<platform>/accounts/<accountId>).
 * Shared by the two places that attach one: our shared location
 * (app/api/social-connections) and a person's own location through a connect
 * link (integrations/highlevel/connect.ts).
 */

/**
 * HighLevel's sign-in window can end on another platform id than the one it was
 * opened with: `tiktok` goes through its TikTok Business sign-in and comes back
 * as `tiktok-business`. `platform` is the id we list, save and attach with (the
 * attach call and the location's accounts know only `tiktok`); `signedInAs` is
 * the id the sign-in's accounts are read under.
 */
export function signInPlatform(raw: string): { platform: string; signedInAs: string } {
	const signedInAs = raw.trim().toLowerCase();
	return { platform: signedInAs === "tiktok-business" ? "tiktok" : signedInAs, signedInAs };
}

/**
 * Given a platform and username/id, build a likely profile URL.
 *
 * GHL's OAuth discovery often only returns numeric page/account IDs
 * rather than public usernames. Since a numeric ID like "17841475649991391"
 * doesn't produce a valid URL on most platforms (Instagram, TikTok, etc.),
 * we only generate a link when we have a real human-readable username.
 *
 * YouTube is the exception — its `UC...` channel IDs are valid URL paths.
 */
function buildProfileUrl(
	platform: string,
	profile: { username?: string; website_url?: string; id?: string },
): string {
	const isNumericOnly = (s: string) => /^\d+$/.test(s);
	// A "real" username: non-empty, not purely numeric, not a long hex/UUID
	const isRealUsername = (s?: string): s is string =>
		!!s && !isNumericOnly(s) && !/^[0-9a-f-]{20,}$/i.test(s);

	const username = isRealUsername(profile.username) ? profile.username : "";

	switch (platform) {
		case "facebook":
			// Facebook page IDs (numeric) DO work, but GHL's id field is its
			// own internal ID, not the Facebook page ID.  Only use a real name/slug.
			return username ? `https://facebook.com/${username}` : "";
		case "instagram":
			return username ? `https://instagram.com/${username}` : "";
		case "linkedin":
			return username ? `https://linkedin.com/in/${username}` : "";
		case "tiktok":
			return username ? `https://tiktok.com/@${username}` : "";
		case "google":
			return ""; // Google Business Profile — no simple public URL
		case "youtube": {
			// YouTube channel IDs start with UC/UU — only those work in /channel/ URLs
			const isYtChannelId = profile.id && /^U[CU]/i.test(profile.id);
			if (isYtChannelId) return `https://youtube.com/channel/${profile.id}`;
			return username ? `https://youtube.com/@${username}` : "";
		}
		case "pinterest":
			return username
				? `https://pinterest.com/${username}`
				: profile.website_url || "";
		case "threads":
			return username ? `https://threads.net/@${username}` : "";
		case "bluesky":
			return username ? `https://bsky.app/profile/${username}` : "";
		default:
			return "";
	}
}

// ─── Profile extraction ─────────────────────────────────────────────────────

export interface ExtractedProfile {
	/** The platform-native profile/page/channel ID — required for attach */
	originId: string;
	/** The GHL-expected type for the attach body (profile, page, group, account, business) */
	attachType: string;
	/** Display name */
	name: string;
	/** Avatar URL */
	avatar: string;
	/** Raw GHL type (e.g. PINNER, PAGE, GROUP) */
	type: string;
	/** Username on the platform */
	username: string;
	/** Direct link to the profile page */
	profileUrl: string;
	/** Whether this item is already connected in GHL */
	isConnected: boolean;
}

/**
 * Extract ALL available profiles/pages/accounts from GHL's get-accounts
 * response. For platforms like Facebook this can return multiple pages +
 * groups; for Google it returns YouTube channels + GBP locations.
 *
 * Each entry includes the `originId` and `attachType` needed for the
 * attach endpoint.
 */
export function extractAllProfiles(
	platform: string,
	data: Record<string, unknown>,
): ExtractedProfile[] {
	const results = (data.results ?? data) as Record<string, unknown>;

	// Map well-known keys to their attach type.  For any unknown key
	// that contains an array of objects with an `id` field, fall back
	// to "account".
	const knownAttachTypes: Record<string, string> = {
		profile: "profile",
		pages: "page",
		groups: "group",
		accounts: "account",
		locations: "account",
		channels: "account",
	};

	const profiles: ExtractedProfile[] = [];

	// Dynamically scan ALL keys in results for arrays of objects
	for (const [key, value] of Object.entries(results)) {
		if (!Array.isArray(value) || value.length === 0) continue;

		const attachType = knownAttachTypes[key] ?? "account";

		for (const item of value) {
			if (typeof item !== "object" || item === null) continue;
			const p = item as Record<string, unknown>;
			const name = String(
				p.name || p.displayName || p.username || p.title || "",
			);
			const avatar = String(p.avatar || p.avatarUrl || p.thumbnail || "");
			const type = String(p.type || p.account_type || key);
			const originId = String(p.id || "");
			const username = String(p.username || p.name || "");
			const isConnected = Boolean(p.isConnected);
			const profileUrl = buildProfileUrl(platform, {
				username: String(p.username || ""),
				website_url: String(p.website_url || ""),
				id: String(p.id || ""),
			});

			if (originId) {
				profiles.push({
					originId,
					// TikTok lists both kinds under `profile`; the attach body has to say which.
					attachType: platform === "tiktok" && type === "business" ? "business" : attachType,
					name,
					avatar,
					type,
					username,
					profileUrl,
					isConnected,
				});
			}
		}
	}

	console.log(
		`[social-connections] extractAllProfiles(${platform}): results keys=[${Object.keys(results).join(",")}], found ${profiles.length} profiles`,
	);

	// If nothing was found in the arrays, try flat top-level fields
	if (profiles.length === 0) {
		const flat = data as Record<string, unknown>;
		const originId = String(flat.id || "");
		if (originId) {
			profiles.push({
				originId,
				attachType: "profile",
				name: String(flat.name || flat.displayName || flat.username || ""),
				avatar: String(flat.avatar || flat.avatarUrl || ""),
				type: String(flat.type || ""),
				username: String(flat.username || flat.name || ""),
				profileUrl: buildProfileUrl(platform, {
					username: String(flat.username || ""),
					website_url: String(flat.website_url || ""),
					id: originId,
				}),
				isConnected: Boolean(flat.isConnected),
			});
		}
	}

	return profiles;
}
