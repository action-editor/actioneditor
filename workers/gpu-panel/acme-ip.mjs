/**
 * A trusted certificate for the machine's public IP address, from Let's Encrypt.
 *
 * Let's Encrypt issues certificates for an IP address (no domain name needed) with
 * its six-day "shortlived" profile. This is a small ACME (RFC 8555) client on Node's
 * own crypto: an ES256 account key, an http-01 challenge the caller serves on port 80,
 * and a CSR from openssl (already in the image). Nothing runs unless the owner asks.
 */
import { createHash, createPrivateKey, generateKeyPairSync, sign as cryptoSign, X509Certificate } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const LETSENCRYPT = "https://acme-v02.api.letsencrypt.org/directory";
export const LETSENCRYPT_STAGING = "https://acme-staging-v02.api.letsencrypt.org/directory";
export const LETSENCRYPT_TERMS = "https://letsencrypt.org/repository/";

export function b64url(data) {
	return Buffer.from(data).toString("base64url");
}

export function newAccountKeyPem() {
	const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
	return privateKey.export({ type: "pkcs8", format: "pem" }).toString();
}

export function publicJwk(keyPem) {
	const jwk = createPrivateKey(keyPem).export({ format: "jwk" });
	return { crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y };
}

/** RFC 7638: the SHA-256 of the JWK's required members in lexical order. */
export function jwkThumbprint(jwk) {
	const canonical = JSON.stringify({ crv: jwk.crv, kty: jwk.kty, x: jwk.x, y: jwk.y });
	return b64url(createHash("sha256").update(canonical).digest());
}

export function keyAuthorization(token, jwk) {
	return `${token}.${jwkThumbprint(jwk)}`;
}

/**
 * A flattened JWS, ES256 (raw r||s), with jwk for new accounts and kid after.
 * @param {string} keyPem
 * @param {{ url: string, nonce: string, kid?: string, payload: unknown }} opts
 */
export function signJws(keyPem, { url, nonce, kid, payload }) {
	const header = { alg: "ES256", nonce, url, ...(kid ? { kid } : { jwk: publicJwk(keyPem) }) };
	const protectedB64 = b64url(JSON.stringify(header));
	const payloadB64 = payload === "" ? "" : b64url(JSON.stringify(payload));
	const signature = cryptoSign("sha256", Buffer.from(`${protectedB64}.${payloadB64}`), {
		key: createPrivateKey(keyPem),
		dsaEncoding: "ieee-p1363",
	});
	return { protected: protectedB64, payload: payloadB64, signature: b64url(signature) };
}

export function isPublicIpv4(ip) {
	const parts = String(ip || "").split(".");
	if (parts.length !== 4 || !parts.every((part) => /^\d{1,3}$/.test(part) && Number(part) <= 255)) return false;
	const [a, b] = parts.map(Number);
	if (a === 10 || a === 127 || a === 0 || a >= 224) return false;
	if (a === 169 && b === 254) return false;
	if (a === 172 && b >= 16 && b <= 31) return false;
	if (a === 192 && b === 168) return false;
	if (a === 100 && b >= 64 && b <= 127) return false;
	return true;
}

/** A P-256 key and a DER CSR whose only name is the IP address (no CN). */
export function ipCsr(ip, opensslBin = "openssl") {
	if (!isPublicIpv4(ip)) throw new Error(`${ip} is not a public IPv4 address`);
	const dir = mkdtempSync(join(tmpdir(), "ec-csr-"));
	try {
		const keyPath = join(dir, "key.pem");
		const csrPath = join(dir, "csr.der");
		const keyPem = createPrivateKey(newAccountKeyPem()).export({ type: "pkcs8", format: "pem" }).toString();
		writeFileSync(keyPath, keyPem, { mode: 0o600 });
		const made = spawnSync(opensslBin, ["req", "-new", "-key", keyPath, "-subj", "/", "-addext", `subjectAltName=IP:${ip}`, "-outform", "DER", "-out", csrPath], { stdio: "pipe" });
		if (made.status !== 0) throw new Error(`openssl could not make the CSR: ${String(made.stderr || "").trim()}`);
		return { keyPem, csrDer: readFileSync(csrPath) };
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Days until the certificate's notAfter, or -1 if it can't be read. */
export function certDaysLeft(certPem, now = Date.now()) {
	try {
		const cert = new X509Certificate(certPem);
		return (Date.parse(cert.validTo) - now) / 86_400_000;
	} catch {
		return -1;
	}
}

export function certCoversIp(certPem, ip) {
	try {
		const names = new X509Certificate(certPem).subjectAltName || "";
		return names.split(",").map((item) => item.trim()).includes(`IP Address:${ip}`);
	} catch {
		return false;
	}
}

/** Renew when it is for another address, unreadable, or has under 3 days left. */
export function needsRenewal(certPem, ip, now = Date.now()) {
	if (!certPem || !certCoversIp(certPem, ip)) return true;
	return certDaysLeft(certPem, now) < 3;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Issue a certificate for `ip`.
 *   account: { keyPem, kid? } (kid is filled in and returned)
 *   serveChallenge(token, keyAuth) -> undo(): the caller answers
 *     GET /.well-known/acme-challenge/<token> with keyAuth on port 80.
 */
export async function issueIpCertificate({ ip, account, serveChallenge, directory = LETSENCRYPT, fetchImpl = globalThis.fetch, pollMs = 2000, timeoutMs = 180_000, opensslBin = "openssl", log = () => {} }) {
	if (!isPublicIpv4(ip)) throw new Error(`${ip} is not a public IPv4 address`);
	const dir = await (await fetchImpl(directory)).json();
	let nonce = "";
	const freshNonce = async () => {
		const res = await fetchImpl(dir.newNonce, { method: "HEAD" });
		return res.headers.get("replay-nonce") || "";
	};
	const post = async (url, payload, useKid = true) => {
		for (let attempt = 0; attempt < 3; attempt += 1) {
			if (!nonce) nonce = await freshNonce();
			const body = signJws(account.keyPem, { url, nonce, kid: useKid ? account.kid : undefined, payload });
			const res = await fetchImpl(url, { method: "POST", headers: { "Content-Type": "application/jose+json" }, body: JSON.stringify(body) });
			nonce = res.headers.get("replay-nonce") || "";
			const type = res.headers.get("content-type") || "";
			const data = type.includes("json") ? await res.json() : await res.text();
			if (res.ok) return { res, data };
			if (data?.type === "urn:ietf:params:acme:error:badNonce") continue;
			const detail = typeof data === "string" ? data : data?.detail || JSON.stringify(data);
			throw new Error(`Let's Encrypt said: ${detail}`);
		}
		throw new Error("Let's Encrypt kept rejecting the request nonce");
	};
	const deadline = Date.now() + timeoutMs;
	const pollUntil = async (url, done, what) => {
		for (;;) {
			const { data } = await post(url, "");
			if (data.status === "invalid") {
				const why = data.challenges?.find((item) => item.error)?.error?.detail || data.error?.detail || "";
				throw new Error(`${what} failed${why ? `: ${why}` : ""}`);
			}
			if (done(data)) return data;
			if (Date.now() > deadline) throw new Error(`${what} timed out`);
			await sleep(pollMs);
		}
	};

	if (!account.kid) {
		const { res } = await post(dir.newAccount, { termsOfServiceAgreed: true }, false);
		account.kid = res.headers.get("location");
		log("account ready");
	}
	const profiles = dir.meta?.profiles || {};
	const orderPayload = { identifiers: [{ type: "ip", value: ip }], ...(Object.hasOwn(profiles, "shortlived") ? { profile: "shortlived" } : {}) };
	const { res: orderRes, data: order } = await post(dir.newOrder, orderPayload);
	const orderUrl = orderRes.headers.get("location");
	const jwk = publicJwk(account.keyPem);
	const undo = [];
	try {
		for (const authzUrl of order.authorizations) {
			const { data: authz } = await post(authzUrl, "");
			if (authz.status === "valid") continue;
			const challenge = authz.challenges.find((item) => item.type === "http-01");
			if (!challenge) throw new Error("Let's Encrypt offered no http-01 challenge");
			undo.push(serveChallenge(challenge.token, keyAuthorization(challenge.token, jwk)));
			await post(challenge.url, {});
			log("checking port 80");
			await pollUntil(authzUrl, (data) => data.status === "valid", "The port 80 check");
		}
	} finally {
		for (const step of undo) try { step?.(); } catch {}
	}
	const { keyPem, csrDer } = ipCsr(ip, opensslBin);
	await post(order.finalize, { csr: b64url(csrDer) });
	const ready = await pollUntil(orderUrl, (data) => data.status === "valid" && data.certificate, "Issuing");
	const { data: certPem } = await post(ready.certificate, "");
	log("issued");
	return { keyPem, certPem: String(certPem), account };
}
