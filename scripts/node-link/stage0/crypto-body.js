// Runs unchanged in Node, Chromium, Electron and workerd: Ed25519 + X25519 + AES-GCM through WebCrypto.
async function nodeLinkCryptoProbe() {
	const s = globalThis.crypto.subtle;
	const out = {};
	const step = async (name, fn) => { try { out[name] = await fn(); } catch (e) { out[name] = `FAIL ${e && e.name}: ${e && e.message}`; } };
	let ed;
	await step("ed25519.generate", async () => { ed = await s.generateKey({ name: "Ed25519" }, false, ["sign", "verify"]); return "ok"; });
	await step("ed25519.signVerify", async () => {
		const msg = new TextEncoder().encode("POST /node/jobs 1733300000 nonce sha");
		const sig = await s.sign({ name: "Ed25519" }, ed.privateKey, msg);
		const good = await s.verify({ name: "Ed25519" }, ed.publicKey, sig, msg);
		msg[0] ^= 1;
		const bad = await s.verify({ name: "Ed25519" }, ed.publicKey, sig, msg);
		return good && !bad ? `ok (sig ${sig.byteLength} B)` : `FAIL good=${good} bad=${bad}`;
	});
	await step("ed25519.exportRawPublic", async () => { const raw = await s.exportKey("raw", ed.publicKey); return raw.byteLength === 32 ? "ok" : `FAIL ${raw.byteLength}`; });
	await step("ed25519.importRawVerify", async () => {
		const raw = await s.exportKey("raw", ed.publicKey);
		const pub = await s.importKey("raw", raw, { name: "Ed25519" }, true, ["verify"]);
		const msg = new TextEncoder().encode("x");
		const sig = await s.sign({ name: "Ed25519" }, ed.privateKey, msg);
		return (await s.verify({ name: "Ed25519" }, pub, sig, msg)) ? "ok" : "FAIL";
	});
	await step("x25519.sealOpen", async () => {
		const a = await s.generateKey({ name: "X25519" }, false, ["deriveBits"]);
		const b = await s.generateKey({ name: "X25519" }, false, ["deriveBits"]);
		const k1 = await s.deriveBits({ name: "X25519", public: b.publicKey }, a.privateKey, 256);
		const k2 = await s.deriveBits({ name: "X25519", public: a.publicKey }, b.privateKey, 256);
		const key1 = await s.importKey("raw", k1, "AES-GCM", false, ["encrypt"]);
		const key2 = await s.importKey("raw", k2, "AES-GCM", false, ["decrypt"]);
		const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
		const ct = await s.encrypt({ name: "AES-GCM", iv }, key1, new TextEncoder().encode("sealed job"));
		const pt = new TextDecoder().decode(await s.decrypt({ name: "AES-GCM", iv }, key2, ct));
		return pt === "sealed job" ? "ok" : "FAIL";
	});
	await step("sha256.50MB", async () => { const t = Date.now(); await s.digest("SHA-256", new Uint8Array(50 * 1024 * 1024)); return `ok (${Date.now() - t} ms)`; });
	return out;
}
