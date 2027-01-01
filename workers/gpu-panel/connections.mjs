/**
 * Where a machine saves files for its owner, without Action Editor in the middle:
 * the AI Generation Machine's panel (gpu-panel.mjs) and the self-hosted editor
 * (workers/aws/editor/server.ts) both use this module.
 *
 *   actioneditor  Sign in with Action Editor (OAuth 2.1 + PKCE against
 *                 actioneditor.com, a public client registered for this
 *                 machine's own https address), then files go into the
 *                 account's library through its MCP tools. The account's own
 *                 storage setting decides where they land after that, for
 *                 example a HighLevel location connected on the site.
 *   highlevel     A Private Integration token and a location id: files go
 *                 straight into that location's Media Library.
 *   s3            A bucket: the instance's IAM role, or an access key.
 *
 * Every secret stays in one file on the machine (mode 600). Nothing here runs
 * until the owner connects a service.
 */
import { createHash, createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * The Action Editor site this machine signs in with: EC_ACTION_EDITOR_ORIGIN,
 * else EC_APP_ORIGIN (the image sets it when it is built, panel.Dockerfile).
 * No built-in default: a machine built from this repo by someone else must
 * not send its sign-in to another operator's site.
 */
/** @param {Record<string, string | undefined>} [env] */
export function actionEditorOrigin(env = process.env) {
	return String(env.EC_ACTION_EDITOR_ORIGIN || env.EC_APP_ORIGIN || "").trim().replace(/\/+$/, "");
}
export const ACTION_EDITOR_ORIGIN = actionEditorOrigin();
const GHL_API = "https://services.leadconnectorhq.com";
const GHL_MEDIAS_VERSION = "2021-07-28";

export const PROVIDERS = ["actioneditor", "highlevel", "s3"];

/** @typedef {{ provider: string, label: string, ready: boolean, detail: string }} ConnectionSummary */

/**
 * @param {string} dir  where connections.json is kept
 * @param {{ fetchImpl?: typeof fetch, now?: () => number, log?: (line: string) => void, origin?: string }} [opts]
 */
export function createConnections(dir, opts = {}) {
	const doFetch = opts.fetchImpl || ((url, init) => fetch(url, init));
	const now = opts.now || (() => Date.now());
	/** The Action Editor site, or a clear error when the machine was built without one. */
	const aeOrigin = () => {
		const origin = String(opts.origin ?? actionEditorOrigin()).replace(/\/+$/, "");
		if (!/^(?:https:\/\/[a-z0-9.-]+|http:\/\/(?:localhost|127\.0\.0\.1))(?::\d+)?$/i.test(origin)) {
			throw new Error("This machine has no Action Editor site set. Set EC_APP_ORIGIN to it (https://…) and restart the panel.");
		}
		return origin;
	};
	const log = opts.log || (() => {});
	const file = path.join(dir, "connections.json");

	/** @returns {Record<string, any>} */
	function load() {
		try {
			return JSON.parse(fs.readFileSync(file, "utf8"));
		} catch {
			return {};
		}
	}
	/** @param {Record<string, any>} all */
	function save(all) {
		fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
		fs.writeFileSync(`${file}.tmp`, JSON.stringify(all, null, 2), { mode: 0o600 });
		fs.renameSync(`${file}.tmp`, file);
	}
	/** @param {string} provider @param {any} value */
	function put(provider, value) {
		const all = load();
		if (value === null) delete all[provider];
		else all[provider] = value;
		save(all);
	}

	/** What the settings page shows: no secret ever leaves this function. @returns {ConnectionSummary[]} */
	function summaries() {
		const all = load();
		return PROVIDERS.map((provider) => {
			const c = all[provider];
			if (provider === "actioneditor") {
				return { provider, label: "Action Editor account", ready: Boolean(c?.refreshToken || c?.accessToken), detail: c?.accountLabel || "" };
			}
			if (provider === "highlevel") {
				return { provider, label: "HighLevel", ready: Boolean(c?.token && c?.locationId), detail: c?.locationId ? `location ${c.locationId}` : "" };
			}
			return { provider, label: "Amazon S3", ready: Boolean(c?.bucket), detail: c?.bucket ? `s3://${c.bucket}/${c.prefix || ""}` : "" };
		});
	}

	// ------------------------------------------------------------ Action Editor

	/**
	 * Start "Sign in with Action Editor": register this machine as a public
	 * client for `redirectUri` (once per address), and answer the authorize URL.
	 * @param {string} redirectUri  https://<this machine>/…/callback
	 */
	async function actionEditorStart(redirectUri) {
		const all = load();
		let client = all.actioneditor?.client;
		if (!client?.clientId || client.redirectUri !== redirectUri) {
			const res = await doFetch(`${aeOrigin()}/api/oauth/register`, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					client_name: "Action Editor on AWS",
					redirect_uris: [redirectUri],
					token_endpoint_auth_method: "none",
					grant_types: ["authorization_code", "refresh_token"],
					response_types: ["code"],
					scope: "mcp account:read",
				}),
			});
			const body = await res.json().catch(() => ({}));
			if (!res.ok || !body.client_id) throw new Error(body.error_description || body.error || `Action Editor refused the registration (${res.status})`);
			client = { clientId: body.client_id, redirectUri };
		}
		const verifier = randomBytes(32).toString("base64url");
		const state = randomBytes(16).toString("base64url");
		put("actioneditor", { ...(all.actioneditor || {}), client, pending: { verifier, state, at: now() } });
		const url = new URL(`${aeOrigin()}/api/oauth/authorize`);
		url.searchParams.set("response_type", "code");
		url.searchParams.set("client_id", client.clientId);
		url.searchParams.set("redirect_uri", redirectUri);
		url.searchParams.set("scope", "mcp account:read");
		url.searchParams.set("state", state);
		url.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
		url.searchParams.set("code_challenge_method", "S256");
		return url.toString();
	}

	/** The callback: trade the code for tokens. @param {URLSearchParams} query */
	async function actionEditorFinish(query) {
		const all = load();
		const c = all.actioneditor || {};
		const pending = c.pending;
		if (!pending || query.get("state") !== pending.state || now() - pending.at > 15 * 60_000) throw new Error("That sign-in expired. Start it again.");
		if (query.get("error")) throw new Error(query.get("error_description") || query.get("error") || "Sign-in was not allowed.");
		const tokens = await tokenRequest({
			grant_type: "authorization_code",
			code: query.get("code") || "",
			redirect_uri: c.client.redirectUri,
			client_id: c.client.clientId,
			code_verifier: pending.verifier,
		});
		put("actioneditor", { client: c.client, ...tokens, accountLabel: `signed in ${new Date(now()).toISOString().slice(0, 10)}` });
	}

	/** @param {Record<string, string>} form */
	async function tokenRequest(form) {
		const res = await doFetch(`${aeOrigin()}/api/oauth/token`, {
			method: "POST",
			headers: { "Content-Type": "application/x-www-form-urlencoded" },
			body: new URLSearchParams(form).toString(),
		});
		const body = await res.json().catch(() => ({}));
		if (!res.ok || !body.access_token) throw new Error(body.error_description || body.error || `Action Editor refused the sign-in (${res.status})`);
		return {
			accessToken: body.access_token,
			refreshToken: body.refresh_token || "",
			expiresAt: now() + (Number(body.expires_in) || 3600) * 1000,
		};
	}

	async function actionEditorToken() {
		const c = load().actioneditor;
		if (!c?.accessToken) throw new Error("Sign in with Action Editor first.");
		if (c.expiresAt - now() > 60_000) return c.accessToken;
		if (!c.refreshToken) throw new Error("Sign in with Action Editor again.");
		const tokens = await tokenRequest({ grant_type: "refresh_token", refresh_token: c.refreshToken, client_id: c.client.clientId });
		put("actioneditor", { ...c, ...tokens, refreshToken: tokens.refreshToken || c.refreshToken });
		return tokens.accessToken;
	}

	/** One MCP tool call on the account. @param {string} name @param {Record<string, unknown>} args */
	async function mcpCall(name, args) {
		const token = await actionEditorToken();
		const res = await doFetch(`${aeOrigin()}/api/mcp`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
			body: JSON.stringify({ jsonrpc: "2.0", id: randomBytes(6).toString("hex"), method: "tools/call", params: { name, arguments: args } }),
		});
		const text = await res.text();
		if (!res.ok) throw new Error(`Action Editor answered ${res.status}`);
		return parseMcpResult(text);
	}

	// ------------------------------------------------------------ HighLevel

	/** @param {{ token: string, locationId: string, folderId?: string }} input */
	function setHighLevel(input) {
		const token = String(input.token || "").trim();
		const locationId = String(input.locationId || "").trim();
		if (!/^pit-[A-Za-z0-9-]{10,}$/.test(token)) throw new Error("Paste a Private Integration token (it starts with pit-).");
		if (!/^[A-Za-z0-9]{10,40}$/.test(locationId)) throw new Error("Paste the sub-account's location ID.");
		put("highlevel", { token, locationId, folderId: String(input.folderId || "").trim() });
	}

	// ------------------------------------------------------------ S3

	/** @param {{ bucket: string, region: string, prefix?: string, accessKeyId?: string, secretAccessKey?: string }} input */
	function setS3(input) {
		const bucket = String(input.bucket || "").trim();
		const region = String(input.region || "").trim();
		if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(bucket)) throw new Error("That is not an S3 bucket name.");
		if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) throw new Error("Name the bucket's region, such as us-east-1.");
		const accessKeyId = String(input.accessKeyId || "").trim();
		const secretAccessKey = String(input.secretAccessKey || "").trim();
		if (Boolean(accessKeyId) !== Boolean(secretAccessKey)) throw new Error("Give both the access key ID and the secret, or neither to use the instance's role.");
		const prefix = String(input.prefix || "").trim().replace(/^\/+/, "");
		put("s3", { bucket, region, prefix: prefix && !prefix.endsWith("/") ? `${prefix}/` : prefix, ...(accessKeyId ? { accessKeyId, secretAccessKey } : {}) });
	}

	/** Keys from the instance's IAM role (IMDSv2), or the ones the owner gave. */
	async function s3Credentials(c) {
		if (c.accessKeyId) return { accessKeyId: c.accessKeyId, secretAccessKey: c.secretAccessKey, sessionToken: "" };
		const tokenRes = await doFetch("http://169.254.169.254/latest/api/token", { method: "PUT", headers: { "X-aws-ec2-metadata-token-ttl-seconds": "300" } });
		const imds = await tokenRes.text();
		const headers = { "X-aws-ec2-metadata-token": imds };
		const role = (await (await doFetch("http://169.254.169.254/latest/meta-data/iam/security-credentials/", { headers })).text()).trim().split("\n")[0];
		if (!role) throw new Error("This instance has no IAM role. Attach one that may write to the bucket, or give an access key.");
		const creds = await (await doFetch(`http://169.254.169.254/latest/meta-data/iam/security-credentials/${role}`, { headers })).json();
		return { accessKeyId: creds.AccessKeyId, secretAccessKey: creds.SecretAccessKey, sessionToken: creds.Token || "" };
	}

	// ------------------------------------------------------------ saving

	/**
	 * Save one file to a connected service.
	 * @param {string} provider
	 * @param {{ filePath: string, name: string, type: string }} input
	 * @returns {Promise<{ url: string }>}
	 */
	async function saveFile(provider, input) {
		const name = safeName(input.name);
		const type = input.type || "application/octet-stream";
		const size = fs.statSync(input.filePath).size;
		const blob = await fs.openAsBlob(input.filePath, { type });
		if (provider === "actioneditor") {
			const ticket = await mcpCall("source_upload_url", { filename: name, contentType: type, sizeBytes: size });
			if (!ticket?.uploadUrl || !ticket.fileUrl) throw new Error("Action Editor gave no upload address.");
			const put = await doFetch(ticket.uploadUrl, { method: "PUT", headers: { "content-type": type, "x-upsert": "true" }, body: blob });
			if (!put.ok) throw new Error(`The upload to your account failed (${put.status}).`);
			const mediaType = type.startsWith("video/") ? "video" : type.startsWith("audio/") ? "audio" : "image";
			const added = await mcpCall("source_add_from_url", { url: ticket.fileUrl, name, mediaType, ...(ticket.projectId ? { projectId: ticket.projectId } : {}) });
			// item.url is the permanent copy; the staging fileUrl is deleted once it is copied.
			return { url: added?.item?.url || added?.fileUrl || added?.url || ticket.fileUrl };
		}
		if (provider === "highlevel") {
			const c = load().highlevel;
			if (!c?.token) throw new Error("Connect HighLevel first.");
			const form = new FormData();
			form.append("hosted", "false");
			form.append("name", name);
			if (c.folderId) form.append("parentId", c.folderId);
			form.append("file", blob, name);
			const url = new URL(`${GHL_API}/medias/upload-file`);
			url.searchParams.set("altId", c.locationId);
			url.searchParams.set("altType", "location");
			const res = await doFetch(url.toString(), { method: "POST", headers: { Accept: "application/json", Version: GHL_MEDIAS_VERSION, Authorization: `Bearer ${c.token}` }, body: form });
			const body = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(`HighLevel refused the file (${res.status}): ${body.message || ""}`.trim());
			return { url: body.url || body.fileUrl || "" };
		}
		if (provider === "s3") {
			const c = load().s3;
			if (!c?.bucket) throw new Error("Connect a bucket first.");
			const creds = await s3Credentials(c);
			const key = `${c.prefix || ""}${name}`;
			const host = `${c.bucket}.s3.${c.region}.amazonaws.com`;
			const keyPath = `/${key.split("/").map(encodeURIComponent).join("/")}`;
			const headers = signS3Put({ host, path: keyPath, region: c.region, type, size, creds, date: new Date(now()) });
			const res = await doFetch(`https://${host}${keyPath}`, { method: "PUT", headers, body: blob, duplex: "half" });
			if (!res.ok) throw new Error(`S3 refused the file (${res.status}): ${(await res.text().catch(() => "")).slice(0, 200)}`);
			return { url: `s3://${c.bucket}/${key}` };
		}
		throw new Error("Unknown destination.");
	}

	/**
	 * A finished video into the signed-in Action Editor account's review queue,
	 * with its copy, so the account's posting and auto-posting take over
	 * (through our shared HighLevel or the owner's own). Uploads it as
	 * saveFile("actioneditor") does, then queue_add_video.
	 * @param {{ filePath: string, name: string, type: string, title: string, description: string, hashtags: string[], durationSec?: number, ratioId?: string, pipelineId?: string, footageGaps?: unknown[] }} input
	 * @returns {Promise<{ queueItemId: string, pipelineId: string, pipelineName: string, reviewUrl: string }>}
	 */
	async function sendToReview(input) {
		if (!load().actioneditor) throw new Error("Sign in with Action Editor on this machine first.");
		const saved = await saveFile("actioneditor", { filePath: input.filePath, name: input.name, type: input.type || "video/mp4" });
		const added = await mcpCall("queue_add_video", {
			videoUrl: saved.url,
			title: input.title || "",
			description: input.description || "",
			hashtags: Array.isArray(input.hashtags) ? input.hashtags : [],
			...(input.durationSec ? { durationSec: input.durationSec } : {}),
			...(input.ratioId ? { ratioId: input.ratioId } : {}),
			...(input.pipelineId ? { pipelineId: input.pipelineId } : {}),
			...(input.footageGaps?.length ? { footageGaps: input.footageGaps } : {}),
		});
		const queueItemId = added?.item?.id;
		if (!queueItemId) throw new Error("Action Editor did not add the video to the review queue.");
		return {
			queueItemId,
			pipelineId: added.pipelineId || "",
			pipelineName: added.pipelineName || "",
			reviewUrl: `${aeOrigin()}/app`,
		};
	}

	return {
		summaries,
		disconnect: (/** @type {string} */ provider) => put(provider, null),
		actionEditorStart,
		actionEditorFinish,
		mcpCall,
		sendToReview,
		setHighLevel,
		setS3,
		saveFile,
		/** Saving every finished result here automatically (one destination or none). */
		autoSave: () => load().autoSave || "",
		setAutoSave: (/** @type {string} */ provider) => {
			const all = load();
			if (provider && !PROVIDERS.includes(provider)) throw new Error("Unknown destination.");
			all.autoSave = provider || "";
			save(all);
		},
		log,
	};
}

/** A file name a service will take: no folders, no control characters. @param {string} name */
export function safeName(name) {
	let swapped = "";
	// Slashes and control characters (below U+0020) each become "_"; a regex range of control characters fails lint.
	for (const ch of String(name || "file")) swapped += ch === "\\" || ch === "/" || ch.charCodeAt(0) < 0x20 ? "_" : ch;
	const clean = swapped.replace(/^\.+/, "").slice(0, 200);
	return clean || "file";
}

/** The tool's answer from an MCP reply (JSON or one SSE event): structuredContent, else its JSON text. @param {string} text */
export function parseMcpResult(text) {
	const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
	const message = JSON.parse(dataLine ? dataLine.slice(5) : text);
	if (message.error) throw new Error(message.error.message || "Action Editor refused the call.");
	const result = message.result || {};
	if (result.isError) {
		const said = result.content?.find((c) => c.type === "text")?.text;
		throw new Error(said || "Action Editor refused the call.");
	}
	if (result.structuredContent) return result.structuredContent;
	const textPart = result.content?.find((c) => c.type === "text")?.text;
	try {
		return textPart ? JSON.parse(textPart) : {};
	} catch {
		return { text: textPart };
	}
}

/**
 * Signature Version 4 headers for one S3 PUT whose body is not hashed
 * (UNSIGNED-PAYLOAD, allowed over HTTPS).
 * @param {{ host: string, path: string, region: string, type: string, size: number, date: Date, creds: { accessKeyId: string, secretAccessKey: string, sessionToken: string } }} input
 */
export function signS3Put(input) {
	const amzDate = input.date.toISOString().replace(/[:-]|\.\d{3}/g, "");
	const day = amzDate.slice(0, 8);
	const headers = {
		"content-length": String(input.size),
		"content-type": input.type,
		host: input.host,
		"x-amz-content-sha256": "UNSIGNED-PAYLOAD",
		"x-amz-date": amzDate,
		...(input.creds.sessionToken ? { "x-amz-security-token": input.creds.sessionToken } : {}),
	};
	const names = Object.keys(headers).sort();
	const canonical = ["PUT", input.path, "", ...names.map((n) => `${n}:${headers[n]}`), "", names.join(";"), "UNSIGNED-PAYLOAD"].join("\n");
	const scope = `${day}/${input.region}/s3/aws4_request`;
	const toSign = ["AWS4-HMAC-SHA256", amzDate, scope, createHash("sha256").update(canonical).digest("hex")].join("\n");
	const hmac = (key, data) => createHmac("sha256", key).update(data).digest();
	const signingKey = hmac(hmac(hmac(hmac(`AWS4${input.creds.secretAccessKey}`, day), input.region), "s3"), "aws4_request");
	const signature = createHmac("sha256", signingKey).update(toSign).digest("hex");
	const { host: _host, ...sent } = headers;
	return { ...sent, Authorization: `AWS4-HMAC-SHA256 Credential=${input.creds.accessKeyId}/${scope}, SignedHeaders=${names.join(";")}, Signature=${signature}` };
}
