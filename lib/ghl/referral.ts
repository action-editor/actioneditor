/**
 * Our HighLevel referral link, for people who don't have HighLevel yet.
 *
 * Posting through the person's own HighLevel (its Social Planner) has no limit
 * on accounts, on any plan, Free or paid (lib/posting/connect-quota.ts counts
 * only accounts connected through our shared HighLevel). So wherever we offer
 * posting we point people at their own HighLevel first, and at this link when
 * they don't have one. It is an affiliate link: say so where it is shown.
 *
 * The other HighLevel link, affiliate.gohighlevel.com?sref=…, is for joining
 * HighLevel's affiliate program (AffiliateLinksPanel), not for signing up.
 */
export const HIGHLEVEL_REFERRAL_URL = "https://www.gohighlevel.com/?fp_ref=actioneditor";

/** Our Upload-Post referral link (an affiliate link: say so where it is shown). */
export const UPLOAD_POST_REFERRAL_URL = "https://upload-post.com/?ref=TDXZ8KPC";

/**
 * Starts connecting the person's own HighLevel (OAuth location chooser). The
 * route reads who is connecting from the session cookie, never from the URL.
 */
export const CONNECT_OWN_HIGHLEVEL_HREF = "/api/ghl/auth/start";
