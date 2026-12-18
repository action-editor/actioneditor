import { EMBED_SERVICES } from "../embeds";
import { defineBlock } from "./define";

/**
 * Something from another service in a frame: only the services in
 * lib/pages/embeds.ts, each through its own player address, never an
 * arbitrary page on this site's domain.
 */
export const embedBlock = defineBlock({
	type: "embed",
	label: "Embed",
	summary: "A social post, player or form from X, Instagram, TikTok, YouTube and more",
	fields: [
		{ key: "url", label: "Link", kind: "embed", help: `A share link from ${EMBED_SERVICES.join(", ")}. For a map, use Google Maps → Share → Embed a map, and paste the address inside src="…". A social post must be public; paste its full link, not a short one.` },
		{ key: "title", label: "What it is", kind: "text", max: 120, help: "Read aloud by screen readers (for example: Booking calendar)." },
		{ key: "caption", label: "Caption", kind: "text", max: 240 },
	],
	empty: () => ({ url: "", title: "", caption: "" }),
});
