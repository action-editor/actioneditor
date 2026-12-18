/**
 * Whether this site's own cloud shows as a place work can run: its cloud GPU for AI images, video,
 * talking scenes, street interviews and product 3D ("Cloud GPU" in Run on, "This site" in Settings →
 * AI Models → Where work runs, MCP `runOn: "cloud"`), and its cloud for transcription ("Cloud" beside
 * Transcribe). Pure and browser-safe.
 *
 * It shows only where someone could actually run the work on the site's shared cloud rather than an
 * account of their own:
 *   - the backend runs that kind of work (its lane, lib/mcp/job-lanes.ts), and
 *   - the site sells something that includes it (a plan on sale), or Free accounts get monthly cloud
 *     credits for it (`freeCloudCredits`, lib/site/settings.ts): then everyone sees it;
 *   - with neither, only accounts whose plan already includes cloud processing see it.
 * The site's owner can also hide the cloud GPU for everyone (`siteGpuChoice: "hide"`).
 *
 * The server works the offers out ({@link siteCloudOffer}) and puts them in the site's manifest
 * (`backend.cloud`, lib/site/manifest.ts); each page then reads them for its own account
 * ({@link siteGpuShown}).
 */

export const SITE_GPU_CHOICES = ["auto", "hide"] as const;
export type SiteGpuChoice = (typeof SITE_GPU_CHOICES)[number];

/** Who sees the site's cloud for one kind of work: everyone, only accounts whose plan includes cloud processing, or nobody. */
export const SITE_GPU_OFFERS = ["everyone", "entitled", "nobody"] as const;
export type SiteGpuOffer = (typeof SITE_GPU_OFFERS)[number];

/** The job lane the site's cloud GPU work runs on (lib/mcp/job-lanes.ts). */
export const SITE_GPU_LANE = "comfy";

/** The lanes a Run on menu offers the site's cloud for, each with the free-credit bucket it spends (lib/job/requirements.ts). */
export const SITE_CLOUD_LANES = { comfy: "comfy_generation", transcribe: "cloud_transcribe" } as const;
export type SiteCloudLane = keyof typeof SITE_CLOUD_LANES;
export type SiteCloudOffers = Record<SiteCloudLane, SiteGpuOffer>;

/**
 * One lane's offer: `serves`, the backend runs the lane; `sold`, a plan that includes cloud
 * processing is on sale; `credits`, Free accounts get monthly cloud credits; `hidden`, the owner
 * hid it for everyone.
 */
export function siteCloudOffer(site: { serves: boolean; sold: boolean; credits: boolean; hidden?: boolean }): SiteGpuOffer {
	if (site.hidden || !site.serves) return "nobody";
	return site.sold || site.credits ? "everyone" : "entitled";
}

/** The cloud GPU's offer: {@link siteCloudOffer} with the owner's {@link SiteGpuChoice}. */
export function siteGpuOffer(choice: SiteGpuChoice, site: { serves: boolean; sold: boolean; credits: boolean }): SiteGpuOffer {
	return siteCloudOffer({ ...site, hidden: choice === "hide" });
}

export function parseSiteGpuOffer(raw: unknown): SiteGpuOffer | null {
	return typeof raw === "string" && (SITE_GPU_OFFERS as readonly string[]).includes(raw) ? (raw as SiteGpuOffer) : null;
}

/** Whether one account sees the site's cloud for a lane with this offer; `cloud`, its plan includes cloud processing. */
export function siteGpuShown(offer: SiteGpuOffer, cloud: boolean): boolean {
	return offer === "everyone" || (offer === "entitled" && cloud);
}

/** The offers read from a manifest's `backend.cloud`; a lane missing or unreadable is "entitled". */
export function parseSiteCloudOffers(raw: unknown): SiteCloudOffers {
	const obj = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>) : {};
	const out = {} as SiteCloudOffers;
	for (const lane of Object.keys(SITE_CLOUD_LANES) as SiteCloudLane[]) out[lane] = parseSiteGpuOffer(obj[lane]) ?? "entitled";
	return out;
}

/**
 * What opens the site's cloud for one account that sees it: an account for a guest; for an account
 * without cloud processing, a plan, unless it has free credits left for the lane (`creditsLeft`, a
 * number while it spends credits; null or undefined, not known to have any). Undefined when it can
 * be picked.
 */
export function siteCloudUnlock(ctx: { guest: boolean; cloud: boolean; creditsLeft?: number | null }): "signup" | "upgrade" | undefined {
	if (ctx.guest) return "signup";
	if (ctx.cloud) return undefined;
	return typeof ctx.creditsLeft === "number" && ctx.creditsLeft > 0 ? undefined : "upgrade";
}
