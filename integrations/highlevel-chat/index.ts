/**
 * "Ask our team" through HighLevel Conversations.
 * Server only. Core reaches it here: the app's own HighLevel webhook hands
 * message events on (app/api/ghl/webhooks/route.ts).
 */
export { isMessageEvent } from "./events";
export { handleMessageWebhook } from "./webhook";
