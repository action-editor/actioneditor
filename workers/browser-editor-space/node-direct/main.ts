/**
 * The program on a user's own Space, beside (or instead of) the shared worker.
 * Two modes, chosen by entry.sh:
 *
 * direct (AE_NODE_MODE=direct): a node that takes jobs straight from the user's
 *   own machines, with no link to our servers.
 *   The Space's own Chrome opens the guest editor and pairs it with a bridge on
 *   127.0.0.1 (editor-tab.ts); each node-link job is one editor tool call there.
 *
 * front (AE_SPACE_FRONT=1, the normal, account-linked Space): the shared worker
 *   listens on AE_FRONT_UPSTREAM's port and this program takes the public port
 *   in front of it. Every request it does not answer itself goes to the worker
 *   unchanged, so the worker and its /control routes behave as before.
 *
 * Both serve the control page (panel/): status, a few common jobs as forms,
 * recent jobs with downloads and a live view, for the Space's owner only
 * (Hugging Face sign-in). In front mode the editor for those jobs is a second,
 * guest-mode Chromium that starts with the first job and closes when idle.
 *
 * Settings (Space secrets / variables):
 *   AE_NODE_MODE=direct     direct mode (entry.sh)
 *   AE_NODE_KEY             direct: this Space's private key, nk1.… (secret)
 *   AE_TRUSTED_KEYS         direct: the user's machines, <pubkey>[:<name>], comma separated
 *   AE_SPACE_FRONT=1        front mode (entry.sh), with AE_FRONT_UPSTREAM=http://127.0.0.1:<worker port>
 *   AE_PANEL_USERS          more Hugging Face names allowed on the page besides the owner
 *   AE_EDITOR_ORIGIN        default https://www.actioneditor.com
 *   PORT                    default 7860
 *   SPACE_HOST, HF_SPACE_OWNER, OAUTH_*, SPACE_SIGNING_SECRET   set by Hugging Face
 *
 * Bundled to one file by build.mjs; playwright comes from the image.
 */

import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { AGENT_PAGE_ORIGINS } from "../../../lib/agent-bridge/protocol";
import { identityFromNodeKey, parseTrustedKeys } from "../../../lib/node-link/env-keys";
import { LinkNode } from "../../../lib/node-link/node";
import { FileBlobStore, fileGrants, fileJobQueue, fileTrustStore, loadOrCreateIdentity } from "../../../lib/node-link/node/files";
import { serveRequest } from "../../../lib/node-link/node/http";
import { pairingLink } from "../../../lib/node-link/pairing";
import { ALL_TOOLS, NODE_PATH } from "../../../lib/node-link/protocol";
import type { Peer } from "../../../lib/node-link/stores";
import { bucketSaveTool, type HubUpload } from "./bucket-save";
import { EditorTab } from "./editor-tab";
import { PanelAuth } from "./panel/auth";
import { PanelBucket } from "./panel/bucket";
import { Panel } from "./panel/panel";
import { RECIPE_TOOLS } from "./panel/recipes";

const log = (line: string) => process.stderr.write(`[node-direct] ${line}\n`);

function dataDir(): string {
	for (const dir of [process.env.AE_NODE_DIR, "/data/node-link", path.join(process.env.HOME ?? "/tmp", ".node-link"), "/tmp/node-link"]) {
		if (!dir) continue;
		try {
			fs.mkdirSync(dir, { recursive: true });
			fs.accessSync(dir, fs.constants.W_OK);
			return dir;
		} catch {}
	}
	throw new Error("No folder to write to.");
}

/** Passes a request to the worker behind the front, streaming both ways. */
function proxy(upstream: URL, req: http.IncomingMessage, res: http.ServerResponse): void {
	const out = http.request(
		{ hostname: upstream.hostname, port: upstream.port, method: req.method, path: req.url, headers: req.headers },
		(up) => {
			res.writeHead(up.statusCode ?? 502, up.statusMessage, up.headers);
			up.pipe(res);
		},
	);
	out.on("error", () => {
		if (res.headersSent) return res.destroy();
		res.writeHead(502, { "content-type": "application/json" });
		res.end('{"error":"The worker is starting."}');
	});
	res.on("close", () => out.destroy());
	req.pipe(out);
}

async function workerUp(upstream: URL): Promise<boolean> {
	try {
		const r = await fetch(new URL("/healthz", upstream), { signal: AbortSignal.timeout(2000) });
		return r.ok;
	} catch {
		return false;
	}
}

async function main() {
	const origin = (process.env.AE_EDITOR_ORIGIN ?? "https://www.actioneditor.com").replace(/\/+$/, "");
	if (!AGENT_PAGE_ORIGINS.includes(origin)) throw new Error(`AE_EDITOR_ORIGIN must be one of ${AGENT_PAGE_ORIGINS.join(", ")}.`);
	const port = Number(process.env.PORT ?? 7860);
	const front = process.env.AE_SPACE_FRONT === "1";
	const upstream = front ? new URL(process.env.AE_FRONT_UPSTREAM ?? "http://127.0.0.1:7861") : null;
	const dir = dataDir();
	const publicUrl = process.env.SPACE_HOST ? `https://${process.env.SPACE_HOST}` : `http://127.0.0.1:${port}`;

	// ---- identity and trust (front mode trusts no machine: its node only runs the page's jobs)
	const identity = !front && process.env.AE_NODE_KEY ? await identityFromNodeKey(process.env.AE_NODE_KEY) : await loadOrCreateIdentity(dir);
	const trust = fileTrustStore(dir);
	if (!front) {
		if (!process.env.AE_NODE_KEY) log("AE_NODE_KEY is not set: this Space made its own key, and pairings end when it restarts without lasting storage.");
		// A device signs every request to this node's id, and /healthz does not tell it: say it here, in the owner's log.
		if (!process.env.AE_NODE_KEY && process.env.AE_TRUSTED_KEYS) log(`AE_TRUSTED_KEYS is set without AE_NODE_KEY: this Space's node id (${identity.nodeId}) changes on every restart, so your machines cannot find it. Set AE_NODE_KEY.`);
		const { keys, bad } = await parseTrustedKeys(process.env.AE_TRUSTED_KEYS);
		if (bad.length) log(`AE_TRUSTED_KEYS: skipped ${bad.length} entries that are not keys (${bad.join(", ")}…)`);
		for (const k of keys) {
			const peer: Peer = { nodeId: k.nodeId, pubkey: k.pubkey, name: k.name, kind: "tab", allow: [ALL_TOOLS], urls: [], addedAt: Date.now() };
			if (!trust.get(k.nodeId)) trust.put(peer);
		}
	}

	const blobs = new FileBlobStore(path.join(dir, "blobs"));
	const tab = new EditorTab({ origin, blobs, log, lazy: front });
	tab.declareTools(RECIPE_TOOLS);
	const jobs = fileJobQueue(dir);
	tab.addOwnTool(
		"bucket_save",
		bucketSaveTool({
			pathOf: (sha) => blobs.pathOf(sha),
			forgetToken: (jobId) => jobs.forgetArgs(jobId, ["token"]),
			hub: () => import(/* @vite-ignore */ process.env.AE_HF_HUB_PATH || "@huggingface/hub").then((m) => m as HubUpload),
			log,
		}),
	);
	const node = new LinkNode({
		identity,
		name: process.env.AE_NODE_NAME ?? (process.env.SPACE_ID ? `Space ${process.env.SPACE_ID}` : "Own Space"),
		kind: "space",
		trust,
		jobs,
		blobs,
		grants: fileGrants(dir),
		tools: tab.tools,
		concurrency: 1,
		log,
		status: () => ({ mode: "direct", ready: tab.isPaired() && Object.keys(tab.tools).length > 0, editorPaired: tab.isPaired(), trusted: trust.list().length, ...tab.stats }),
	});

	const auth = new PanelAuth(publicUrl);
	const isOwner = (cookie: string | undefined) => {
		const user = auth.user(cookie);
		return Boolean(user && auth.allowed(user));
	};
	if (!auth.enabled()) log("Hugging Face sign-in is off (no hf_oauth: true in the Space's README): the control page stays locked.");
	const panel = new Panel({
		auth,
		tab,
		jobs,
		blobs,
		dir,
		...(() => {
			// S3-key secrets, when set, choose the bucket; otherwise the owner picks one on the page.
			const fromSecrets = new PanelBucket(process.env, log);
			return fromSecrets.configured() ? { bucket: fromSecrets, bucketFromSecrets: true } : {};
		})(),
		publicUrl,
		mode: front ? "linked" : "direct",
		log,
		status: async () =>
			front && upstream
				? { worker: (await workerUp(upstream)) ? "up" : "starting", instance: process.env.WORKER_INSTANCE_ID ?? null }
				: { trusted: trust.list().length, nodeId: node.nodeId },
	});

	// ---- the public port
	const server = http.createServer(async (req, res) => {
		const url = req.url ?? "/";
		try {
			// Public, and so only "the process is up" (a request here also wakes a sleeping Space).
			// Node id, readiness and counts go to the owner's own machines in the signed /node/hello.
			if (!front && url === "/healthz") {
				res.writeHead(200, { "content-type": "application/json" });
				res.end('{"ok":true}');
				return;
			}
			if (await panel.handle(req, res)) return;
			// The worker's /readyz names the account (its instance id), the image and the hardware.
			// Anyone but the owner gets only whether it is ready, under the worker's own status code.
			if (front && upstream && url.split("?")[0] === "/readyz" && !isOwner(req.headers.cookie)) {
				const status = await fetch(new URL("/readyz", upstream), { signal: AbortSignal.timeout(10_000) }).then(
					(r) => r.status,
					() => 503,
				);
				res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
				res.end(JSON.stringify({ ready: status >= 200 && status < 300 }));
				return;
			}
			if (front && upstream) return proxy(upstream, req, res);
			if (!url.startsWith(`${NODE_PATH}/`)) {
				res.writeHead(404);
				return res.end();
			}
			await serveRequest((r) => node.handle(r), req, res, publicUrl);
		} catch (e) {
			log(`request ${url}: ${e instanceof Error ? (e.stack ?? e.message) : String(e)}`);
			if (!res.headersSent) res.writeHead(500, { "content-type": "application/json" });
			res.end('{"error":"Something went wrong."}');
		}
	});
	await new Promise<void>((r) => server.listen(port, "0.0.0.0", r));
	log(front ? `front on ${port}, worker at ${upstream}` : `listening on ${port}; node ${node.nodeId}; key ${identity.pubkey}`);

	await tab.start();
	node.start();
	if (!front) {
		log(`ready: ${Object.keys(tab.tools).length} editor tools`);
		if (trust.list().length === 0) {
			const invite = node.invite(publicUrl, [ALL_TOOLS]);
			log(`no machine is trusted yet. Open this on your own computer within 10 minutes to pair it: ${pairingLink(origin, invite)}`);
		}
	}

	const stop = async () => {
		await node.stop();
		await tab.shutdown();
		process.exit(0);
	};
	process.on("SIGTERM", () => void stop());
	process.on("SIGINT", () => void stop());
}

main().catch((err) => {
	log(err instanceof Error ? (err.stack ?? err.message) : String(err));
	process.exit(1);
});
