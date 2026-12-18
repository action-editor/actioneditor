/**
 * Compute connections: the clouds a person
 * signs in to so their work can run there, and how each one signs in.
 *
 * Pure apart from `checkComputeKey`, which calls the provider with the
 * `fetch` it is given. The tab, the desktop app and the server all import this
 * file, so it reads no environment and holds no secret.
 */
import { signAwsRequest } from "@/lib/storage/providers/sigv4";

export const COMPUTE_PROVIDERS = ["huggingface", "aws", "runpod", "modal", "clore", "salad"] as const;
export type ComputeProviderId = (typeof COMPUTE_PROVIDERS)[number];

export function isComputeProviderId(v: unknown): v is ComputeProviderId {
	return typeof v === "string" && (COMPUTE_PROVIDERS as readonly string[]).includes(v);
}

/** How a connection signed in: OAuth, an assumed AWS role, or a pasted key. */
export type ComputeMethod = "oauth" | "role" | "key";

/** One field a person pastes. `secret` fields are sealed and never shown again; others are kept in the clear. */
export interface ComputeKeyField {
	name: string;
	label: string;
	secret: boolean;
	/** A shape check, run before anything is sent anywhere. */
	pattern?: RegExp;
	optional?: boolean;
}

export interface ComputeProviderInfo {
	id: ComputeProviderId;
	label: string;
	/** The methods it offers, best first. OAuth and role only where the site is set up for them. */
	methods: readonly ComputeMethod[];
	keyFields: readonly ComputeKeyField[];
	/** Where the person makes a key. */
	keyPage: string;
	/** Where a person without an account signs up, and whether that link is our referral link (the page says so). */
	signupPage?: { url: string; referral: boolean };
	/** Whether a pasted key can be checked with the provider before it is kept (false: checked on first use). */
	checkable: boolean;
	/** Whether the tab can call the provider itself (CORS); else only the server or the desktop app can. */
	browserReachable: boolean;
}

const HF_TOKEN = /^hf_[A-Za-z0-9]{20,}$/;

export const COMPUTE_PROVIDER_INFO: Readonly<Record<ComputeProviderId, ComputeProviderInfo>> = {
	huggingface: {
		id: "huggingface",
		label: "Hugging Face",
		methods: ["oauth", "key"],
		keyFields: [{ name: "token", label: "Access token", secret: true, pattern: HF_TOKEN }],
		keyPage: "https://huggingface.co/settings/tokens",
		checkable: true,
		browserReachable: true,
	},
	aws: {
		id: "aws",
		label: "AWS",
		methods: ["role", "key"],
		keyFields: [
			{ name: "accessKeyId", label: "Access key ID", secret: false, pattern: /^(AKIA|ASIA)[A-Z0-9]{16}$/ },
			{ name: "secretAccessKey", label: "Secret access key", secret: true, pattern: /^[A-Za-z0-9/+=]{40}$/ },
			{ name: "region", label: "Region", secret: false, pattern: /^[a-z]{2}(-[a-z]+)+-\d$/, optional: true },
		],
		keyPage: "https://console.aws.amazon.com/iam/home#/security_credentials",
		checkable: true,
		// STS answers no CORS preflight: a device-only AWS key is checked on first use.
		browserReachable: false,
	},
	runpod: {
		id: "runpod",
		label: "RunPod",
		methods: ["key"],
		keyFields: [{ name: "apiKey", label: "API key", secret: true, pattern: /^[A-Za-z0-9_-]{20,200}$/ }],
		keyPage: "https://www.runpod.io/console/user/settings",
		checkable: true,
		browserReachable: false,
	},
	modal: {
		id: "modal",
		label: "Modal",
		methods: ["key"],
		keyFields: [
			{ name: "tokenId", label: "Token ID", secret: false, pattern: /^ak-[A-Za-z0-9]{10,}$/ },
			{ name: "tokenSecret", label: "Token secret", secret: true, pattern: /^as-[A-Za-z0-9]{10,}$/ },
		],
		keyPage: "https://modal.com/settings/tokens",
		// Modal's API is gRPC through its own client; nothing plain to ask over HTTP.
		checkable: false,
		browserReachable: false,
	},
	clore: {
		id: "clore",
		label: "Clore.ai",
		methods: ["key"],
		keyFields: [{ name: "apiKey", label: "API key", secret: true, pattern: /^[A-Za-z0-9_.-]{16,200}$/ }],
		keyPage: "https://clore.ai/profile",
		signupPage: { url: "https://clore.ai/register?ref_id=dsjugyoh", referral: true },
		checkable: true,
		browserReachable: false,
	},
	salad: {
		id: "salad",
		label: "SaladCloud",
		methods: ["key"],
		keyFields: [
			{ name: "apiKey", label: "API key", secret: true, pattern: /^[A-Za-z0-9_-]{16,200}$/ },
			{ name: "organization", label: "Organization name", secret: false, pattern: /^[a-z0-9][a-z0-9-]{1,62}$/ },
		],
		keyPage: "https://portal.salad.com/api-key",
		checkable: false,
		browserReachable: false,
	},
};

/** The fields' values, checked for shape; or the first field that is missing or wrong. */
export function readKeyFields(
	provider: ComputeProviderId,
	input: unknown,
): { ok: true; values: Record<string, string> } | { ok: false; field: string } {
	const raw = input && typeof input === "object" ? (input as Record<string, unknown>) : {};
	const values: Record<string, string> = {};
	for (const field of COMPUTE_PROVIDER_INFO[provider].keyFields) {
		const v = typeof raw[field.name] === "string" ? (raw[field.name] as string).trim() : "";
		if (!v) {
			if (field.optional) continue;
			return { ok: false, field: field.name };
		}
		if (v.length > 2000 || (field.pattern && !field.pattern.test(v))) return { ok: false, field: field.name };
		values[field.name] = v;
	}
	return { ok: true, values };
}

/** The last four characters of a connection's main secret, to tell two apart ("…a91f"). */
export function keyHint(provider: ComputeProviderId, values: Record<string, string>): string {
	const main = COMPUTE_PROVIDER_INFO[provider].keyFields.find((f) => f.secret);
	const v = main ? values[main.name] ?? "" : "";
	return v.length >= 8 ? `…${v.slice(-4)}` : "";
}

/** What the provider said about the account behind a key. */
export interface ComputeAccount {
	/** A name to show: the HF username, the AWS account and user, a RunPod email. */
	name: string;
	/** The provider's own id for the account, when it gives one. */
	id?: string;
}

export type ComputeCheck =
	| { ok: true; account: ComputeAccount | null; checked: boolean }
	| { ok: false; reason: "refused" | "unreachable"; message: string };

type FetchLike = typeof fetch;

async function refusedOr(res: Response, what: string): Promise<ComputeCheck> {
	if (res.status === 401 || res.status === 403) return { ok: false, reason: "refused", message: `${what} did not accept that key.` };
	return { ok: false, reason: "unreachable", message: `${what} answered ${res.status}; try again in a minute.` };
}

/**
 * Ask the provider whether a key works, and whose account it is. A provider with no plain way to
 * ask answers `{ ok: true, checked: false }`: the key is kept and checked on its first job.
 */
export async function checkComputeKey(
	provider: ComputeProviderId,
	values: Record<string, string>,
	fetchImpl: FetchLike = fetch,
): Promise<ComputeCheck> {
	const label = COMPUTE_PROVIDER_INFO[provider].label;
	try {
		switch (provider) {
			case "huggingface":
				return await checkHuggingFaceToken(values.token, fetchImpl);
			case "aws": {
				const keys = { accessKeyId: values.accessKeyId, secretAccessKey: values.secretAccessKey };
				const signed = await signAwsRequest(keys, {
					method: "GET",
					host: "sts.amazonaws.com",
					path: "/",
					query: { Action: "GetCallerIdentity", Version: "2011-06-15" },
					region: "us-east-1",
					service: "sts",
				});
				const res = await fetchImpl(signed.url, { headers: signed.headers });
				if (!res.ok) return refusedOr(res, label);
				const xml = await res.text();
				const arn = /<Arn>([^<]+)<\/Arn>/.exec(xml)?.[1] ?? "";
				const account = /<Account>([^<]+)<\/Account>/.exec(xml)?.[1] ?? "";
				return { ok: true, checked: true, account: { name: arn.split(":").pop() || account, id: account || undefined } };
			}
			case "runpod": {
				const res = await fetchImpl("https://api.runpod.io/graphql", {
					method: "POST",
					headers: { "content-type": "application/json", authorization: `Bearer ${values.apiKey}` },
					body: JSON.stringify({ query: "query { myself { id email } }" }),
				});
				if (!res.ok) return refusedOr(res, label);
				const body = (await res.json().catch(() => null)) as { data?: { myself?: { id?: string; email?: string } | null }; errors?: unknown[] } | null;
				const me = body?.data?.myself;
				if (!me) return { ok: false, reason: "refused", message: `${label} did not accept that key.` };
				return { ok: true, checked: true, account: { name: me.email || me.id || label, id: me.id } };
			}
			case "clore": {
				const res = await fetchImpl("https://api.clore.ai/v1/wallets", { headers: { auth: values.apiKey } });
				if (!res.ok) return refusedOr(res, label);
				const body = (await res.json().catch(() => null)) as { code?: number } | null;
				// Clore answers 200 with a non-zero code for a bad key.
				if (body?.code !== 0) return { ok: false, reason: "refused", message: `${label} did not accept that key.` };
				return { ok: true, checked: true, account: null };
			}
			case "modal":
			case "salad":
				return { ok: true, checked: false, account: null };
		}
	} catch {
		return { ok: false, reason: "unreachable", message: `Could not reach ${label}; try again in a minute.` };
	}
}

/** Hugging Face's own answer for a token: the username, and what the token may do. */
export async function checkHuggingFaceToken(token: string, fetchImpl: FetchLike = fetch): Promise<ComputeCheck> {
	const res = await fetchImpl("https://huggingface.co/api/whoami-v2", { headers: { authorization: `Bearer ${token}` } });
	if (!res.ok) return refusedOr(res, "Hugging Face");
	const me = (await res.json().catch(() => null)) as { name?: string; id?: string } | null;
	if (!me?.name) return { ok: false, reason: "refused", message: "Hugging Face did not accept that token." };
	return { ok: true, checked: true, account: { name: me.name, id: me.id } };
}
