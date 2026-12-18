#!/usr/bin/env node
/**
 * End-to-end AgentCash ShotStack test (~15s slideshow):
 *   1) Free watermarked STAGE render via SIWX (signed with local AgentCash wallet)
 *   2) Poll until done + print URL
 *   3) Optional PAID production render via `npx agentcash fetch` (needs Base USDC)
 *
 * Usage:
 *   node scripts/agentcash-test-slideshow.mjs              # stage only (no funds)
 *   node scripts/agentcash-test-slideshow.mjs --frames     # stage + extract stills at 0s and 3.25s
 *   node scripts/agentcash-test-slideshow.mjs --paid       # stage then paid
 *   node scripts/agentcash-test-slideshow.mjs --paid-only  # skip stage
 *   node scripts/agentcash-test-slideshow.mjs --status <id>
 *
 * Fund paid runs (~$0.05 USDC on Base is plenty for 15s @ $0.10/min):
 *   npx agentcash accounts
 *   # open the Base depositLink, or: npx agentcash fund
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";

const __dirname = dirname(fileURLToPath(import.meta.url));
const require = createRequire(import.meta.url);
const BASE = process.env.AGENT_API_ORIGIN || "https://www.extendcontent.com";
const EDIT = JSON.parse(
	readFileSync(join(__dirname, "agentcash-slideshow-edit.json"), "utf8"),
);
const DURATION = 15;
const PAID = process.argv.includes("--paid");
const PAID_ONLY = process.argv.includes("--paid-only");
const FRAMES = process.argv.includes("--frames");
const STATUS_ID = (() => {
	const i = process.argv.indexOf("--status");
	return i >= 0 ? process.argv[i + 1] : null;
})();

function resolveViem() {
	try {
		return resolveViemPaths();
	} catch {
		throw new Error("viem not found — run from repo root after pnpm install");
	}
}

function resolveSiwx() {
	const { execSync } = require("node:child_process");
	const { resolve } = require("node:path");
	const file = execSync(
		"ls node_modules/.pnpm/@x402+extensions@*/node_modules/@x402/extensions/dist/cjs/sign-in-with-x/index.js | head -1",
		{ encoding: "utf8", cwd: process.cwd() },
	).trim();
	return require(resolve(process.cwd(), file));
}
function resolveViemPaths() {
	const { execSync } = require("node:child_process");
	const { resolve } = require("node:path");
	const root = execSync(
		"ls -d node_modules/.pnpm/viem@*/node_modules/viem | head -1",
		{ encoding: "utf8", cwd: process.cwd() },
	).trim();
	const abs = resolve(process.cwd(), root);
	return {
		viem: require(abs),
		accounts: require(resolve(abs, "accounts")),
	};
}

function loadAgentCashWallet() {
	const walletPath = join(homedir(), ".agentcash", "wallet.json");
	const wallet = JSON.parse(readFileSync(walletPath, "utf8"));
	if (!wallet.privateKey || !wallet.address) {
		throw new Error(`Invalid wallet at ${walletPath}`);
	}
	return wallet;
}

function b64urlJson(obj) {
	return Buffer.from(JSON.stringify(obj), "utf8").toString("base64url");
}

async function siwxFetch(url, { method = "POST", body } = {}) {
	const { accounts } = resolveViem();
	const { createSIWxPayload, encodeSIWxHeader } = resolveSiwx();
	const wallet = loadAgentCashWallet();
	const account = accounts.privateKeyToAccount(wallet.privateKey);

	const probe = await fetch(url, {
		method,
		headers: {
			"content-type": "application/json",
			origin: BASE,
		},
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});

	if (probe.status !== 402) {
		const text = await probe.text();
		throw new Error(`Expected 402 SIWX challenge, got ${probe.status}: ${text.slice(0, 300)}`);
	}

	const paymentRequiredHdr = probe.headers.get("payment-required");
	if (!paymentRequiredHdr) {
		throw new Error("Missing PAYMENT-REQUIRED header on SIWX challenge");
	}
	const challenge = JSON.parse(
		Buffer.from(paymentRequiredHdr, "base64url").toString("utf8"),
	);
	const siwx = challenge.extensions?.["sign-in-with-x"];
	if (!siwx?.info) {
		throw new Error("SIWX extension missing from challenge");
	}
	const chain =
		siwx.supportedChains?.find((c) => String(c.chainId).startsWith("eip155:")) ||
		siwx.supportedChains?.[0];
	const serverExtension = {
		...siwx.info,
		chainId: chain?.chainId || siwx.info.chainId || "eip155:8453",
		type: chain?.type || siwx.info.type || "eip191",
	};

	const signer = {
		account,
		address: account.address,
		signMessage: async ({ message }) => account.signMessage({ message }),
	};
	const payload = await createSIWxPayload(serverExtension, signer);
	const clean = {};
	for (const [k, v] of Object.entries(payload)) {
		if (v !== undefined && v !== null) clean[k] = v;
	}
	const siwxHeader = encodeSIWxHeader(clean);

	const authed = await fetch(url, {
		method,
		headers: {
			"content-type": "application/json",
			origin: BASE,
			"SIGN-IN-WITH-X": siwxHeader,
		},
		body: body !== undefined ? JSON.stringify(body) : undefined,
	});
	const text = await authed.text();
	let json;
	try {
		json = JSON.parse(text);
	} catch {
		throw new Error(`Non-JSON response ${authed.status}: ${text.slice(0, 300)}`);
	}
	if (!authed.ok) {
		throw new Error(`SIWX request failed ${authed.status}: ${JSON.stringify(json)}`);
	}
	return json;
}

function agentcashPaid(url, body) {
	const args = [
		"--yes",
		"agentcash",
		"fetch",
		url,
		"-m",
		"POST",
		"--payment-protocol",
		"x402",
		"--payment-network",
		"base",
		"--max-amount",
		"0.05",
		"-b",
		JSON.stringify(body),
	];
	console.log("\n$ npx agentcash fetch", url, "-m POST --payment-protocol x402 ...");
	const r = spawnSync("npx", args, {
		encoding: "utf8",
		maxBuffer: 10 * 1024 * 1024,
	});
	if (r.stdout) process.stdout.write(r.stdout);
	if (r.stderr) process.stderr.write(r.stderr);
	if (r.status !== 0) {
		throw new Error(`agentcash exited ${r.status}`);
	}
	const text = r.stdout || "";
	// CLI may print multiple JSON blobs (balance, then fetch). Take the last
	// complete top-level object by scanning braces from the end.
	let depth = 0;
	let end = -1;
	for (let i = text.length - 1; i >= 0; i--) {
		const ch = text[i];
		if (ch === "}") {
			if (end < 0) end = i;
			depth++;
		} else if (ch === "{") {
			depth--;
			if (depth === 0 && end >= 0) {
				const parsed = JSON.parse(text.slice(i, end + 1));
				return parsed.data || parsed;
			}
		}
	}
	throw new Error("Could not parse agentcash JSON output");
}

async function pollStatus(id, label) {
	console.log(`\nPolling ${label} ${id}...`);
	for (let i = 0; i < 45; i++) {
		await new Promise((r) => setTimeout(r, 4000));
		const status = await siwxFetch(`${BASE}/api/agent/shotstack/render/${id}`, {
			method: "GET",
		});
		console.log(
			`  [${i + 1}] status=${status.status} url=${status.url || "-"}`,
		);
		if (status.status === "done") {
			console.log(`\n${label} DONE`);
			console.log("URL:", status.url);
			return status;
		}
		if (status.status === "failed") {
			throw new Error(`${label} failed: ${status.error || JSON.stringify(status)}`);
		}
	}
	throw new Error(`${label} timed out`);
}

async function requestStageFrames(parentId) {
	console.log("\n=== STAGE FRAMES (free watermarked stills) ===");
	const queued = await siwxFetch(
		`${BASE}/api/agent/shotstack/render/${parentId}/frames`,
		{
			method: "POST",
			body: { times: [0, 3.25] },
		},
	);
	console.log("Queued frames:", JSON.stringify(queued, null, 2));
	for (const frame of queued.frames || []) {
		await pollStatus(frame.id, `FRAME t=${frame.t}`);
	}
	const parent = await siwxFetch(
		`${BASE}/api/agent/shotstack/render/${parentId}`,
		{ method: "GET" },
	);
	console.log("Parent frames[]:", JSON.stringify(parent.frames || [], null, 2));
}

async function main() {
	const wallet = loadAgentCashWallet();
	console.log("API:", BASE);
	console.log("Wallet:", wallet.address);

	if (STATUS_ID) {
		console.log("Polling existing render:", STATUS_ID);
		await pollStatus(STATUS_ID, "STATUS");
		return;
	}

	console.log("Duration:", DURATION, "seconds");

	const body = { edit: EDIT, duration_seconds: DURATION };
	let stageId = null;

	if (!PAID_ONLY) {
		console.log("\n=== STAGE (free watermarked, SIWX) ===");
		const stage = await siwxFetch(`${BASE}/api/agent/shotstack/render/stage`, {
			method: "POST",
			body,
		});
		stageId = stage.id;
		console.log("Queued:", stage.id, stage.status, "env=", stage.env);
		await pollStatus(stage.id, "STAGE");
		if (FRAMES) {
			await requestStageFrames(stage.id);
		}
	}

	if (PAID || PAID_ONLY) {
		console.log("\n=== PAID production ($0.10/min) ===");
		const bal = spawnSync(
			"npx",
			["--yes", "agentcash", "balance", "--format", "json"],
			{ encoding: "utf8" },
		);
		console.log(bal.stdout || bal.stderr);
		const paid = agentcashPaid(`${BASE}/api/agent/shotstack/render`, body);
		console.log("Queued:", paid.id, paid.status, "paid_amount=", paid.paid_amount);
		await pollStatus(paid.id, "PAID");
	} else if (!FRAMES) {
		console.log("\nStage-only complete.");
		console.log("To pull stage stills: node scripts/agentcash-test-slideshow.mjs --frames");
		console.log("To run paid production next:");
		console.log("  1) Fund Base USDC (~$0.05):");
		console.log(
			`     https://agentcash.dev/deposit/${wallet.address}?network=base`,
		);
		console.log("     or: npx agentcash fund");
		console.log("  2) node scripts/agentcash-test-slideshow.mjs --paid");
	}

	if (stageId && FRAMES) {
		console.log("\nStage + frames complete.");
	}
}

main().catch((e) => {
	console.error("\nFAILED:", e.message || e);
	process.exit(1);
});
