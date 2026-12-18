// In Chromium, do public STUN servers give server-reflexive
// (public address) candidates, and does a data channel open and carry 5 MB between two pages when
// only srflx/host candidates are used? Signalling is done by this script, standing in for a node.
import { chromium } from "@playwright/test";

const ICE = [{ urls: ["stun:stun.cloudflare.com:3478"] }, { urls: ["stun:stun.l.google.com:19302"] }];
const browser = await chromium.launch();
const ctx = await browser.newContext();
const a = await ctx.newPage();
const b = await ctx.newPage();
for (const p of [a, b]) await p.goto("https://example.com/");
const out = {};

out.gather = await a.evaluate(async (ice) => {
	const res = {};
	for (const server of ice) {
		const pc = new RTCPeerConnection({ iceServers: [server] });
		pc.createDataChannel("x");
		const types = new Set();
		const t = Date.now();
		pc.onicecandidate = (e) => { if (e.candidate) types.add(e.candidate.type); };
		await pc.setLocalDescription(await pc.createOffer());
		await new Promise((r) => { const iv = setInterval(() => { if (pc.iceGatheringState === "complete" || Date.now() - t > 8000) { clearInterval(iv); r(); } }, 100); });
		res[server.urls[0]] = { types: [...types], ms: Date.now() - t };
		pc.close();
	}
	return res;
}, ICE);

// Full connection: offer/answer passed through this script after gathering completes (no trickle).
const setup = `(ice) => { window.pc = new RTCPeerConnection({ iceServers: ice }); window.got = []; window.pc.ondatachannel = (e) => { window.dc = e.channel; e.channel.binaryType = "arraybuffer"; e.channel.onmessage = (m) => window.got.push(m.data.byteLength ?? m.data.length); }; }`;
await a.evaluate(`(${setup})(${JSON.stringify(ICE)})`);
await b.evaluate(`(${setup})(${JSON.stringify(ICE)})`);
const waitGather = `new Promise((r) => { if (pc.iceGatheringState === "complete") r(); else pc.onicegatheringstatechange = () => pc.iceGatheringState === "complete" && r(); })`;
const offer = await a.evaluate(`(async () => { window.dc = pc.createDataChannel("jobs"); dc.binaryType = "arraybuffer"; window.opened = new Promise((r) => dc.onopen = r); await pc.setLocalDescription(await pc.createOffer()); await ${waitGather}; return pc.localDescription.toJSON(); })()`);
const answer = await b.evaluate(`(async (o) => { await pc.setRemoteDescription(o); await pc.setLocalDescription(await pc.createAnswer()); await ${waitGather}; return pc.localDescription.toJSON(); })(${JSON.stringify(offer)})`);
const t = Date.now();
await a.evaluate(`pc.setRemoteDescription(${JSON.stringify(answer)})`);
out.connect = await a.evaluate(`(async () => { await Promise.race([opened, new Promise((_, j) => setTimeout(() => j(new Error("no open in 15 s")), 15000))]); const chunk = new Uint8Array(64 * 1024); const t = Date.now(); for (let i = 0; i < 80; i++) { while (dc.bufferedAmount > 4 * 1024 * 1024) await new Promise((r) => setTimeout(r, 5)); dc.send(chunk); } const stats = await pc.getStats(); let pair = null; stats.forEach((s) => { if (s.type === "candidate-pair" && s.nominated && s.state === "succeeded") pair = s; }); let local = null, remote = null; stats.forEach((s) => { if (pair && s.id === pair.localCandidateId) local = s.candidateType; if (pair && s.id === pair.remoteCandidateId) remote = s.candidateType; }); return { sendMs: Date.now() - t, pair: { local, remote } }; })()`);
out.connect.openMs = Date.now() - t;
for (let i = 0; i < 100; i++) { const n = await b.evaluate("got.reduce((x, y) => x + y, 0)"); if (n >= 80 * 64 * 1024) { out.connect.receivedBytes = n; break; } await new Promise((r) => setTimeout(r, 100)); }
out.offerHasSrflx = /typ srflx/.test(offer.sdp);
await browser.close();
console.log(JSON.stringify(out, null, 2));
