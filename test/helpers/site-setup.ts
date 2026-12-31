/** A site as its owner set it up, on the kind of server it runs on, for as long as `run` takes. */
import { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot, type SiteSettings } from "../../lib/site/settings";

export interface SiteSetup {
	/** What the environment holds. The other names of an address are empty. */
	env?: Partial<Record<(typeof NAMES)[number], string>>;
	/** What /admin → Site holds. */
	settings?: Partial<SiteSettings>;
	/** HighLevel AI Studio (Cloudflare Workers). Left out: a server of one's own. */
	workers?: boolean;
}

const NAMES = ["PUBLIC_APP_URL", "PUBLIC_SITE_URL", "WORKER_APP_BASE_URL", "VERCEL_PROJECT_PRODUCTION_URL", "VERCEL", "PUBLIC_APP_NAME"] as const;

export async function onSite<T>({ env = {}, settings = {}, workers }: SiteSetup, run: () => T | Promise<T>): Promise<T> {
	const before = NAMES.map((name) => [name, process.env[name]] as const);
	const navigatorBefore = Object.getOwnPropertyDescriptor(globalThis, "navigator");
	const set = (name: string, value: string | undefined) => {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	};
	for (const name of NAMES) set(name, env[name]);
	if (workers) Object.defineProperty(globalThis, "navigator", { value: { userAgent: "Cloudflare-Workers" }, configurable: true });
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, ...settings });
	try {
		return await run();
	} finally {
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
		if (workers && navigatorBefore) Object.defineProperty(globalThis, "navigator", navigatorBefore);
		for (const [name, value] of before) set(name, value);
	}
}

/** A request as a server gets it: `http://<the Host header><path>`, and what the proxy in front adds. */
export const askedAt = (host: string, headers: Record<string, string> = {}, path = "/x") => ({ url: `http://${host}${path}`, headers: new Headers({ host, ...headers }) });

/** What a proxy that ends https adds. */
export const BY_HTTPS = { "x-forwarded-proto": "https" };
