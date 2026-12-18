/**
 * FirstPromoter's public surface. FirstPromoter is the feed for HighLevel referral access: core
 * owns the referral rules and record (lib/ghl/referral-*), and nothing in core imports this
 * integration. Its route handler is in ./routes/.
 */
export { FIRSTPROMOTER_POSTBACK_PATH, recommendedPostbackUrls } from "./postbacks";
