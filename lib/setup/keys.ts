/**
 * Every key an install on HighLevel AI Studio can be given, grouped the way
 * the `/admin` page shows them (src/screens/install-setup.tsx → KeysSection), with what
 * each is for and where to get it. Pure: the caller passes the environment;
 * only whether a name is set ever leaves the server, never a value.
 *
 * Core keys are listed here. Each integration's keys come from its manifest
 * (`integrations/<id>/manifest.ts`: `env`, `enabledWhen`, `operatorSetup`),
 * so a new integration shows up without touching this file. The secret to
 * enter a key under is its own name, or the integration's group
 * (lib/env/groups.ts: one JSON secret per integration).
 */

import { INTEGRATIONS, type IntegrationManifest } from "@/integrations";
import { START_ENV_DEFAULTS } from "@/lib/env/defaults";
import { CORE_ENV_GROUPS, groupNameFor } from "@/lib/env/groups";

/** How much a key matters: needed for the site to work, needed to switch a feature on, or optional. */
export type KeyNeed = "required" | "feature" | "optional";

export interface SetupKey {
	name: string;
	about: string;
	need: KeyNeed;
	/** Whether the value is a secret (never shown anywhere). */
	secret: boolean;
	/** What a value looks like: a made-up sample of its shape, never a real one. */
	example?: string;
}

export interface SetupKeySection {
	id: string;
	title: string;
	summary: string;
	/** Where to get these keys: a page that is the same for every account. */
	link?: { url: string; label: string };
	/** Where to make an account first; a referral link says so in its label. */
	signup?: { url: string; label: string };
	steps?: string;
	/** The one JSON secret these keys may also be entered under. */
	group?: string;
	keys: SetupKey[];
}

const RANDOM = "Any long random string you make up (the button above makes one: Generate token, then copy).";

const CORE: SetupKeySection[] = [
	{
		id: "core",
		title: "Needed for the site to work",
		summary: "Without these, people cannot stay signed in, links that leave the site are broken, or nobody can open the owner pages.",
		keys: [
			{ name: "SETUP_TOKEN", need: "required", secret: true, about: "Signs you in to this admin page. At least 32 characters; Make a setup token on the sign-in page makes one. Changing it signs every admin out." },
			{ name: "GHL_SHARED_SECRET", need: "required", secret: true, about: `Signs the sign-in cookie: without it nobody stays signed in. ${RANDOM}` },
			{ name: "PUBLIC_APP_URL", need: "optional", secret: false, about: "The one address for every share, upload, invite and callback link, for example https://yourdomain.com once your own domain is connected. The Address on the Site tab does the same; this comes first. With neither, a link uses the address the site was opened on, and on a server of your own (not AI Studio) sign-in emails carry a code and no link." },
			{ name: "ADMIN_EMAILS", need: "required", secret: false, about: "Your sign-in email (several, comma separated). Once set, this page also needs you signed in to the app with one of these addresses; the Site and Payments & email tabs need it in any case." },
			{ name: "WORKER_TOKEN_SECRET", need: "feature", secret: true, about: `Signs the tokens of the desktop app and of render machines. Different from GHL_SHARED_SECRET. ${RANDOM}` },
			{ name: "CREDENTIALS_KEY", need: "feature", secret: true, about: `Encrypts the keys people save (their AI keys, storage connections). ${RANDOM}` },
			{
				name: "CRON_SECRET",
				need: "optional",
				secret: true,
				about: `Scheduled jobs (app/api/cron/*) refuse every call without it. Leave it unset to keep scheduled jobs off. ${RANDOM}`,
			},
		],
	},
	{
		id: "google-sign-in",
		title: "Sign in with Google",
		summary: "Cloud's own sign-in offers email only, so the site runs Google sign-in itself with a Google client of yours.",
		link: { url: "https://console.cloud.google.com/auth/clients", label: "Google Cloud: OAuth clients" },
		steps:
			"Make or open a Web application client (the Google account needs 2-step verification). Under Authorized redirect URIs add https://<your site>/api/auth/google/callback for each address people sign in on (published, preview, your own domains). Copy the Client ID and a client secret.",
		group: "GOOGLE_SIGN_IN",
		keys: [
			{ name: "GOOGLE_SIGN_IN_CLIENT_ID", need: "feature", secret: false, about: "The client's Client ID." },
			{ name: "GOOGLE_SIGN_IN_CLIENT_SECRET", need: "feature", secret: true, about: "One of the client's secrets (Google shows a new one only once)." },
		],
	},
	{
		id: "email-sender",
		title: "Email sender",
		summary: "The address account emails come from. The provider that sends them is under Resend below.",
		keys: [
			{ name: "AUTH_EMAIL_FROM", need: "feature", secret: false, about: "A plain address on a domain your email provider has verified, for example support@yourdomain.com." },
		],
	},
];

const FLEET: SetupKeySection = {
	id: "fleet",
	title: "Rented render machines (advanced)",
	summary: "Only for renting GPU machines on Clore or Salad for the whole site. Most installs leave this empty: people run work in their own browser or on their own machines.",
	link: { url: "https://clore.ai/profile", label: "Clore: profile (API key)" },
	signup: { url: "https://clore.ai/register?ref_id=dsjugyoh", label: "Clore: create an account (referral link)" },
	steps: "Clore's API key is on its profile page; Salad's under portal.salad.com → API Access. The tokens are long random strings you make up.",
	group: "FLEET",
	// WORKER_TOKEN_SECRET is in the core list: the desktop app needs it too.
	keys: CORE_ENV_GROUPS.FLEET.filter((name) => name !== "WORKER_TOKEN_SECRET").map((name) => ({
		name,
		need: "optional",
		secret: /KEY|TOKEN|SECRET/.test(name),
		about: "",
	})),
};

/**
 * Not listed: keys only Action Editor's own install uses, keys core already
 * lists, and addresses that already default to the right service (a group may
 * still set them).
 */
const SKIP = new Set(["BASE_URL", "CREDENTIALS_KEY", "CREDENTIALS_KEY_PREVIOUS", "GHL_API_BASE", "UPLOAD_POST_API_BASE"]);

function integrationSection(m: IntegrationManifest): SetupKeySection | null {
	const extra = m.id === "highlevel" ? CORE_ENV_GROUPS.HIGHLEVEL : [];
	const keys: SetupKey[] = [];
	for (const name of extra) {
		if (SKIP.has(name)) continue;
		keys.push({
			name,
			need: name === "GHL_CLIENT_ID" || name === "GHL_CLIENT_SECRET" || name === "GHL_REDIRECT_URI" ? "feature" : "optional",
			secret: /SECRET/.test(name),
			about: name === "GHL_REDIRECT_URI" ? "https://<your site>/api/ghl/auth/callback, exactly as entered in the HighLevel app." : "",
		});
	}
	for (const v of m.env) {
		if (SKIP.has(v.name) || keys.some((k) => k.name === v.name)) continue;
		keys.push({
			name: v.name,
			need: m.enabledWhen.includes(v.name) ? "feature" : "optional",
			secret: v.secret,
			about: v.about ?? "",
		});
	}
	if (!keys.length) return null;
	return {
		id: m.id,
		title: m.label,
		summary: m.summary,
		...(m.operatorSetup ? { link: { url: m.operatorSetup.url, label: m.operatorSetup.label }, steps: m.operatorSetup.steps } : {}),
		group: groupNameFor(m.id),
		keys,
	};
}

/**
 * What each key's value looks like: made-up samples of the shape, never real
 * values. Random strings are only examples: make your own (Generate token).
 */
export const KEY_EXAMPLES: Readonly<Record<string, string>> = {
	SETUP_TOKEN: "k3V9xQ2mT7pL4wZ8rN1bY6cH0sJ5dF2aG9eU3iO7",
	GHL_SHARED_SECRET: "k3V9xQ2mT7pL4wZ8rN1bY6cH0sJ5dF2aG9eU3iO7",
	PUBLIC_APP_URL: "https://yourdomain.com",
	ADMIN_EMAILS: "you@yourdomain.com, partner@yourdomain.com",
	WORKER_TOKEN_SECRET: "k3V9xQ2mT7pL4wZ8rN1bY6cH0sJ5dF2aG9eU3iO7",
	CREDENTIALS_KEY: "k3V9xQ2mT7pL4wZ8rN1bY6cH0sJ5dF2aG9eU3iO7",
	CRON_SECRET: "k3V9xQ2mT7pL4wZ8rN1bY6cH0sJ5dF2aG9eU3iO7",
	GOOGLE_SIGN_IN_CLIENT_ID: "123456789012-abc123def456ghi789jkl012mno345pq.apps.googleusercontent.com",
	GOOGLE_SIGN_IN_CLIENT_SECRET: "GOCSPX-… (35 characters)",
	AUTH_EMAIL_FROM: "support@yourdomain.com",
	EVM_PAYEE_ADDRESS: "0x71C7656EC7ab88b098defB751B7401B5f6d8976F",
	CDP_API_KEY_ID: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
	CDP_API_KEY_SECRET: "the long secret Coinbase shows once",
	MPP_SECRET_KEY: "64 hex digits (openssl rand -hex 32)",
	MPP_OPERATOR_KEY: "0x followed by 64 hex digits",
	BEEHIIV_API_KEY: "64 letters and digits",
	BEEHIIV_PUBLICATION_ID: "pub_00000000-0000-0000-0000-000000000000",
	BEEHIIV_WEBHOOK_TOKEN: "k3V9xQ2mT7pL4wZ8rN1bY6cH0sJ5dF2aG9eU3iO7",
	BEEHIIV_GHL_WELCOME_AUTOMATION_ID: "aut_00000000-0000-0000-0000-000000000000",
	BEEHIIV_GHL_UNPAID_AUTOMATION_ID: "aut_00000000-0000-0000-0000-000000000000",
	BEEHIIV_GHL_GRACE_AUTOMATION_ID: "aut_00000000-0000-0000-0000-000000000000",
	BEEHIIV_GHL_FAILED_BILLING_AUTOMATION_ID: "aut_00000000-0000-0000-0000-000000000000",
	DROPBOX_APP_KEY: "a1b2c3d4e5f6g7h",
	DROPBOX_APP_SECRET: "15 lowercase letters and digits",
	DROPBOX_REDIRECT_URI: "https://yourdomain.com/api/dropbox/callback",
	FIRSTPROMOTER_POSTBACK_SECRET: "k3V9xQ2mT7pL4wZ8rN1bY6cH0sJ5dF2aG9eU3iO7",
	FREDIRECT_ORIGIN: "https://fredirect.com",
	FREDIRECT_CLIENT_ID: "actioneditor",
	FREDIRECT_CLIENT_SECRET: "k3V9xQ2mT7pL4wZ8rN1bY6cH0sJ5dF2aG9eU3iO7",
	GOOGLE_DRIVE_API_KEY: "AIzaSy… (39 characters)",
	GOOGLE_DRIVE_API_REFERER: "https://yourdomain.com/",
	PUBLIC_GOOGLE_DRIVE_API_KEY: "AIzaSy… (39 characters)",
	GOOGLE_DRIVE_CLIENT_ID: "123456789012-abc123def456ghi789jkl012mno345pq.apps.googleusercontent.com",
	GOOGLE_DRIVE_CLIENT_SECRET: "GOCSPX-… (35 characters)",
	GOOGLE_DRIVE_REDIRECT_URI: "https://yourdomain.com/api/google-drive/callback",
	GHL_CLIENT_ID: "66f0a1b2c3d4e5f6a7b8c9d0-m1abc2de",
	GHL_CLIENT_SECRET: "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
	GHL_REDIRECT_URI: "https://yourdomain.com/api/ghl/auth/callback",
	GHL_APP_VERSION_ID: "66f0a1b2c3d4e5f6a7b8c9d0",
	GHL_EXT_AUTH_CLIENT_ID: "action-editor",
	GHL_EXT_AUTH_CLIENT_SECRET: "k3V9xQ2mT7pL4wZ8rN1bY6cH0sJ5dF2aG9eU3iO7",
	GHL_WORKFLOW_ACTION_SECRET: "k3V9xQ2mT7pL4wZ8rN1bY6cH0sJ5dF2aG9eU3iO7",
	GHL_WORKFLOW_RESUME_URL: "https://services.leadconnectorhq.com/workflows-marketplace/actions/resume-action",
	GHL_WORKFLOWS_ON_SHARED_LOCATION: "1",
	HIGHLEVEL_SIGNUP_URL: "https://www.gohighlevel.com/?fp_ref=yourname",
	PAYPAL_ENV: "live",
	PUBLIC_PAYPAL_CLIENT_ID: "A… (80 letters, digits, - and _)",
	PAYPAL_CLIENT_SECRET: "E… (80 letters, digits, - and _)",
	PAYPAL_WEBHOOK_ID: "1AB23456CD789012E",
	PUBLIC_PAYPAL_PLAN_STARTER: "P-1AB23456CD789012EFGHIJKL",
	PUBLIC_PAYPAL_PLAN_TEAM: "P-9ZY87654XW321098VUTSRQPO",
	TURBOPUFFER_API_KEY: "the key as turbopuffer shows it once, when it is made",
	TURBOPUFFER_REGION: "aws-us-east-1",
	SOURCE_STORE_HOSTED_KEY: "aest_ and 64 letters and digits, as the hosting site shows it once",
	SOURCE_STORE_HOSTED_URL: "https://the-hosting-site.example",
	RESEND_API_KEY: "re_… (about 36 characters)",
	RESEND_WEBHOOK_SECRET: "whsec_… (about 38 characters)",
	S3_CONNECT_ACCESS_KEY_ID: "AKIA… (20 capital letters and digits)",
	S3_CONNECT_SECRET_ACCESS_KEY: "40 letters, digits, / and +",
	S3_CONNECT_ACCOUNT_ID: "123456789012",
	SHOTSTACK_STAGING_API_KEY: "40 letters and digits",
	SHOTSTACK_API_KEY: "40 letters and digits",
	PUBLIC_STRIPE_PUBLISHABLE_KEY: "pk_live_… or pk_test_… (about 107 characters)",
	STRIPE_SECRET_KEY: "sk_live_…, sk_test_… or rk_live_… (about 107 characters)",
	STRIPE_WEBHOOK_SECRET: "whsec_… (about 38 characters)",
	STRIPE_PORTAL_URL: "https://billing.stripe.com/p/login/AbCd1234EfGh",
	HIGHLEVEL_PAYMENTS_TOKEN: "pit-… (a Private Integration token, about 40 characters)",
	HIGHLEVEL_PAYMENTS_LOCATION_ID: "a1B2c3D4e5F6g7H8i9J0 (20 letters and digits)",
	HIGHLEVEL_PAYMENTS_LIVE_MODE: "true",
	HIGHLEVEL_PAYMENTS_USER_ID: "Z9y8X7w6V5u4T3s2R1q0 (20 letters and digits)",
	UPLOAD_POST_SIGNUP_URL: "https://upload-post.com/?ref=YOURCODE",
	CLORE_API_KEY: "32 letters and digits",
	CLORE_IMAGE: "ghcr.io/your-github-name/action-editor-ai-image-video",
	CLORE_SSH_PUBLIC_KEY: "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI… you@laptop",
	SALAD_CONTROL_TOKEN: "k3V9xQ2mT7pL4wZ8rN1bY6cH0sJ5dF2aG9eU3iO7",
	SALAD_WORKER_CONTROL_URL: "https://abc123xyz.salad.cloud",
	FLEET_ADMIN_TOKEN: "k3V9xQ2mT7pL4wZ8rN1bY6cH0sJ5dF2aG9eU3iO7",
	WORKER_APP_BASE_URL: "https://yourdomain.com",
	WORKER_PAGE_ORIGIN: "https://app.yourdomain.com",
	HF_MIRROR_BASE: "https://<project>.supabase.co/storage/v1/object/public/models",
	MODEL_PROXY_TOKEN: "k3V9xQ2mT7pL4wZ8rN1bY6cH0sJ5dF2aG9eU3iO7",
};

/** Descriptions for keys whose list (a group, the fleet) carries none. */
const KEY_ABOUT: Readonly<Record<string, string>> = {
	GHL_CLIENT_ID: "Your HighLevel Marketplace app's Client ID: marketplace.gohighlevel.com → My Apps → your app → Manage → Secrets (older apps: Advanced Settings → Auth) → Client Keys → Add.",
	GHL_CLIENT_SECRET: "The secret shown with that Client ID when you add the client key. HighLevel shows it only once: copy it then.",
	GHL_APP_VERSION_ID: "Optional. The app version people install; defaults to the app id (the Client ID before its dash). It is the id in the app's page address in My Apps.",
	GHL_EXT_AUTH_CLIENT_ID: "Optional. For an app that checks people have an account here (HighLevel's External Authentication, OAuth 2.0): the client id you enter in that app's External Authentication settings. Any name you choose.",
	GHL_EXT_AUTH_CLIENT_SECRET: "The client secret entered with it in HighLevel. Any long random string you make up.",
	CLORE_API_KEY: "Rents Clore machines for the whole site. On clore.ai → Profile → API key.",
	CLORE_IMAGE: "Where your machine images are on GitHub Packages: ghcr.io/<owner>/<any package>. Only the owner counts; each machine gets the image for its kind (ComfyUI or the browser editor) under it, at the tag the image builds published. Empty: this site rents no machines for its own work, and machines for HighLevel workflow steps run the images the Action Editor project publishes.",
	CLORE_SSH_PUBLIC_KEY: "Optional. Your SSH public key (the .pub file, never the private one), added to every rented machine so you can log in; each rental also gets its own password.",
	SALAD_CONTROL_TOKEN: "Lets this site and the Salad machines trust each other: the same value goes in the Salad container group's environment. Any long random string you make up.",
	SALAD_WORKER_CONTROL_URL: "Optional. The Access Domain Name of your Salad container group (portal.salad.com → the container group → Networking), used while no machine has registered yet.",
	FLEET_ADMIN_TOKEN: "Optional. Lets scripts/fleet.mjs and /api/fleet/machines manage the machines from your computer. Any long random string you make up.",
	WORKER_APP_BASE_URL: "Optional. The address machines load the app on and call back to. Unset: the site's own address.",
	WORKER_PAGE_ORIGIN: "Optional. Only when machines' Chrome cannot open WORKER_APP_BASE_URL (a bot check, for example): another https address of this same site that they can.",
	HF_MIRROR_BASE: "Optional. Your own copy of the model files, so machines do not download from huggingface.co: the public models folder of your storage (the mirror-models workflow fills it).",
	MODEL_PROXY_TOKEN: "Optional. Lets machines fetch Hugging Face models through this site (/api/model-proxy). Unset: the proxy refuses every request. Any long random string you make up.",
};

function withNotes(section: SetupKeySection): SetupKeySection {
	return {
		...section,
		keys: section.keys.map((k) => ({
			...k,
			about: k.about || KEY_ABOUT[k.name] || "",
			...(KEY_EXAMPLES[k.name] ? { example: KEY_EXAMPLES[k.name] } : {}),
		})),
	};
}

/** Every section, core first, then integrations with keys, then the render machines. */
export function setupKeySections(all: readonly IntegrationManifest[] = INTEGRATIONS): SetupKeySection[] {
	const fromIntegrations = all
		.map(integrationSection)
		.filter((s): s is SetupKeySection => s !== null)
		// Ones with a link (keys an operator gets somewhere) before the rest.
		.sort((a, b) => Number(Boolean(b.link)) - Number(Boolean(a.link)));
	return [...CORE, ...fromIntegrations, FLEET].map(withNotes);
}

export type KeyState = "set" | "default" | "missing";

/** Whether each key is set (by its own secret or a group), has a built-in default, or is missing. Names only. */
export function setupKeyStates(
	env: Record<string, string | undefined> = process.env,
	sections: readonly SetupKeySection[] = setupKeySections(),
): Record<string, KeyState> {
	const out: Record<string, KeyState> = {};
	for (const s of sections) {
		for (const k of s.keys) {
			const value = env[k.name]?.trim();
			const fallback = START_ENV_DEFAULTS[k.name];
			// Defaults are copied into the environment at start (lib/env/defaults.ts): the same value is still a default.
			out[k.name] = value && value !== fallback ? "set" : fallback ? "default" : "missing";
		}
	}
	return out;
}
