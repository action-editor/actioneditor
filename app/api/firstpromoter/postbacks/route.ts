/**
 * GET/POST /api/firstpromoter/postbacks: the FirstPromoter integration's postback receiver.
 * The handler is integrations/firstpromoter/routes/postbacks.ts. This file only re-exports it and
 * keeps the route segment config, which Next reads from here as a literal.
 */
export { GET, POST } from "@/integrations/firstpromoter/routes/postbacks";

