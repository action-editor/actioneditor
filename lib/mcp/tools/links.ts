/**
 * Short-link tools: the person's own fRedirect accounts (integrations/fredirect), called with the
 * keys saved in Settings. A person may connect several fRedirects (fredirect.com and copies they
 * run): every tool takes an optional `fredirect` address and otherwise uses their default one.
 * Four tools; fRedirect's own MCP server (https://fredirect.com/api/mcp) has the rest (update,
 * delete, QR, domains, audiences, sharing).
 */
import { requireAppOrigin } from "@/lib/site/app-origin";
import {
	createFredirectLink,
	FredirectError,
	FredirectNotConnected,
	fredirectForDomain,
	fredirectLinkStats,
	fredirectOrigin,
	listAllFredirectDomains,
	listFredirectConnections,
	listFredirectDomains,
	listFredirectLinks,
} from "@/integrations/fredirect";
import { McpToolError, type McpToolContext, type ToolDef } from "../types";

/** The pixel providers fRedirect's link API takes (its `pixels[].provider`). */
const PIXEL_PROVIDERS = [
	"meta",
	"ga4",
	"google_ads",
	"tiktok",
	"linkedin",
	"x",
	"pinterest",
	"snapchat",
	"reddit",
] as const;

/** The platforms fRedirect's bonus-page social row takes (its `socials[].platform`). */
const SOCIAL_PLATFORM_IDS = [
	"youtube",
	"facebook",
	"instagram",
	"tiktok",
	"snapchat",
	"pinterest",
	"linkedin",
	"google_business",
	"reddit",
	"quora",
	"x",
	"threads",
	"whatsapp",
	"telegram",
	"discord",
	"twitch",
	"website",
] as const;

const resultSchema = {
	type: "object" as const,
	additionalProperties: true,
};

const deviceSchema = {
	type: "object",
	description: "A different address for one device.",
	properties: {
		device: { type: "string", enum: ["mobile", "tablet", "desktop", "agent"] },
		destinationUrl: {
			type: "string",
			description: "http or https address for this device.",
		},
		expiresAt: {
			type: "string",
			description:
				"ISO time. After this, this device uses the link's main destinationUrl. Omit it when visitTtl is set.",
		},
		visitTtl: {
			type: "object",
			description:
				"Per visitor, from that browser's first open on this device. After it, this device uses destinationUrl.",
			properties: {
				amount: { type: "integer", minimum: 1, maximum: 999 },
				unit: {
					type: "string",
					enum: ["hours", "days", "weeks", "months"],
				},
			},
		},
		visitExpiresAt: {
			type: "string",
			description:
				"ISO time. After this, this device is expired and goes to expiredDestinationUrl.",
		},
	},
	required: ["device", "destinationUrl"],
};

const linkFields = {
	mode: { type: "string", enum: ["redirect", "bonus"], default: "redirect" },
	expiresAt: {
		type: "string",
		description:
			"ISO time when the link expires for everyone at once. Omit it to use visitTtl or to leave the link up.",
	},
	visitTtl: {
		type: "object",
		description:
			"Per visitor, from that browser's first open. Use this or expiresAt, not both.",
		properties: {
			amount: { type: "integer", minimum: 1, maximum: 999 },
			unit: {
				type: "string",
				enum: ["hours", "days", "weeks", "months"],
			},
		},
	},
	webhooks: {
		type: "object",
		description:
			"https URLs. Each POST has cid, device, country, ip. all: every click; mobile/tablet/desktop/agent: that device; conversion: sales; subscription: signups + fields.",
		properties: {
			all: { type: "string" },
			mobile: { type: "string" },
			tablet: { type: "string" },
			desktop: { type: "string" },
			agent: { type: "string" },
			conversion: { type: "string" },
			subscription: { type: "string" },
		},
	},
	expiredDestinationUrl: {
		type: "string",
		description:
			"http or https address people go to after the link expires. Omit it to show an expired page.",
	},
	devices: {
		type: "array",
		description:
			"Optional per-device addresses. Omit the array and every device uses destinationUrl.",
		items: deviceSchema,
	},
	title: { type: "string" },
	intro: { type: "string" },
	disclosure: { type: "string" },
	shareImageUrl: { type: "string" },
	affiliateLinkId: {
		type: "string",
		description:
			"An affiliate program this account owns. Its URL is the destination.",
	},
	enabled: { type: "boolean" },
	password: {
		type: "string",
		description:
			"4–80 characters. People must enter it before the redirect. Empty string removes it.",
	},
	pixels: {
		type: "array",
		description:
			"Tracking pixels: { provider, pixelId, label }. label is for google_ads only.",
		items: {
			type: "object",
			properties: { provider: { type: "string", enum: [...PIXEL_PROVIDERS] } },
			additionalProperties: true,
		},
	},
	items: {
		type: "array",
		description:
			"Bonus-page cards: { kind, title, body, url, imageUrl, videoUrl, openIn }. A link card needs url.",
		items: {
			type: "object",
			properties: {
				kind: { type: "string", enum: ["text", "link"], default: "text" },
				openIn: {
					type: ["string", "null"],
					enum: ["iframe", "page", "tab", null],
					default: "iframe",
				},
			},
			additionalProperties: true,
		},
	},
	socialStyle: {
		type: "string",
		enum: ["logos", "logos_names", "avatars_names"],
		default: "logos",
		description:
			"Social row above the offer frame: logos = platform icons, logos_names adds the name, avatars_names = imageUrl as logo plus the name.",
	},
	socials: {
		type: "array",
		maxItems: 24,
		description: "Bonus-page social profiles: { platform, url, name, imageUrl }.",
		items: {
			type: "object",
			properties: {
				platform: {
					type: "string",
					enum: [...SOCIAL_PLATFORM_IDS],
				},
			},
			additionalProperties: true,
		},
	},
	pageTheme: {
		type: ["object", "null"],
		description:
			"Bonus page look; null clears, omit keeps. #rrggbb background, text, muted, card, border, button, buttonText; headingFont, bodyFont; headingSize 14-64, bodySize 12-28.",
		additionalProperties: true,
	},
	optIn: {
		type: "object",
		description:
			"Signup before the redirect. form: provider, targetId (link_audience), fields (email, first_name, last_name, phone, cf:<field>). embed: https embedUrl. off removes it.",
		properties: {
			mode: { type: "string", enum: ["off", "form", "embed"], default: "off" },
			provider: { type: "string", enum: ["highlevel", "beehiiv"] },
			targetId: { type: "string" },
			fields: { type: "array", items: { type: "string" } },
			embedUrl: { type: "string" },
			sparkloopScript: {
				type: "string",
				description:
					"Paste from SparkLoop Settings → Script, or pass sparkloopId. Only the account id is stored.",
			},
			sparkloopId: { type: "string" },
			sparkloopUrl: {
				type: "string",
				description:
					"https redirect URL set in SparkLoop. After opt-in this tab opens it and the destination opens in a new tab.",
			},
		},
	},
};

/** Which fRedirect a call names: the `fredirect` argument (an address), or undefined for the default. */
const fredirectProp = {
	fredirect: {
		type: "string",
		description: "Which of the person's fRedirects (an address from link_domains, e.g. https://fredirect.com). Omit for their default.",
	},
};

function fredirectArg(args: Record<string, unknown>): string | undefined {
	return typeof args.fredirect === "string" && args.fredirect.trim() ? args.fredirect.trim() : undefined;
}

/** The address a call went to, for the answer: the one named, else the default's. */
async function whereTo(ctx: McpToolContext, named: string | undefined): Promise<string | undefined> {
	if (named) return named;
	return (await listFredirectConnections(ctx.supabase, ctx.userId)).find((r) => r.isDefault)?.origin;
}

/** Where a person connects fRedirect: the editor's Settings → Connections, which holds the Connect button. */
function connectUrl(): string {
	const origin = requireAppOrigin({}, "The fRedirect connect link");
	return `${origin}/app/media?settings=connections`;
}

const MORE_TOOLS = () =>
	`For editing, deleting, QR codes, domains and audiences, connect fRedirect's own MCP server: ${fredirectOrigin()}/api/mcp, or /api/mcp on your own copy of fRedirect (its API key is in fRedirect).`;

/** Run one call to fRedirect; "not connected" becomes a question for the person. */
async function withFredirect<T>(run: () => Promise<T>): Promise<T | Record<string, unknown>> {
	try {
		return await run();
	} catch (e) {
		if (e instanceof FredirectNotConnected) {
			return {
				connected: false,
				askUser: e.address
					? `${e.message} Open ${connectUrl()} to add it (its address and the API token from its link manager), then ask again.`
					: `Short links come from your own fRedirect account, which is not connected here yet. Open ${connectUrl()} and press Connect fRedirect (or use your own copy of fRedirect there), then ask again.`,
				connectUrl: connectUrl(),
			};
		}
		if (e instanceof FredirectError) throw new McpToolError(e.message, e.status >= 400 && e.status < 500 ? e.status : 502);
		throw e;
	}
}

export const linkTools: ToolDef[] = [
	{
		name: "link_list",
		description:
			"List the short links in one of the person's fRedirects (the default unless fredirect names another): id, publicUrl, destinationUrl, title, qrImageUrl (public PNG) and clicks/sales so far. Needs fRedirect connected (the answer says how if not).",
		runtime: "server",
		inputSchema: { type: "object", properties: { ...fredirectProp }, additionalProperties: false },
		outputSchema: resultSchema,
		handler: async (args, ctx) =>
			withFredirect(async () => {
				const named = fredirectArg(args);
				const links = await listFredirectLinks(ctx.supabase, ctx.userId, named);
				return { fredirect: await whereTo(ctx, named), links, more: MORE_TOOLS() };
			}),
	},
	{
		name: "link_domains",
		description:
			"List the hostnames the person's fRedirects can make links on, each with the fRedirect it belongs to (fredirect) and whether that is their default. Use an id as domainId in link_create.",
		runtime: "server",
		inputSchema: { type: "object", properties: { ...fredirectProp }, additionalProperties: false },
		outputSchema: resultSchema,
		handler: async (args, ctx) =>
			withFredirect(async () => {
				const named = fredirectArg(args);
				if (named) {
					const domains = await listFredirectDomains(ctx.supabase, ctx.userId, named);
					return { domains: domains.map((d) => ({ ...d, fredirect: named })) };
				}
				const all = await listAllFredirectDomains(ctx.supabase, ctx.userId);
				if (all.length === 0) throw new FredirectNotConnected();
				return {
					domains: all.flatMap((at) => at.domains.map((d) => ({ ...d, fredirect: at.fredirect, defaultFredirect: at.isDefault }))),
					fredirects: all.map((at) => ({ fredirect: at.fredirect, default: at.isDefault, ...(at.error ? { error: at.error } : {}) })),
				};
			}),
	},
	{
		name: "link_create",
		description:
			"Make a short link in the person's fRedirect: domainId (from link_domains; the link is made on that domain's fRedirect) and destinationUrl (http or https). Empty slug uses the domain or subdomain by itself. devices[] give mobile, tablet, desktop, or agent their own address. Expire with expiresAt (everyone, fixed time) or visitTtl (per visitor); expiredDestinationUrl is where people go after. password gates the redirect. webhooks POST clicks, signups, and sales. optIn asks for a signup first. items and socials fill the bonus page. The answer's qrImageUrl is the QR code.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				domainId: { type: "string" },
				slug: { type: "string" },
				destinationUrl: { type: "string" },
				...fredirectProp,
				...linkFields,
			},
			required: ["domainId", "destinationUrl"],
			additionalProperties: true,
		},
		outputSchema: resultSchema,
		handler: async (args, ctx) => {
			const domainId = typeof args.domainId === "string" ? args.domainId : "";
			const destinationUrl = typeof args.destinationUrl === "string" ? args.destinationUrl.trim() : "";
			if (!domainId) throw new McpToolError("domainId is required (call link_domains)");
			if (!destinationUrl) throw new McpToolError("destinationUrl is required");
			return withFredirect(async () => {
				const { fredirect: _which, ...fields } = args;
				const named = fredirectArg(args) ?? (await fredirectForDomain(ctx.supabase, ctx.userId, domainId));
				const link = await createFredirectLink(ctx.supabase, ctx.userId, { ...fields, domainId, destinationUrl }, named);
				return { fredirect: await whereTo(ctx, named), link };
			});
		},
	},
	{
		name: "link_stats",
		description:
			"Clicks, uniques, sales (conversions, amount) and sign-ups for one link in the person's fRedirect (pass the fredirect link_list answered with), with byDay. Optional from and to are ISO times.",
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: { id: { type: "string", description: "Link id from link_list." }, from: { type: "string" }, to: { type: "string" }, ...fredirectProp },
			required: ["id"],
		},
		outputSchema: resultSchema,
		handler: async (args, ctx) => {
			const id = typeof args.id === "string" ? args.id : "";
			if (!id) throw new McpToolError("id is required (from link_list)");
			return withFredirect(async () =>
				fredirectLinkStats(ctx.supabase, ctx.userId, id, {
					from: typeof args.from === "string" ? args.from : undefined,
					to: typeof args.to === "string" ? args.to : undefined,
				}, fredirectArg(args)),
			);
		},
	},
];
