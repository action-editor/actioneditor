/**
 * The panel's Let's Encrypt client for an IP-address certificate: the JWS it signs,
 * the http-01 key authorization, the ACME order flow against a fake CA, and when it renews.
 */
import assert from "node:assert/strict";
import { createPublicKey, verify } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { certCoversIp, certDaysLeft, isPublicIpv4, issueIpCertificate, jwkThumbprint, keyAuthorization, needsRenewal, newAccountKeyPem, publicJwk, signJws } from "../workers/gpu-panel/acme-ip.mjs";

function selfSigned(ip: string, days: number) {
	const dir = mkdtempSync(join(tmpdir(), "acme-test-"));
	const made = spawnSync("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-days", String(days), "-subj", "/", "-addext", `subjectAltName=IP:${ip}`, "-keyout", join(dir, "k.pem"), "-out", join(dir, "c.pem")], { stdio: "ignore" });
	assert.equal(made.status, 0);
	const pem = readFileSync(join(dir, "c.pem"), "utf8");
	rmSync(dir, { recursive: true, force: true });
	return pem;
}

function verifyJws(body: { protected: string; payload: string; signature: string }, jwk: object) {
	const key = createPublicKey({ key: jwk as never, format: "jwk" });
	return verify("sha256", Buffer.from(`${body.protected}.${body.payload}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(body.signature, "base64url"));
}

test("only public IPv4 addresses get a certificate", () => {
	assert.ok(isPublicIpv4("52.91.173.157"));
	for (const ip of ["10.0.0.5", "172.20.1.1", "192.168.1.1", "127.0.0.1", "169.254.169.254", "100.64.0.1", "300.1.1.1", "1.2.3", "example.com"]) {
		assert.equal(isPublicIpv4(ip), false, ip);
	}
});

test("the JWS is ES256 over protected.payload, with jwk before the account and kid after", () => {
	const keyPem = newAccountKeyPem();
	const jwk = publicJwk(keyPem);
	const first = signJws(keyPem, { url: "https://ca/new-acct", nonce: "n1", payload: { termsOfServiceAgreed: true } });
	const header = JSON.parse(Buffer.from(first.protected, "base64url").toString());
	assert.equal(header.alg, "ES256");
	assert.deepEqual(header.jwk, jwk);
	assert.equal(header.kid, undefined);
	assert.ok(verifyJws(first, jwk));
	const later = signJws(keyPem, { url: "https://ca/x", nonce: "n2", kid: "https://ca/acct/1", payload: "" });
	assert.equal(later.payload, "");
	assert.equal(JSON.parse(Buffer.from(later.protected, "base64url").toString()).kid, "https://ca/acct/1");
	assert.ok(verifyJws(later, jwk));
});

test("the RFC 7638 thumbprint matches the RFC's own example", () => {
	// The P-256 key from RFC 7517 appendix A.1: the members crv, kty, x, y in that order.
	const jwk = { crv: "P-256", kty: "EC", x: "f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU", y: "x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0" };
	assert.equal(jwkThumbprint(jwk), "oKIywvGUpTVTyxMQ3bwIIeQUudfr_CkLMjCE19ECD-U");
	assert.equal(keyAuthorization("tok", jwk), "tok.oKIywvGUpTVTyxMQ3bwIIeQUudfr_CkLMjCE19ECD-U");
});

test("a full order against a fake CA: account, shortlived IP order, http-01, finalize, certificate", async () => {
	const ip = "52.91.173.157";
	const certPem = selfSigned(ip, 6);
	const seen: string[] = [];
	const served: Record<string, string> = {};
	let nonce = 0;
	let authzPolls = 0;
	let orderBody: { identifiers?: { type: string; value: string }[]; profile?: string } = {};
	let jwk: object | null = null;
	const reply = (status: number, body: unknown, headers: Record<string, string> = {}) =>
		new Response(typeof body === "string" ? body : JSON.stringify(body), {
			status,
			headers: { "content-type": typeof body === "string" ? "application/pem-certificate-chain" : "application/json", "replay-nonce": `n${++nonce}`, ...headers },
		});
	const fetchImpl = async (url: string, init?: { method?: string; body?: string }) => {
		if (url === "https://ca/dir") return reply(200, { newNonce: "https://ca/nonce", newAccount: "https://ca/acct", newOrder: "https://ca/order", meta: { profiles: { classic: "", shortlived: "" } } });
		if (init?.method === "HEAD") return reply(200, "");
		const body = JSON.parse(init!.body!);
		const header = JSON.parse(Buffer.from(body.protected, "base64url").toString());
		assert.equal(header.url, url);
		if (header.jwk) jwk = header.jwk;
		assert.ok(jwk && verifyJws(body, jwk), `signature on ${url}`);
		const payload = body.payload ? JSON.parse(Buffer.from(body.payload, "base64url").toString()) : "";
		seen.push(url);
		if (url === "https://ca/acct") {
			assert.equal(payload.termsOfServiceAgreed, true);
			return reply(201, { status: "valid" }, { location: "https://ca/acct/7" });
		}
		assert.equal(header.kid, "https://ca/acct/7");
		if (url === "https://ca/order") {
			orderBody = payload;
			return reply(201, { status: "pending", authorizations: ["https://ca/authz/1"], finalize: "https://ca/fin" }, { location: "https://ca/order/1" });
		}
		if (url === "https://ca/authz/1") {
			authzPolls += 1;
			const status = authzPolls >= 3 ? "valid" : "pending";
			return reply(200, { status, challenges: [{ type: "dns-01", token: "d", url: "https://ca/ch/d" }, { type: "http-01", token: "tok1", url: "https://ca/ch/1" }] });
		}
		if (url === "https://ca/ch/1") {
			assert.deepEqual(payload, {});
			assert.ok(served.tok1, "the challenge is served before Let's Encrypt is told to check");
			return reply(200, { status: "processing" });
		}
		if (url === "https://ca/fin") {
			assert.ok(payload.csr.length > 100);
			return reply(200, { status: "processing" });
		}
		if (url === "https://ca/order/1") return reply(200, { status: "valid", certificate: "https://ca/cert/1" });
		if (url === "https://ca/cert/1") return reply(200, certPem);
		throw new Error(`unexpected ${url}`);
	};
	const account = { keyPem: newAccountKeyPem(), kid: "" };
	let undone = false;
	const result = await issueIpCertificate({
		ip,
		account,
		directory: "https://ca/dir",
		fetchImpl: fetchImpl as never,
		pollMs: 1,
		serveChallenge: (token: string, keyAuth: string) => {
			served[token] = keyAuth;
			return () => { undone = true; };
		},
	});
	assert.deepEqual(orderBody, { identifiers: [{ type: "ip", value: ip }], profile: "shortlived" });
	assert.equal(served.tok1, keyAuthorization("tok1", publicJwk(account.keyPem)));
	assert.ok(undone, "the port 80 answer stops after the check");
	assert.equal(result.account.kid, "https://ca/acct/7");
	assert.equal(result.certPem, certPem);
	assert.match(result.keyPem, /BEGIN PRIVATE KEY/);
	assert.ok(seen.includes("https://ca/fin"));
});

test("a failed port 80 check reports Let's Encrypt's reason", async () => {
	const fetchImpl = async (url: string, init?: { method?: string }) => {
		const headers = { "content-type": "application/json", "replay-nonce": "n" };
		if (url === "https://ca/dir") return new Response(JSON.stringify({ newNonce: "https://ca/nonce", newAccount: "https://ca/acct", newOrder: "https://ca/order", meta: {} }), { headers });
		if (init?.method === "HEAD") return new Response("", { headers });
		if (url === "https://ca/acct") return new Response("{}", { status: 201, headers: { ...headers, location: "https://ca/acct/1" } });
		if (url === "https://ca/order") return new Response(JSON.stringify({ authorizations: ["https://ca/a"], finalize: "https://ca/f" }), { status: 201, headers: { ...headers, location: "https://ca/o" } });
		if (url === "https://ca/a") return new Response(JSON.stringify({ status: url.length && served ? "invalid" : "pending", challenges: [{ type: "http-01", token: "t", url: "https://ca/c", error: served ? { detail: "Timeout during connect (likely firewall problem)" } : undefined }] }), { headers });
		return new Response("{}", { headers });
	};
	let served = false;
	await assert.rejects(
		issueIpCertificate({ ip: "52.91.173.157", account: { keyPem: newAccountKeyPem(), kid: "" }, directory: "https://ca/dir", fetchImpl: fetchImpl as never, pollMs: 1, serveChallenge: () => { served = true; return () => {}; } }),
		/port 80 check failed: Timeout during connect/,
	);
});

test("it renews under 3 days left, for a new IP, or when the file is unreadable", () => {
	const fresh = selfSigned("52.91.173.157", 6);
	assert.ok(certCoversIp(fresh, "52.91.173.157"));
	assert.ok(certDaysLeft(fresh) > 5);
	assert.equal(needsRenewal(fresh, "52.91.173.157"), false);
	assert.equal(needsRenewal(fresh, "52.91.173.158"), true);
	assert.equal(needsRenewal(fresh, "52.91.173.157", Date.now() + 4 * 86_400_000), true);
	assert.equal(needsRenewal("", "52.91.173.157"), true);
	assert.equal(needsRenewal("garbage", "52.91.173.157"), true);
});

test("the panel asks before it asks Let's Encrypt, and the page says what that needs", () => {
	const src = readFileSync("workers/gpu-panel/gpu-panel.mjs", "utf8");
	assert.match(src, /body\.acceptTerms !== true/);
	assert.match(src, /path === "\/api\/tls\/trusted"[\s\S]{0,120}sessionId\(req\)/);
	assert.match(src, /server\.setSecureContext/);
	const html = readFileSync("workers/gpu-panel/gpu-panel.html", "utf8");
	assert.match(html, /TCP port 80/);
	assert.match(html, /Let’s Encrypt Subscriber Agreement/);
});
