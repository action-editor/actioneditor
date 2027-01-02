/**
 * The site's own settings: what its operator chooses on the site page
 * (`/workspace/settings/site`). Plain
 * values, not secrets (keys stay in the environment or the encrypted
 * `integration_settings`, lib/settings/store.ts), one row per setting in
 * `site_settings`.
 *
 * Read synchronously ({@link siteSettings}) from a snapshot each server
 * instance loads when it starts and refreshes at most every
 * {@link REFRESH_MS} ({@link refreshSiteSettings}), so code deep in a request
 * reads them like a constant. Until the first load, and on a database that
 * cannot be reached, every setting has its default ({@link siteSettingsLoaded}
 * tells). The requests a new instance gets meanwhile wait for that first load.
 *
 * An environment variable still wins where one exists for a setting
 * (`GHL_SHARED_LOCATION_ID`), as stored keys do.
 */

import { MAX_EXTRA_LEARN_REMOTES, normalizeLearnRemote } from "@/lib/learn/sources";
import type { SupabaseClient } from "@supabase/supabase-js";
import { parseRailSections, type RailSectionId } from "@/lib/rail/sections";
import type { SupportChatAudience } from "@/lib/support-chat/access";
import { normalizeRefCode } from "@/lib/affiliates/types";
import {
	SITE_CLOUD_LANES,
	SITE_GPU_CHOICES,
	SITE_GPU_LANE,
	type SiteCloudLane,
	type SiteCloudOffers,
	type SiteGpuChoice,
	type SiteGpuOffer,
	siteCloudOffer,
	siteGpuOffer,
} from "@/lib/site/site-gpu";
import { plansOnSale } from "@/lib/plan/tiers";
import { type CloudRenderPlugin, type CloudRenderRule, parseCloudRenderPlugins } from "@/lib/site/plugin-cloud-render";
import { designIsEmpty, type SiteDesign, sanitizeSiteDesign } from "@/lib/site/design";
import { type SiteLinks, sanitizeSiteLinks } from "@/lib/site/links";
import { readOriginTrialToken } from "@/lib/site/origin-trial";
import { type PaidAccounts, parsePaidAccounts } from "@/lib/site/paid-accounts";
import { parseWayPrices, type WayPrices } from "@/lib/site/paid-ways";
import { isWorkflowPrice, parseWorkflowMeter, parseWorkflowPrices, type WorkflowMeter, type WorkflowPrices } from "@/lib/site/workflow-paid";
import { parseAiSteps, parseWorkflowMeters, type WorkflowMeters, type WrittenStep } from "@/lib/site/workflow-price-table";
import { standaloneSiteColors } from "@/lib/site/standalone-design";
import { setStandaloneSiteColors } from "@/lib/theme/standalone-page";

export const SITE_SETTINGS_TABLE = "site_settings";
const REFRESH_MS = 30_000;
/** How soon an instance that has read nothing yet tries again after a failed read. */
const FIRST_AGAIN_MS = 2_000;
/** How long a request waits at most for the first read of an instance, begun by another: a page opens without a database too. */
const FIRST_WAIT_MS = 3_000;

export type SignupMode = "open" | "closed";
export type OtherSitesMode = "none" | "listed" | "any";

export interface SiteSettings {
	/** The site's name, shown in its manifest and to people signing in from elsewhere. Null: the app's name. */
	name: string | null;
	/** Who may make an account: anyone, or nobody new (existing accounts, team seats and the site's owners still sign in). */
	signups: SignupMode;
	/** Whether people without an account may use the guest editor. */
	guests: boolean;
	/** Whether people may use this site's backend from another site's page (plan stage 6). */
	signInFromOtherSites: OtherSitesMode;
	/** Sites allowed when {@link signInFromOtherSites} is `listed`: bare hostnames. */
	listedSites: string[];
	/** Whether this site runs jobs on its own machines at all. Off: people run work on their own machines only. */
	backend: boolean;
	/** The job lanes the backend serves (lib/mcp/job-lanes.ts LANES). Null: every lane. */
	backendLanes: string[] | null;
	/**
	 * Whether "Cloud GPU" (this site's own machines) shows as a place AI images and video can run
	 * (lib/site/site-gpu.ts): "auto" wherever someone could run it there (the backend runs it, and a
	 * plan is on sale, Free accounts get cloud credits or their plan has cloud processing), "hide" never.
	 */
	siteGpuChoice: SiteGpuChoice;
	/**
	 * Whether Free accounts get their monthly cloud credits (lib/plan/trial-credits.ts). Off: nobody
	 * runs cloud work without a plan that includes it.
	 */
	freeCloudCredits: boolean;
	/**
	 * The HighLevel location every account without its own falls back to
	 * (My Files folders, hosted social accounts, the sign-up contact). Null:
	 * none, so those features need the person's own HighLevel.
	 */
	sharedHighLevelLocationId: string | null;
	/**
	 * Whether people may connect social accounts on the shared HighLevel
	 * location and post through it (lib/posting/hosted.ts). Off: they post
	 * through their own Upload-Post key or their own HighLevel.
	 */
	hostedPosting: boolean;
	/** The HighLevel user posts on the shared location are made as. Null: the built-in one. */
	hostedPostingUserId: string | null;
	/**
	 * This site's own Hugging Face OAuth app: its client id, for
	 * "Connect Hugging Face" (PKCE, no secret). Null: people connect with a token instead.
	 */
	huggingFaceOAuthClientId: string | null;
	/**
	 * Who may submit plugins to this site's directory: nobody but the owner, accounts of this site, or anyone. What
	 * anyone but the owner submits waits for the owner's review.
	 *
	 * Gates two seams: plugins sent to the directory
	 * (app/api/site/plugins/submit/route.ts, lib/site/plugin-directory-page.ts)
	 * and template packs (app/api/site/template-packs/route.ts, which also
	 * always asks for an account). Sent out in the manifest
	 * (lib/site/manifest.ts, `plugins.submissions`).
	 */
	pluginSubmissions: "off" | "members" | "anyone";
	/** Which installed plugins may run while this site holds the open work (D34). */
	pluginAllow: "directory" | "directory+actioneditor" | "any";
	/**
	 * Plugins in this site's own web editor (D35, stage P4): kept in the
	 * person's browser, without network or keys. Off: only the desktop app
	 * runs plugins.
	 *
	 * Gates everything a plugin adds to the web editor. Read by
	 * lib/site/browser-plugins-page.tsx, which puts a meta tag in the editor's
	 * pages for the editor to read (lib/desktop/browser-plugins-switch.ts), and
	 * told to other sites in the manifest (lib/site/manifest.ts,
	 * `plugins.inBrowser`).
	 */
	pluginsInBrowser: boolean;
	/**
	 * WebRTC in the pages of plugins in this site's web editor. Browsers do not
	 * yet enforce a policy that blocks it, so a plugin there can open a peer
	 * connection and send data out through it. "remove" takes the WebRTC
	 * objects out of the plugin's page before its code runs: a higher bar, not
	 * a wall. The desktop app is not affected.
	 */
	pluginBrowserWebRtc: "allow" | "remove";
	/**
	 * Every clip must render anywhere. A clip a plugin draws exists only where
	 * that plugin runs: not on cloud render machines, not on ShotStack. On:
	 * no plugin draws clips while this site holds the open work (clips made
	 * before become locked boxes, and an export that contains one is refused);
	 * clip kinds built into the editor are not affected. Off: a template with
	 * a plugin's clip renders only on a computer where that plugin is running.
	 *
	 * A plugin approved for cloud render ({@link pluginCloudRenderPlugins}) is
	 * the exception: its clips render in the editor and on this site's cloud
	 * machines, so it keeps drawing.
	 *
	 * Read in the editor through the manifest (lib/site/manifest.ts,
	 * `plugins.renderAnywhere`) by lib/desktop/plugin-allow.ts,
	 * lib/desktop/browser-plugins.ts and
	 * packages/actioneditor-editor/services/plugins/render-anywhere.ts. Read on
	 * the server by lib/site/plugin-cloud-render-server.ts: a template that is
	 * saved or opened carries a warning (`renderAnywhere` in the reply), and a
	 * template pack sent to the site is refused, when a clip needs a plugin
	 * that is not approved for cloud render. A ShotStack render refuses a
	 * plugin's clip whatever this says.
	 */
	pluginRenderAnywhere: boolean;
	/**
	 * Plugins on this site's cloud render machines. Off by default. On: a
	 * template whose clips need plugins that are all in
	 * {@link pluginCloudRenderPlugins} renders on a cloud editor, which loads
	 * those plugins first. Their code then runs on the site's machines, in the
	 * same sandboxed page as in the editor, with the drawing permissions only
	 * (CLOUD_RENDER_PLUGIN_PERMISSIONS, lib/desktop/plugin-permission-sets.ts).
	 * ShotStack never runs plugins, whatever this says.
	 *
	 * The rule and every decision made from it: lib/site/plugin-cloud-render.ts.
	 * Told to the editor in the manifest (`plugins.cloudRender`).
	 */
	pluginCloudRender: boolean;
	/**
	 * The plugins the owner approved for cloud render: each one version of a
	 * plugin from this site's own directory, fixed by its file's sha256. A new
	 * version needs a new approval. Nothing is approved while
	 * {@link pluginCloudRender} is off.
	 */
	pluginCloudRenderPlugins: CloudRenderPlugin[];
	/**
	 * When a person confirms a plugin's call on their signed-in account (stage
	 * P5, D40): "once" (switching it on is enough), "spend-post" (also each
	 * call that spends credits or posts) or "every" (each account call).
	 */
	pluginAccountConfirm: "once" | "spend-post" | "every";
	/**
	 * Whether other apps' pages (the WordPress plugin first) may open this
	 * site's editor at /host/editor, and /host/check with it.
	 * Off by default, everywhere.
	 */
	hostEditor: boolean;
	/**
	 * Whether the owner's own computer may run the app against this site's
	 * database through the gateway (lib/dev-site/gateway.ts,
	 * docs/local-development.md). Off by default: the gateway is not found.
	 */
	localDevelopment: boolean;
	/**
	 * The id of the one local development key the gateway accepts
	 * (lib/dev-site/key.ts). Not a secret. Null: no key works. Set by
	 * POST /api/site/dev-key.
	 */
	localDevelopmentKeyId: string | null;
	/**
	 * Whether a local development key may also run database updates
	 * (`pnpm db:push`, lib/dev-site/database.ts): SQL the published site does
	 * not ship. Off by default: the gateway refuses the setup function.
	 */
	localDevelopmentDatabase: boolean;
	/**
	 * The hosted search store (lib/store-hosting): whether other installs may
	 * use this site's turbopuffer through /api/store-gateway, each with a key
	 * made here and a prepaid balance. Off by default: the gateway answers 404
	 * and nothing of this site's store is reachable from outside.
	 */
	storeHosting: boolean;
	/**
	 * What the hosted store charges and gives free: the numbers of
	 * lib/store-hosting/pricing.ts StoreRates that differ from its defaults.
	 * Null: the defaults.
	 */
	storeHostingRates: Record<string, number> | null;
	/**
	 * Who pays for this site's own search store (lib/store-billing): "site"
	 * (the site does, and nobody's use is counted) or "users" (each account
	 * has a free allowance, then pays from its search storage balance).
	 */
	storeBilling: "site" | "users";
	/**
	 * With storeBilling "users": the prices and the free allowance for each
	 * account, the numbers of lib/store-hosting/pricing.ts StoreRates that
	 * differ from its defaults. Null: the defaults.
	 */
	storeUserRates: Record<string, number> | null;
	/**
	 * With storeBilling "users": what one bought cloud credit adds to an
	 * account's search storage balance, in millionths of a dollar, drawn when
	 * the balance runs out. 0: credits are not taken for search storage.
	 */
	storeCreditMicros: number;
	/**
	 * "Ask our team" in the Director: who may
	 * send a question to this site's team, which lands in its HighLevel
	 * Conversations inbox. "members": anyone with an account (a guest signs up
	 * first); "paid": any paid plan; "team": Team plans only. Off by default.
	 */
	supportChat: SupportChatAudience;
	/** Whether people who may not ask yet see how to (sign up or upgrade). Off: they see nothing. */
	supportChatInvite: boolean;
	/** The HighLevel location questions go to. Null: the shared location. */
	supportChatLocationId: string | null;
	/**
	 * The conversation provider id of this site's HighLevel app (developer
	 * portal → the app → Conversation providers). Null: questions are added as
	 * live chat messages.
	 */
	supportChatProviderId: string | null;
	/** Questions one account may send in 24 hours. 0: no limit. */
	supportChatDailyLimit: number;
	/**
	 * Whether a team reply is also emailed to the person when their editor has
	 * not checked the thread for 2 minutes. Replies sent by SMS or email are never
	 * emailed again.
	 */
	supportChatEmailAway: boolean;
	/**
	 * HighLevel's own chat widget on the landing page (its id from HighLevel →
	 * Sites → Chat Widget → Get Code), for people with no account. Its messages
	 * go to the operator's inbox by HighLevel. Never loaded in the editor. Null: off.
	 */
	supportChatWidgetId: string | null;
	/**
	 * The editor rail's sections that are on, in order.
	 * Null: all
	 * of them in the default order. Sections not built yet stay hidden.
	 */
	railSections: RailSectionId[] | null;
	/**
	 * Whether a new member's first community post waits for an owner's
	 * approval. On by default.
	 */
	communityApproveFirstPost: boolean;
	/** Whether a thread's author is emailed when someone replies (they can turn it off from the email). */
	communityReplyEmails: boolean;
	/**
	 * This site sends daily updates about plan pages, so the numbers of a plan's accounts can be read each
	 * week, one network a weekday, for plans whose own people switch it on (lib/business/plan-readings.ts).
	 * Off by default.
	 */
	planUpdates: boolean;
	/**
	 * A machine with nothing to do sends nothing for minutes at a time and is called when there is work for it
	 * (lib/fleet/quiet.ts). Off: every machine asks for work every 15 seconds. On by default; set in /admin → Machines.
	 */
	quietMachines: boolean;
	/**
	 * Steps of HighLevel workflows may run on this site's own machines and AI, for a price HighLevel charges
	 * (integrations/highlevel-workflows/paid.ts), once an agency allows it. Off by default: a step runs only
	 * on what its agency or location connected. It also turns `workflowPaidRunMicros` on, for every location. Set in
	 * /admin → Paid workflow runs, like the others below.
	 */
	workflowPaid: boolean;
	/** The meter those runs are charged on, made for them in this site's HighLevel app. Null: only steps with a meter of their own are offered. */
	workflowPaidMeter: WorkflowMeter | null;
	/** Meters that are one step's alone, so that an agency can add a markup of its own to it. Null: none is. */
	workflowPaidMeters: WorkflowMeters | null;
	/** What each part of a run costs (./workflow-paid.ts). A part with no price is not offered. Null: none is. */
	workflowPaidPrices: WorkflowPrices | null;
	/**
	 * What the run of a workflow itself costs, in millionths of a dollar: once, however many steps of this site's are in it,
	 * and whatever they run on, so also on somebody's own machines and keys (./workflow-price-table.ts runFee). An order in
	 * another way than HighLevel's pays it as well, within its one price. Null: nothing.
	 */
	workflowPaidRunMicros: number | null;
	/** The meter that is charged on. Null: `workflowPaidMeter`. */
	workflowPaidRunMeter: WorkflowMeter | null;
	/**
	 * Which of the steps that are written (captions, clip ideas, translations) one of this site's AI accounts writes, for a
	 * price of its own, whichever way the run is sold. This site's own open models write the others on its machines, for the
	 * machine's price. Empty by default.
	 */
	workflowPaidAiSteps: WrittenStep[];
	/** The most one agency may have started and not yet paid, in millionths of a dollar; a new run past it is refused. */
	workflowPaidUnpaidMicros: number;
	/**
	 * Which of the same runs are sold in another way than HighLevel's workflows (over x402), and for how much
	 * (./paid-ways.ts). Null: none is. It does not depend on `workflowPaid`, which is HighLevel's.
	 */
	workflowPaidWays: WayPrices | null;
	/**
	 * This site's own accounts for those runs, when it has more than one: in which order they are tried, which jobs keep to
	 * some of them, and what each is for (./paid-accounts.ts). Null: nothing is set, and the first that can is used.
	 */
	workflowPaidAccounts: PaidAccounts | null;
	/**
	 * Whether Training and Community also show Action Editor's own courses and boards
	 * (actioneditor.com), which members open by linking their account there.
	 * On by default; never on actioneditor.com itself.
	 */
	actionEditorSource: boolean;
	/**
	 * More sites whose training and community this site shows after its own
	 * (lib/learn/sources.ts), as `https://host` origins of public host names,
	 * at most eight. Each speaks the same /api/training and /api/community
	 * protocol; a member links an account there to open what they bought or
	 * to post. Empty: none.
	 *
	 * Each becomes a `remote:<host>` entry of the training and community
	 * sources (lib/learn/sources.ts): read by lib/learn/link.ts
	 * (`extraLearnRemotes`), set through app/api/community/admin/route.ts. A
	 * remote is added here as data, never as a host name in code.
	 */
	learnRemotes: string[];
	/**
	 * This site's affiliate program:
	 * the percent of a referred buyer's access purchase paid to whoever
	 * referred them. 0: off (no Earnings tab offer, nothing recorded).
	 */
	affiliatePercent: number;
	/** Days a referral waits before it can be paid (the refund window). */
	affiliateHoldDays: number;
	/**
	 * The owner's own referral code on actioneditor.com. A purchase of Action
	 * Editor's unlock started from this site carries it, so the owner earns
	 * Action Editor's commission. Null: none.
	 */
	actionEditorReferralCode: string | null;
	/**
	 * Whether signed-in members may make their own page at /u/<handle>.
	 * On by default. Off: no new
	 * pages and every member page answers "This page isn't available"; nothing
	 * is deleted.
	 */
	memberPages: boolean;
	/** Page names no member may take, besides the built-in list (lib/pages/handles.ts RESERVED_HANDLES). */
	reservedHandles: string[];
	/**
	 * Which install's shared page kinds this one follows:
	 * null is
	 * www.actioneditor.com (layered settings D2), "none" follows nobody, else
	 * another install's host name.
	 */
	followSite: string | null;
	/** This install publishes its saved page kinds at /.well-known/action-editor/shared. On by default. */
	sharePageKinds: boolean;
	/** Page kinds whose shared settings are a security fix: following installs apply them on their own (layered settings D3). */
	securityPageKinds: string[];
	/**
	 * The site's colours, fonts, logo and icons, set in /admin → Design
	 * (lib/site/design.ts). Null: the built-in look.
	 * Colours that read poorly are the owner's choice: the Design tab warns, nothing refuses them.
	 */
	design: SiteDesign | null;
	/** The design "Back to the built-in look" replaced, for the Design tab to bring back. Null: none. */
	designSetAside: SiteDesign | null;
	/**
	 * Download and "other places to run it" links, set in /admin → Links
	 * (lib/site/links.ts) and shown as icons in the account panel. Null: none.
	 */
	links: SiteLinks | null;
	/**
	 * This site's own public address (`https://www.example.com`): what links that leave the app,
	 * emails and forwarded domains point at (lib/site/app-origin.ts). `PUBLIC_APP_URL` comes before
	 * it. With neither: the address each request came in on.
	 */
	address: string | null;
	/**
	 * Other domains pointed at this site whose pages forward to {@link address}
	 * (lib/site/forward-hosts.ts): an old name, a spare spelling. Their /api, worker and embed
	 * addresses keep answering in place.
	 */
	forwardHosts: string[];
	/**
	 * Tokens of Chrome's origin trials this site is registered for (lib/site/origin-trial.ts), sent with the app's
	 * pages. `WebMCP` lets an AI in Chrome find the editor's tools by itself (lib/agent-bridge/web-mcp.ts).
	 */
	originTrialTokens: string[];
	/** The address people write to for help, shown on the site's own pages. Null: none shown. */
	supportEmail: string | null;
	/** The site's newsletter (BeeHiiv): its sign-up page and the list and automations the app writes to. Null: none. */
	newsletter: SiteNewsletter | null;
}

/** {@link SiteSettings.newsletter}. Every part is optional; what is missing is simply not used. */
export interface SiteNewsletter {
	/** The newsletter's public sign-up page. */
	url?: string;
	/** BeeHiiv publication id (`pub_…`). */
	beehiivPublicationId?: string;
	/** BeeHiiv automations for HighLevel affiliate referrals (`aut_…`). */
	welcomeAutomationId?: string;
	unpaidAutomationId?: string;
	graceAutomationId?: string;
	failedBillingAutomationId?: string;
	/** The BeeHiiv automation that thanks somebody for a purchase (lib/payments/purchase-email.ts). None: the site sends that email itself. */
	purchaseAutomationId?: string;
}

const NEWSLETTER_IDS = ["beehiivPublicationId", "welcomeAutomationId", "unpaidAutomationId", "graceAutomationId", "failedBillingAutomationId", "purchaseAutomationId"] as const;

/** Pure: a clean {@link SiteNewsletter}, null for an empty one, undefined for a bad value. */
export function sanitizeSiteNewsletter(raw: unknown): SiteNewsletter | null | undefined {
	if (raw === null) return null;
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
	const input = raw as Record<string, unknown>;
	const out: SiteNewsletter = {};
	if (typeof input.url === "string" && input.url.trim()) {
		const origin = httpsAddress(input.url, true);
		if (!origin) return undefined;
		out.url = origin;
	}
	for (const key of NEWSLETTER_IDS) {
		const value = input[key];
		if (value === undefined || value === null || value === "") continue;
		if (typeof value !== "string" || !/^[A-Za-z0-9_-]{4,80}$/.test(value.trim())) return undefined;
		out[key] = value.trim();
	}
	return Object.keys(out).length ? out : null;
}

/** Pure: an https address as typed. With `keepPath` the whole URL, else its origin. Null when it is not one. */
function httpsAddress(raw: string, keepPath = false): string | null {
	const value = raw.trim();
	try {
		const url = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`);
		if (url.protocol !== "https:" || url.username || url.password) return null;
		return keepPath ? url.toString() : url.origin;
	} catch {
		return null;
	}
}


export const SITE_SETTING_DEFAULTS: Readonly<SiteSettings> = Object.freeze({
	name: null,
	signups: "open",
	guests: true,
	signInFromOtherSites: "none",
	listedSites: [],
	backend: true,
	backendLanes: null,
	siteGpuChoice: "auto",
	freeCloudCredits: true,
	sharedHighLevelLocationId: null,
	hostedPosting: false,
	hostedPostingUserId: null,
	huggingFaceOAuthClientId: null,
	pluginSubmissions: "off",
	pluginAllow: "directory+actioneditor",
	pluginsInBrowser: false,
	pluginBrowserWebRtc: "allow",
	pluginRenderAnywhere: false,
	pluginCloudRender: false,
	pluginCloudRenderPlugins: [],
	pluginAccountConfirm: "spend-post",
	hostEditor: false,
	localDevelopment: false,
	localDevelopmentKeyId: null,
	localDevelopmentDatabase: false,
	storeHosting: false,
	storeHostingRates: null,
	storeBilling: "site",
	storeUserRates: null,
	storeCreditMicros: 0,
	supportChat: "off",
	supportChatInvite: true,
	supportChatLocationId: null,
	supportChatProviderId: null,
	supportChatDailyLimit: 10,
	supportChatEmailAway: true,
	supportChatWidgetId: null,
	railSections: null,
	communityApproveFirstPost: true,
	communityReplyEmails: true,
	planUpdates: false,
	quietMachines: true,
	workflowPaid: false,
	workflowPaidMeter: null,
	workflowPaidMeters: null,
	workflowPaidPrices: null,
	workflowPaidRunMicros: null,
	workflowPaidRunMeter: null,
	workflowPaidAiSteps: [],
	workflowPaidUnpaidMicros: 50_000_000,
	workflowPaidWays: null,
	workflowPaidAccounts: null,
	actionEditorSource: true,
	learnRemotes: [],
	affiliatePercent: 0,
	affiliateHoldDays: 30,
	actionEditorReferralCode: null,
	memberPages: true,
	reservedHandles: [],
	followSite: null,
	sharePageKinds: true,
	securityPageKinds: [],
	design: null,
	designSetAside: null,
	links: null,
	address: null,
	forwardHosts: [],
	originTrialTokens: [],
	supportEmail: null,
	newsletter: null,
});

export type SiteSettingName = keyof SiteSettings;
export const SITE_SETTING_NAMES = Object.keys(SITE_SETTING_DEFAULTS) as SiteSettingName[];

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
const LOCATION_ID = /^[A-Za-z0-9]{8,64}$/;
const CHAT_WIDGET_ID = /^[A-Za-z0-9_-]{8,64}$/;

/** Pure: the setting's value when `raw` is a valid one, else undefined. */
export function parseSiteSetting<K extends SiteSettingName>(name: K, raw: unknown): SiteSettings[K] | undefined {
	const ok = (v: unknown) => v as SiteSettings[K];
	switch (name) {
		case "name": {
			if (raw === null) return ok(null);
			if (typeof raw !== "string") return undefined;
			// One line: it also stands in the subject and the sender of emails.
			const v = raw.replace(/[\s\p{Cc}]+/gu, " ").trim().slice(0, 80);
			return ok(v || null);
		}
		case "signups":
			return raw === "open" || raw === "closed" ? ok(raw) : undefined;
		case "signInFromOtherSites":
			return raw === "none" || raw === "listed" || raw === "any" ? ok(raw) : undefined;
		case "guests":
		case "backend":
		case "freeCloudCredits":
		case "hostedPosting":
		case "pluginsInBrowser":
		case "pluginRenderAnywhere":
		case "pluginCloudRender":
		case "hostEditor":
		case "localDevelopment":
		case "localDevelopmentDatabase":
		case "storeHosting":
		case "supportChatInvite":
		case "supportChatEmailAway":
		case "communityApproveFirstPost":
		case "communityReplyEmails":
		case "planUpdates":
		case "quietMachines":
		case "workflowPaid":
		case "actionEditorSource":
		case "memberPages":
		case "sharePageKinds":
			return typeof raw === "boolean" ? ok(raw) : undefined;
		case "storeBilling":
			return raw === "site" || raw === "users" ? ok(raw) : undefined;
		case "storeCreditMicros":
			return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 1e9 ? ok(Math.round(raw)) : undefined;
		case "workflowPaidMeter":
		case "workflowPaidRunMeter":
			return ok(parseWorkflowMeter(raw));
		case "workflowPaidMeters":
			return ok(parseWorkflowMeters(raw));
		case "workflowPaidPrices":
			return ok(parseWorkflowPrices(raw));
		case "workflowPaidRunMicros":
			return raw === null || isWorkflowPrice(raw) ? ok(raw) : undefined;
		case "workflowPaidAiSteps":
			return ok(parseAiSteps(raw));
		case "workflowPaidUnpaidMicros":
			return typeof raw === "number" && Number.isInteger(raw) && raw > 0 && raw <= 1e11 ? ok(raw) : undefined;
		case "workflowPaidWays":
			return ok(parseWayPrices(raw));
		case "workflowPaidAccounts":
			return ok(parsePaidAccounts(raw));
		case "storeUserRates":
		case "storeHostingRates": {
			if (raw === null) return ok(null);
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
			// Numbers only, under the names the pricing knows; what each may be is checked where it is read (readStoreRates).
			const out: Record<string, number> = {};
			for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
				if (!/^[a-zA-Z]{3,40}$/.test(key) || typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
				out[key] = value;
			}
			return ok(Object.keys(out).length ? out : null);
		}
		case "followSite": {
			if (raw === null || raw === "") return ok(null);
			if (typeof raw !== "string") return undefined;
			const v = raw.trim().toLowerCase();
			return v === "none" || HOST.test(v) ? ok(v) : undefined;
		}
		case "securityPageKinds": {
			if (!Array.isArray(raw) || raw.some((k) => typeof k !== "string")) return undefined;
			return ok([...new Set((raw as string[]).filter((k) => ["member", "promotion", "ugc"].includes(k)))]);
		}
		case "reservedHandles": {
			if (!Array.isArray(raw) || raw.some((h) => typeof h !== "string")) return undefined;
			const words = (raw as string[]).map((h) => h.trim().toLowerCase()).filter(Boolean);
			if (words.some((h) => !/^[a-z0-9-]{1,30}$/.test(h))) return undefined;
			return ok([...new Set(words)].slice(0, 500));
		}
		case "localDevelopmentKeyId": {
			if (raw === null || raw === "") return ok(null);
			return typeof raw === "string" && /^[a-f0-9]{32}$/.test(raw) ? ok(raw) : undefined;
		}
		case "learnRemotes": {
			if (!Array.isArray(raw)) return undefined;
			const origins = raw.map((o) => normalizeLearnRemote(o));
			// One bad address refuses the save: the owner should see it, not find it dropped.
			if (origins.some((o) => o === null)) return undefined;
			const unique = [...new Set(origins as string[])];
			return unique.length <= MAX_EXTRA_LEARN_REMOTES ? ok(unique) : undefined;
		}
		case "listedSites": {
			if (!Array.isArray(raw)) return undefined;
			const hosts = raw.map((h) => (typeof h === "string" ? h.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "") : ""));
			if (hosts.some((h) => !HOST.test(h))) return undefined;
			return ok([...new Set(hosts)].slice(0, 100));
		}
		case "backendLanes": {
			if (raw === null) return ok(null);
			if (!Array.isArray(raw) || raw.some((l) => typeof l !== "string" || !/^[a-z_]{1,32}$/.test(l))) return undefined;
			return ok([...new Set(raw as string[])]);
		}
		case "sharedHighLevelLocationId": {
			if (raw === null || raw === "") return ok(null);
			return typeof raw === "string" && LOCATION_ID.test(raw.trim()) ? ok(raw.trim()) : undefined;
		}
		case "hostedPostingUserId": {
			if (raw === null || raw === "") return ok(null);
			return typeof raw === "string" && LOCATION_ID.test(raw.trim()) ? ok(raw.trim()) : undefined;
		}
		case "huggingFaceOAuthClientId": {
			if (raw === null || raw === "") return ok(null);
			return typeof raw === "string" && /^[A-Za-z0-9-]{8,64}$/.test(raw.trim()) ? ok(raw.trim()) : undefined;
		}
		case "siteGpuChoice":
			// "show" was a choice before nothing could show where nobody could run it.
			if (raw === "show") return ok("auto");
			return typeof raw === "string" && (SITE_GPU_CHOICES as readonly string[]).includes(raw) ? ok(raw) : undefined;
		case "pluginSubmissions":
			return raw === "off" || raw === "members" || raw === "anyone" ? ok(raw) : undefined;
		case "pluginBrowserWebRtc":
			return raw === "allow" || raw === "remove" ? ok(raw) : undefined;
		case "pluginAccountConfirm":
			return raw === "once" || raw === "spend-post" || raw === "every" ? ok(raw) : undefined;
		case "supportChat":
			return raw === "off" || raw === "members" || raw === "paid" || raw === "team" ? ok(raw) : undefined;
		case "supportChatLocationId": {
			if (raw === null || raw === "") return ok(null);
			return typeof raw === "string" && LOCATION_ID.test(raw.trim()) ? ok(raw.trim()) : undefined;
		}
		case "supportChatProviderId": {
			if (raw === null || raw === "") return ok(null);
			return typeof raw === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(raw.trim()) ? ok(raw.trim()) : undefined;
		}
		case "supportChatWidgetId": {
			if (raw === null || raw === "") return ok(null);
			return typeof raw === "string" && CHAT_WIDGET_ID.test(raw.trim()) ? ok(raw.trim()) : undefined;
		}
		case "affiliatePercent":
			return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 90 ? ok(raw) : undefined;
		case "affiliateHoldDays":
			return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 365 ? ok(raw) : undefined;
		case "actionEditorReferralCode": {
			if (raw === null || raw === "") return ok(null);
			const code = normalizeRefCode(raw);
			return code ? ok(code) : undefined;
		}
		case "supportChatDailyLimit":
			return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 && raw <= 100 ? ok(raw) : undefined;
		case "railSections":
			return parseRailSections(raw) as SiteSettings[K] | undefined;
		case "pluginCloudRenderPlugins": {
			// One bad entry refuses the save: the owner should see it, not find an approval dropped.
			const plugins = parseCloudRenderPlugins(raw);
			return plugins ? ok(plugins) : undefined;
		}
		case "pluginAllow":
			return raw === "directory" || raw === "directory+actioneditor" || raw === "any" ? ok(raw) : undefined;
		case "design":
		case "designSetAside": {
			if (raw === null) return ok(null);
			const design = sanitizeSiteDesign(raw);
			if (!design) return undefined;
			return ok(designIsEmpty(design) ? null : design);
		}
		case "links": {
			if (raw === null) return ok(null);
			const links = sanitizeSiteLinks(raw);
			if (!links) return undefined;
			return ok(Object.keys(links).length ? links : null);
		}
		case "address": {
			if (raw === null || raw === "") return ok(null);
			if (typeof raw !== "string") return undefined;
			const address = httpsAddress(raw);
			return address ? ok(address) : undefined;
		}
		case "forwardHosts": {
			if (!Array.isArray(raw)) return undefined;
			const hosts = raw.map((h) => (typeof h === "string" ? h.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/\/.*$/, "") : ""));
			if (hosts.some((h) => !HOST.test(h))) return undefined;
			return ok([...new Set(hosts)].slice(0, 50));
		}
		case "originTrialTokens": {
			if (!Array.isArray(raw) || raw.length > 10) return undefined;
			if (raw.some((token) => typeof token !== "string" || !readOriginTrialToken(token))) return undefined;
			return ok([...new Set(raw as string[])]);
		}
		case "supportEmail": {
			if (raw === null || raw === "") return ok(null);
			if (typeof raw !== "string") return undefined;
			const v = raw.trim().toLowerCase();
			return /^[^\s@<>"]{1,64}@[a-z0-9.-]{1,190}\.[a-z]{2,63}$/.test(v) ? ok(v) : undefined;
		}
		case "newsletter": {
			const newsletter = sanitizeSiteNewsletter(raw);
			return newsletter === undefined ? undefined : ok(newsletter);
		}
		default:
			return undefined;
	}
}

/** Pure: the settings the rows give, each invalid or missing one at its default. */
export function siteSettingsFromRows(rows: readonly { key: string; value: unknown }[]): SiteSettings {
	const out: SiteSettings = { ...SITE_SETTING_DEFAULTS, listedSites: [] };
	for (const row of rows) {
		if (!(SITE_SETTING_NAMES as string[]).includes(row.key)) continue;
		const name = row.key as SiteSettingName;
		const value = parseSiteSetting(name, row.value);
		if (value !== undefined) (out as unknown as Record<string, unknown>)[name] = value;
	}
	return out;
}

let snapshot: SiteSettings = { ...SITE_SETTING_DEFAULTS, listedSites: [] };

// Pages sent as HTML strings and emails' buttons read the site's design from the snapshot (lib/theme/standalone-page.ts).
setStandaloneSiteColors(() => standaloneSiteColors(snapshot.design));
let loadedAt = 0;
let triedAt = 0;
let loading: Promise<void> | null = null;
/** How many reads are going on. More than one only where each request makes its own ({@link ON_WORKERS}). */
let reading = 0;

/**
 * On Cloudflare Workers a request cannot wait on I/O another request began,
 * and I/O left running when its request ends may never finish. There each
 * read belongs to the request that asks for it: no shared promise, no
 * background refresh (the server reads before each request, src/server.ts).
 */
const ON_WORKERS = typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers";

/**
 * The site's settings as last loaded (defaults before the first load). A
 * snapshot older than {@link REFRESH_MS} is refreshed in the background, so
 * the next read sees a change.
 */
export function siteSettings(): Readonly<SiteSettings> {
	if (!ON_WORKERS && Date.now() - Math.max(loadedAt, triedAt) >= REFRESH_MS && !loading && canReadDatabase()) void refreshSiteSettings();
	return snapshot;
}

/** Only where a database is configured: tests and builds read defaults quietly. */
function canReadDatabase(env: Record<string, string | undefined> = process.env): boolean {
	return Boolean((env.SUPABASE_URL || env.PUBLIC_SUPABASE_URL) && (env.SUPABASE_SERVICE_ROLE_KEY || env.AE_SUPABASE_SERVICE_ROLE_KEY));
}

/** Whether the settings have been read from the database by this instance. */
export function siteSettingsLoaded(): boolean {
	return loadedAt > 0;
}

/** Tests and the save action: put a snapshot in place. */
export function setSiteSettingsSnapshot(next: SiteSettings): void {
	snapshot = devSiteSettingsOverride(next);
	loadedAt = Date.now();
}

/**
 * Development only: `AE_DEV_SITE_SETTINGS` (a JSON object of settings) laid
 * over what the database holds, so a local server can try a setting without
 * changing the real site's. Each value is checked like a saved one; a wrong
 * one is left out. Ignored when NODE_ENV is "production".
 */
export function devSiteSettingsOverride(base: SiteSettings, env: Record<string, string | undefined> = process.env): SiteSettings {
	const raw = env.AE_DEV_SITE_SETTINGS;
	if (!raw || env.NODE_ENV === "production") return base;
	let given: unknown;
	try {
		given = JSON.parse(raw);
	} catch {
		return base;
	}
	if (!given || typeof given !== "object" || Array.isArray(given)) return base;
	const out = { ...base } as unknown as Record<string, unknown>;
	for (const [key, value] of Object.entries(given)) {
		if (!(SITE_SETTING_NAMES as string[]).includes(key)) continue;
		const parsed = parseSiteSetting(key as SiteSettingName, value);
		if (parsed !== undefined) out[key] = parsed;
	}
	return out as unknown as SiteSettings;
}

/** `work`, which never rejects, or the time given, whichever ends first. */
function atMost(work: Promise<void>, ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer = setTimeout(resolve, ms);
		void work.then(() => {
			clearTimeout(timer);
			resolve();
		});
	});
}

/**
 * Read the table when the snapshot is older than {@link REFRESH_MS} (or
 * always, with `force`). Never throws: a failure keeps the last snapshot and
 * logs. While nothing was read yet the snapshot is not this site's but the
 * defaults, so a request that comes during the first read waits for it too.
 */
export async function refreshSiteSettings(opts: { force?: boolean; supabase?: SupabaseClient } = {}): Promise<void> {
	const none = loadedAt === 0 && canReadDatabase();
	const firstIsOn = none && reading > 0;
	if (!opts.force && !firstIsOn && Date.now() - Math.max(loadedAt, triedAt) < (none ? FIRST_AGAIN_MS : REFRESH_MS)) return;
	if (loading && !ON_WORKERS) return firstIsOn ? atMost(loading, FIRST_WAIT_MS) : loading;
	triedAt = Date.now();
	reading += 1;
	const read = readSiteSettings(opts.supabase).then(() => {
		reading -= 1;
		if (loading === read) loading = null;
	});
	if (!ON_WORKERS) loading = read;
	return firstIsOn ? atMost(read, FIRST_WAIT_MS) : read;
}

let sharedLocationSynced = false;

/**
 * Tell the database the shared HighLevel location this server was given
 * (`GHL_SHARED_LOCATION_ID`), so its storage-count trigger counts the same
 * location the app does (`public.sync_shared_ghl_location_id`, migration
 * supabase/schema.sql). At most once per server instance, and only
 * when the variable is set: an instance without it cannot clear the mirror.
 * Errors are ignored (before that migration the function does not exist).
 */
export async function syncSharedGhlLocationIdOnce(
	supabase: SupabaseClient,
	env: Record<string, string | undefined> = process.env,
): Promise<void> {
	if (sharedLocationSynced) return;
	const fromEnv = env.GHL_SHARED_LOCATION_ID?.trim();
	if (!fromEnv) return;
	sharedLocationSynced = true;
	try {
		await supabase.rpc("sync_shared_ghl_location_id", { p_from_env: fromEnv });
	} catch {
		/* ignored: the next instance tries again */
	}
}

/** Tests: let {@link syncSharedGhlLocationIdOnce} run again. */
export function resetSharedGhlLocationSyncForTests(): void {
	sharedLocationSynced = false;
}

/** One read of the table into the snapshot; a failure keeps the last one and logs. */
/** Whether a credit pack (an access product that adds cloud credits, lib/access/types.ts) is on sale, as last read. */
let packsOnSale = false;

/** A credit pack on sale. False on a database without credit packs yet, or on an error. */
async function readCreditPacksOnSale(supabase: SupabaseClient): Promise<boolean> {
	try {
		const { data, error } = await supabase
			.from("access_products")
			.select("id")
			.eq("on_sale", true)
			.eq("billing", "one_time")
			.gt("cloud_credits", 0)
			.limit(1);
		return !error && (data ?? []).length > 0;
	} catch {
		return false;
	}
}

/** Whether a credit pack is on sale, read with the settings (Admin → Access). */
export function creditPacksOnSale(): boolean {
	return packsOnSale;
}

/** Tests: pretend a credit pack is or is not on sale. */
export function setCreditPacksOnSaleForTests(on: boolean): void {
	packsOnSale = on;
}

/**
 * Whether this site sells cloud processing in some form: a plan that includes it, or a credit pack.
 * The site's cloud then shows to everyone where its backend runs the work (lib/site/site-gpu.ts).
 */
export function cloudSoldNow(): boolean {
	return plansOnSale() || creditPacksOnSale();
}

/** Whether they could be read. */
async function readSiteSettings(given?: SupabaseClient): Promise<boolean> {
	try {
		const supabase = given ?? (await import("@/lib/supabase/service")).getServiceSupabase();
		// Uploaded font files (lib/site/design-font-files.ts) have rows of their own, read only when served: skipped below.
		await syncSharedGhlLocationIdOnce(supabase);
		const { data, error } = await supabase.from(SITE_SETTINGS_TABLE).select("key, value").not("key", "like", "designFontFile:%");
		if (error) throw new Error(error.message);
		setSiteSettingsSnapshot(siteSettingsFromRows((data ?? []) as { key: string; value: unknown }[]));
		packsOnSale = await readCreditPacksOnSale(supabase);
		return true;
	} catch (err) {
		// The last snapshot stays; tried again after REFRESH_MS.
		console.warn("[site-settings] could not read site_settings:", err instanceof Error ? err.message : err);
		return false;
	}
}

/** The settings as the database holds them now, for a change that is laid over them. Throws when they cannot be read: an older copy would undo what was saved since. */
export async function currentSiteSettings(supabase?: SupabaseClient): Promise<Readonly<SiteSettings>> {
	if (!(await readSiteSettings(supabase))) throw new Error("The site's settings could not be read. Try again.");
	return snapshot;
}

export class SiteSettingError extends Error {
	constructor(
		message: string,
		readonly status = 400,
	) {
		super(message);
	}
}

/** Save the given settings (operator only: the caller checks), then reload. Returns the new settings. */
export async function saveSiteSettings(
	changes: Partial<Record<SiteSettingName, unknown>>,
	opts: { userId: string | null; supabase?: SupabaseClient },
): Promise<SiteSettings> {
	const rows: { key: string; value: unknown; updated_by: string | null; updated_at: string }[] = [];
	// Null is every setting's default: its row goes, since a jsonb column takes JSON null as SQL NULL.
	const cleared: string[] = [];
	const now = new Date().toISOString();
	for (const [key, raw] of Object.entries(changes)) {
		if (!(SITE_SETTING_NAMES as string[]).includes(key)) throw new SiteSettingError(`Unknown setting: ${key}`);
		const value = parseSiteSetting(key as SiteSettingName, raw);
		if (value === undefined) throw new SiteSettingError(`Not a valid value for ${key}.`);
		if (value === null) cleared.push(key);
		else rows.push({ key, value, updated_by: opts.userId, updated_at: now });
	}
	if (!rows.length && !cleared.length) return siteSettings() as SiteSettings;
	const supabase = opts.supabase ?? (await import("@/lib/supabase/service")).getServiceSupabase();
	if (rows.length) {
		const { error } = await supabase.from(SITE_SETTINGS_TABLE).upsert(rows, { onConflict: "key" });
		if (error) throw new SiteSettingError(`Could not save: ${error.message}`, 500);
	}
	if (cleared.length) {
		const { error } = await supabase.from(SITE_SETTINGS_TABLE).delete().in("key", cleared);
		if (error) throw new SiteSettingError(`Could not save: ${error.message}`, 500);
	}
	await refreshSiteSettings({ force: true, supabase });
	return siteSettings() as SiteSettings;
}

/**
 * The HighLevel location accounts without their own fall back to on this
 * site, or null when it has none: `GHL_SHARED_LOCATION_ID` when set, else
 * the site setting. Action Editor's own sites set the variable.
 */
export function sharedGhlLocationId(env: Record<string, string | undefined> = process.env): string | null {
	const fromEnv = env.GHL_SHARED_LOCATION_ID?.trim();
	if (fromEnv) return fromEnv;
	return siteSettings().sharedHighLevelLocationId;
}

/**
 * The HighLevel user that acts on this site's shared location: posts are made
 * as it (integrations/highlevel/publisher.ts) and, unless the operator names
 * another, HighLevel payment invoices too. `HIGHLEVEL_POSTING_USER_ID` when set,
 * else Action Editor's own user on its shared location.
 */
export function sharedGhlUserId(env: Record<string, string | undefined> = process.env): string {
	return env.HIGHLEVEL_POSTING_USER_ID?.trim() || "yUCHjdHOW3xf8KJVII2D";
}

/** {@link sharedGhlLocationId}, for code that only runs when the site has one: throws when it has none. */
export function requireSharedGhlLocationId(env: Record<string, string | undefined> = process.env): string {
	const id = sharedGhlLocationId(env);
	if (!id) throw new Error("This site has no shared HighLevel location (GHL_SHARED_LOCATION_ID or the site page).");
	return id;
}

/** Whether `locationId` is this site's shared HighLevel location (false when it has none). */
export function isSharedGhlLocation(locationId: string | null | undefined, env: Record<string, string | undefined> = process.env): boolean {
	const id = sharedGhlLocationId(env);
	return Boolean(id && locationId && locationId === id);
}

/** Whether this site's backend serves `lane` (lib/mcp/job-lanes.ts). */
export function backendServesLane(lane: string, settings: Readonly<SiteSettings> = siteSettings()): boolean {
	if (!settings.backend) return false;
	return settings.backendLanes === null || settings.backendLanes.includes(lane);
}

/** The owner's rule for plugins in cloud renders (lib/site/plugin-cloud-render.ts): nothing is approved while it is off. */
export function cloudRenderRule(settings: Readonly<SiteSettings> = siteSettings()): CloudRenderRule {
	return { on: settings.pluginCloudRender === true, plugins: settings.pluginCloudRender === true ? settings.pluginCloudRenderPlugins : [] };
}

/**
 * Who sees this site's cloud GPU as a place work can run (lib/site/site-gpu.ts): the owner's
 * {@link SiteSettings.siteGpuChoice}, whether the backend runs AI images and video, whether a plan
 * with cloud processing or a credit pack is on sale ({@link cloudSoldNow}) and whether Free accounts
 * get cloud credits.
 */
export function siteGpuOfferNow(settings: Readonly<SiteSettings> = siteSettings(), sold: boolean = cloudSoldNow()): SiteGpuOffer {
	return siteCloudOffersNow(settings, sold)[SITE_GPU_LANE];
}

/** {@link siteGpuOfferNow} for every lane a Run on menu offers the site's cloud for. */
export function siteCloudOffersNow(settings: Readonly<SiteSettings> = siteSettings(), sold: boolean = cloudSoldNow()): SiteCloudOffers {
	const out = {} as SiteCloudOffers;
	for (const lane of Object.keys(SITE_CLOUD_LANES) as SiteCloudLane[]) {
		const site = { serves: backendServesLane(lane, settings), sold, credits: settings.freeCloudCredits };
		out[lane] = lane === SITE_GPU_LANE ? siteGpuOffer(settings.siteGpuChoice, site) : siteCloudOffer(site);
	}
	return out;
}

/**
 * Whether this site serves the host pages (/host/editor, /host/check): the
 * {@link SiteSettings.hostEditor} setting, on every server, with no variable
 * (AI Studio allows only 50, and no NODE_ENV is read at run time). A local
 * server switches it on from its own Site page, or with
 * AE_DEV_SITE_SETTINGS='{"hostEditor":true}'. Reads the settings first when
 * the snapshot is stale, so a page answers with what the owner last saved.
 */
export async function hostEditorOpen(): Promise<boolean> {
	await refreshSiteSettings();
	return siteSettings().hostEditor === true;
}
