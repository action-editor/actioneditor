/**
 * "Sign in with Hugging Face" for the control page, by hand (no Gradio): the
 * Space's README turns it on (`hf_oauth: true`) and Hugging Face injects
 * OAUTH_CLIENT_ID / OAUTH_CLIENT_SECRET / OPENID_PROVIDER_URL. PKCE code flow,
 * state checked, then the page is the Space owner's only:
 *
 *   - the signed-in user's name is the Space's owner (HF_SPACE_OWNER, older
 *     SPACE_AUTHOR_NAME), or
 *   - their user id is SPACE_CREATOR_USER_ID (a Space under an organisation), or
 *   - their name is in AE_PANEL_USERS (comma separated; the owner may add people).
 *
 * The session is a cookie signed with SPACE_SIGNING_SECRET (HF gives every Space
 * one, so a restart keeps the owner signed in).
 *
 * Sign-in also asks for write-repos, so the Space can save the owner's results
 * to a bucket of theirs (it writes to a bucket but cannot create one). The token
 * is kept in a second cookie, encrypted (AES-256-GCM with a key from the same
 * secret), and in memory for jobs that run while nobody has the page open
 * (MCP calls): a restart forgets it until the owner opens the page again.
 * Without OAuth set up there is no sign-in at all: the page stays locked.
 */

import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

export interface PanelUser {
	name: string;
	id: string;
}

/** The owner's Hugging Face token from sign-in, and the bucket they picked. */
export interface HfGrant {
	token: string;
	/** Unix seconds. */
	exp: number;
	user: string;
	bucket?: string;
}

const SESSION_COOKIE = "ae_panel";
const TOKEN_COOKIE = "ae_panel_hf";
const FLOW_COOKIE = "ae_panel_flow";
const SESSION_S = 8 * 60 * 60;

const b64u = (b: Buffer) => b.toString("base64url");

export class PanelAuth {
	private readonly key: Buffer;
	private readonly box: Buffer;
	/** The newest grant of an allowed user, for work that runs with nobody on the page. */
	private latest: HfGrant | null = null;
	readonly provider: string;
	readonly clientId: string;
	private readonly clientSecret: string;
	readonly owner: string;
	private readonly creatorId: string;
	private readonly extraUsers: string[];
	/** Local runs only (never on Hugging Face): a fixed user, for checks. */
	private readonly devUser: string;

	constructor(
		private readonly publicUrl: string,
		env: Record<string, string | undefined> = process.env,
	) {
		this.provider = (env.OPENID_PROVIDER_URL ?? "https://huggingface.co").replace(/\/+$/, "");
		this.clientId = env.OAUTH_CLIENT_ID ?? "";
		this.clientSecret = env.OAUTH_CLIENT_SECRET ?? "";
		this.owner = env.HF_SPACE_OWNER ?? env.SPACE_AUTHOR_NAME ?? "";
		this.creatorId = env.SPACE_CREATOR_USER_ID ?? "";
		this.extraUsers = (env.AE_PANEL_USERS ?? "")
			.split(/[,\s]+/)
			.map((s) => s.trim().toLowerCase())
			.filter(Boolean);
		const onHf = Boolean(env.SPACE_ID || env.HF_SPACE_ID);
		this.devUser = !onHf ? (env.AE_PANEL_DEV_USER ?? "") : "";
		const secret = env.SPACE_SIGNING_SECRET || env.OAUTH_CLIENT_SECRET || "";
		this.key = secret ? createHash("sha256").update(`ae-panel:${secret}`).digest() : randomBytes(32);
		this.box = createHash("sha256").update(`ae-panel-box:${secret || this.key.toString("hex")}`).digest();
	}

	/** Sign-in is set up (HF OAuth on, or a local check). */
	enabled(): boolean {
		return Boolean(this.clientId) || Boolean(this.devUser);
	}

	allowed(u: PanelUser): boolean {
		const name = u.name.toLowerCase();
		if (this.owner && name === this.owner.toLowerCase()) return true;
		if (this.creatorId && u.id === this.creatorId) return true;
		if (this.extraUsers.includes(name)) return true;
		return Boolean(this.devUser) && u.name === this.devUser;
	}

	private sign(text: string): string {
		return b64u(createHmac("sha256", this.key).update(text).digest());
	}

	private sealed(payload: object, maxAgeS: number): string {
		const body = b64u(Buffer.from(JSON.stringify({ ...payload, exp: Math.floor(Date.now() / 1000) + maxAgeS })));
		return `${body}.${this.sign(body)}`;
	}

	private opened<T>(value: string | undefined): T | null {
		if (!value) return null;
		const [body, sig] = value.split(".");
		if (!body || !sig) return null;
		const want = Buffer.from(this.sign(body));
		const got = Buffer.from(sig);
		if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
		try {
			const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as T & { exp: number };
			return p.exp > Date.now() / 1000 ? p : null;
		} catch {
			return null;
		}
	}

	private cookie(name: string, value: string, maxAgeS: number): string {
		const secure = this.publicUrl.startsWith("https:") ? "; Secure" : "";
		return `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeS}${secure}`;
	}

	/** The signed-in user from the request's cookie, or null. */
	user(cookieHeader: string | undefined): PanelUser | null {
		if (this.devUser) return { name: this.devUser, id: "dev" };
		const v = readCookie(cookieHeader, SESSION_COOKIE);
		return this.opened<PanelUser>(v);
	}

	/** Where "Sign in" goes, and the cookie that remembers this attempt. */
	start(): { location: string; setCookie: string } {
		const state = b64u(randomBytes(18));
		const verifier = b64u(randomBytes(32));
		const challenge = b64u(createHash("sha256").update(verifier).digest());
		const q = new URLSearchParams({
			client_id: this.clientId,
			redirect_uri: `${this.publicUrl}/login/callback`,
			scope: "openid profile write-repos",
			response_type: "code",
			state,
			code_challenge: challenge,
			code_challenge_method: "S256",
		});
		return { location: `${this.provider}/oauth/authorize?${q}`, setCookie: this.cookie(FLOW_COOKIE, this.sealed({ state, verifier }, 600), 600) };
	}

	/** Finishes the sign-in. Returns the user and the session cookie, or a reason. */
	async finish(url: URL, cookieHeader: string | undefined): Promise<{ user: PanelUser; setCookie: string[] } | { error: string }> {
		const flow = this.opened<{ state: string; verifier: string }>(readCookie(cookieHeader, FLOW_COOKIE));
		const code = url.searchParams.get("code");
		if (!flow || !code || url.searchParams.get("state") !== flow.state) return { error: "That sign-in link is old or was not started here. Try again." };
		const body = new URLSearchParams({ client_id: this.clientId, code, grant_type: "authorization_code", redirect_uri: `${this.publicUrl}/login/callback`, code_verifier: flow.verifier });
		const headers: Record<string, string> = { "content-type": "application/x-www-form-urlencoded" };
		if (this.clientSecret) headers.authorization = `Basic ${Buffer.from(`${this.clientId}:${this.clientSecret}`).toString("base64")}`;
		const tr = await fetch(`${this.provider}/oauth/token`, { method: "POST", headers, body });
		if (!tr.ok) return { error: `Hugging Face did not accept the sign-in (${tr.status}).` };
		const got = (await tr.json()) as { access_token?: string; expires_in?: number };
		const token = got.access_token;
		if (!token) return { error: "Hugging Face sent no token." };
		const ur = await fetch(`${this.provider}/oauth/userinfo`, { headers: { authorization: `Bearer ${token}` } });
		if (!ur.ok) return { error: `Could not read who signed in (${ur.status}).` };
		const info = (await ur.json()) as { sub?: string; preferred_username?: string; name?: string };
		const user: PanelUser = { name: String(info.preferred_username ?? info.name ?? ""), id: String(info.sub ?? "") };
		if (!user.name) return { error: "Hugging Face did not say who signed in." };
		const grantS = Math.max(60, Math.min(SESSION_S, Number(got.expires_in) || SESSION_S));
		const grant: HfGrant = { token, exp: Math.floor(Date.now() / 1000) + grantS, user: user.name };
		const old = this.grant(cookieHeader);
		if (old?.bucket && old.user === user.name) grant.bucket = old.bucket;
		if (this.allowed(user)) this.latest = grant;
		return {
			user,
			setCookie: [this.cookie(SESSION_COOKIE, this.sealed(user, SESSION_S), SESSION_S), this.grantCookie(grant), this.cookie(FLOW_COOKIE, "", 0)],
		};
	}

	/** The request's Hugging Face grant (still valid), and it becomes the newest one kept in memory. */
	grant(cookieHeader: string | undefined): HfGrant | null {
		const v = readCookie(cookieHeader, TOKEN_COOKIE);
		if (!v) return null;
		try {
			const raw = Buffer.from(v, "base64url");
			const iv = raw.subarray(0, 12);
			const tag = raw.subarray(12, 28);
			const d = createDecipheriv("aes-256-gcm", this.box, iv);
			d.setAuthTag(tag);
			const g = JSON.parse(Buffer.concat([d.update(raw.subarray(28)), d.final()]).toString("utf8")) as HfGrant;
			if (!g.token || g.exp <= Date.now() / 1000) return null;
			if (!this.latest || this.latest.exp < g.exp || this.latest.user === g.user) this.latest = g;
			return g;
		} catch {
			return null;
		}
	}

	/** The newest valid grant seen (sign-in or a page visit since the Space started). */
	latestGrant(): HfGrant | null {
		return this.latest && this.latest.exp > Date.now() / 1000 + 30 ? this.latest : null;
	}

	/** A cookie keeping `grant` (with the picked bucket) until the token ends. */
	grantCookie(grant: HfGrant): string {
		const iv = randomBytes(12);
		const c = createCipheriv("aes-256-gcm", this.box, iv);
		const body = Buffer.concat([c.update(JSON.stringify(grant), "utf8"), c.final()]);
		const value = Buffer.concat([iv, c.getAuthTag(), body]).toString("base64url");
		return this.cookie(TOKEN_COOKIE, value, Math.max(0, grant.exp - Math.floor(Date.now() / 1000)));
	}

	/** Remembers the picked bucket on the grant (memory and cookie). */
	pickBucket(grant: HfGrant, bucket: string): string {
		grant.bucket = bucket;
		if (this.latest?.user === grant.user) this.latest = { ...this.latest, bucket, token: grant.token, exp: grant.exp };
		return this.grantCookie(grant);
	}

	signOut(): string[] {
		return [this.cookie(SESSION_COOKIE, "", 0), this.cookie(TOKEN_COOKIE, "", 0)];
	}
}

export function readCookie(header: string | undefined, name: string): string | undefined {
	for (const part of (header ?? "").split(/;\s*/)) {
		const i = part.indexOf("=");
		if (i > 0 && part.slice(0, i) === name) return part.slice(i + 1);
	}
	return undefined;
}
