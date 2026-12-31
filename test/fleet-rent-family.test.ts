/**
 * Rent by image family. The order env names the family and never the tag,
 * every order carries an SSH password, each family has its own package and
 * pin, and the editor profile rents a 12 GB card with no Comfy.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { withAskedOrigin } from "../lib/site/app-origin";
import { onSite } from "./helpers/site-setup";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("the order env names the family and never WORKER_IMAGE_TAG", async () => {
	const { buildCreateOrderEnv, parseFleetEnv } = await import("../lib/fleet/env");
	const cfg = parseFleetEnv({
		WORKER_APP_BASE_URL: "https://app.example",
		HF_MIRROR_BASE: "https://mirror.example/models",
	});
	const comfy = buildCreateOrderEnv({
		instanceId: "clore-1",
		controlToken: "t",
		vramGb: 24,
		cfg,
		family: "ai-image-video",
		imageTag: "ai-image-video-sha-1234567",
	});
	assert.equal(comfy.WORKER_IMAGE_FAMILY, "ai-image-video");
	assert.equal(
		comfy.WORKER_IMAGE_TAG,
		undefined,
		"the tag overrode the image's own tag and made editor boxes classify as the Comfy image",
	);
	assert.equal(comfy.FLEET_ENABLE_COMFY, "1");
	assert.equal(comfy.INSTALL_COMFY_ON_BOOT, "1");
	assert.equal(comfy.HF_MIRROR_BASE, "https://mirror.example/models");

	const editor = buildCreateOrderEnv({
		instanceId: "clore-2",
		controlToken: "t",
		vramGb: 24,
		cfg,
		family: "browser-editor",
	});
	assert.equal(editor.WORKER_IMAGE_FAMILY, "browser-editor");
	assert.equal(editor.WORKER_IMAGE_TAG, undefined);
	assert.equal(editor.FLEET_ENABLE_COMFY, "0", "a 24 GB editor still installs no Comfy");
	assert.equal(editor.INSTALL_COMFY_ON_BOOT, "0");
	assert.equal(editor.INSTALL_COMFY_RIG, undefined);
	assert.equal(editor.HF_MIRROR_BASE, "https://mirror.example/models");

	const legacy = buildCreateOrderEnv({ instanceId: "clore-3", controlToken: "t", vramGb: 24, cfg });
	assert.equal(legacy.WORKER_IMAGE_FAMILY, "ai-image-video", "callers from before the field rent Comfy");
});

test("machines of a site that keeps no copy of the model files use Hugging Face, never the project's copy", async () => {
	const { buildCreateOrderEnv, parseFleetEnv } = await import("../lib/fleet/env");
	const mirror = (env: Record<string, string>, family: "browser-editor" | "vision" | "ai-image-video" = "browser-editor") =>
		buildCreateOrderEnv({ instanceId: "m-1", controlToken: "t", vramGb: 24, cfg: parseFleetEnv(env), family }).HF_MIRROR_BASE;
	for (const family of ["browser-editor", "vision", "ai-image-video"] as const) {
		assert.equal(mirror({ PUBLIC_APP_URL: "https://video.example.com" }, family), "https://huggingface.co", family);
	}
	assert.equal(mirror({ PUBLIC_APP_URL: "https://video.example.com", HF_MIRROR_BASE: "https://files.example.com/models" }), "https://files.example.com/models");
	// The project's own site: the address in its images stands.
	assert.equal(mirror({ PUBLIC_APP_URL: "https://www.actioneditor.com" }), undefined);
	assert.equal(mirror({}), undefined);
	// The image people run in their own Hugging Face, Modal or other account.
	const own = read("workers/browser-editor-space/Dockerfile");
	assert.match(own, /^ENV HF_MIRROR_BASE=https:\/\/huggingface\.co$/m);
});

test("the editor profile rents a 12 GB card and keeps the Comfy floors for Comfy", async () => {
	const { familyRentProfile, parseFleetEnv } = await import("../lib/fleet/env");
	const cfg = parseFleetEnv({ WORKER_APP_BASE_URL: "https://app.example" });
	assert.equal(cfg.minVramGb, 23);
	const editor = familyRentProfile("browser-editor", cfg);
	assert.equal(editor.minVramGb, 10, "a 3060 12 GB runs the 9B in Chrome");
	assert.equal(editor.minComfyVramGb, Number.POSITIVE_INFINITY);
	assert.equal(editor.minDiskGb, 60);
	assert.equal(editor.minRamGb, 16);
	assert.equal(editor.minGpuArch, cfg.minGpuArch);
	assert.deepEqual(familyRentProfile("ai-image-video", cfg), cfg);
	// A stricter operator floor is kept.
	const strict = familyRentProfile(
		"browser-editor",
		parseFleetEnv({ WORKER_APP_BASE_URL: "https://app.example", FLEET_MIN_VRAM_GB: "8" }),
	);
	assert.equal(strict.minVramGb, 8);
});

test("every create_order carries an ssh_password inside Clore's charset", async () => {
	const { buildCreateOrderPayload, parseCloreSshPassword, CLORE_SSH_PASSWORD_RE } = await import(
		"../lib/fleet/providers/clore"
	);
	const { newSshPassword } = await import("../lib/fleet/rent");
	for (let i = 0; i < 50; i++) {
		const pw = newSshPassword();
		assert.equal(pw.length, 24);
		assert.match(pw, CLORE_SSH_PASSWORD_RE, pw);
		assert.doesNotMatch(pw, /[0OIl1]/, "no ambiguous glyphs to read back over a call");
	}
	assert.equal(parseCloreSshPassword("short"), null);
	assert.equal(parseCloreSshPassword("has space inside"), null);
	assert.equal(parseCloreSshPassword("x".repeat(33)), null);
	assert.equal(parseCloreSshPassword("ok-=.@+/pass"), "ok-=.@+/pass");
	const pw = newSshPassword();
	const p = buildCreateOrderPayload({
		id: 1,
		image: "ghcr.io/o/action-editor-browser-editor:browser-editor-sha-1234567",
		currency: "bitcoin",
		sshPassword: pw,
	});
	assert.equal(p.ssh_password, pw);
	assert.equal(p.autossh_entrypoint, true);
	assert.deepEqual(p.ports, { "22": "tcp", "3000": "http" });
	assert.ok(!("ssh_key" in p), "no key configured: the password alone still opens SSH");
	assert.throws(
		() => buildCreateOrderPayload({ id: 1, image: "x", currency: "bitcoin" }),
		/ssh_password/,
		"an order without a password is refused, not sent",
	);
});

test("the SSH endpoint is read from every shape Clore reports", async () => {
	const { orderSshEndpoint } = await import("../lib/fleet/providers/clore");
	assert.deepEqual(
		orderSshEndpoint({ pub_cluster: "n1.clore.ai", tcp_ports: { "22": 10022, "3000": 13000 } }),
		{ host: "n1.clore.ai", port: 10022 },
	);
	assert.deepEqual(
		orderSshEndpoint({
			pub_cluster: ["n2.clore.ai", "n3.clore.ai"],
			tcp_ports: [{ src: 3000, dest: 13000 }, { src: 22, dest: 10022 }],
		}),
		{ host: "n2.clore.ai", port: 10022 },
	);
	assert.deepEqual(
		orderSshEndpoint({
			pub_cluster: "https://n4.clore.ai/",
			tcp_ports: ["3000:13000", "22:10022"] as unknown as Record<string, number>,
		}),
		{ host: "n4.clore.ai", port: 10022 },
	);
	assert.equal(orderSshEndpoint({ pub_cluster: "n1.clore.ai", tcp_ports: { "3000": 13000 } }), null);
	assert.equal(orderSshEndpoint({ tcp_ports: { "22": 10022 } }), null);
});

test("each family resolves its own package and pin under the CLORE_IMAGE owner", async () => {
	const { resolveCloreCreateImage, familyOfImageTag, registryOwner, normalizeFamilyShaTag } =
		await import("../lib/fleet/clore-image");
	const { IMAGE_FAMILIES } = await import("../lib/fleet/image-family");
	assert.equal(registryOwner("ghcr.io/contentrewardsai/extensible-content-salad-worker:clore"), "ghcr.io/contentrewardsai");
	assert.equal(registryOwner(""), "ghcr.io/action-editor");
	const seen: string[] = [];
	const editor = await resolveCloreCreateImage({
		cloreImage: "ghcr.io/contentrewardsai/extensible-content-salad-worker:clore",
		family: "browser-editor",
		hfMirrorBase: "https://m.example/models/",
		cloreImageSha: "clore-sha-aaaaaaa",
		fetchImpl: async (url) => {
			seen.push(String(url));
			return new Response(JSON.stringify({ tag: "browser-editor-sha-d0fdd00" }), { status: 200 });
		},
	});
	assert.deepEqual(seen, ["https://m.example/models/browser-editor-image.json"]);
	assert.equal(
		editor.image,
		"ghcr.io/contentrewardsai/action-editor-browser-editor:browser-editor-sha-d0fdd00",
	);
	assert.equal(editor.imageTag, "browser-editor-sha-d0fdd00");
	assert.equal(editor.family, "browser-editor");
	// A Comfy pin can never rent the editor, and CLORE_IMAGE_SHA is Comfy-only.
	const crossed = await resolveCloreCreateImage({
		cloreImage: "ghcr.io/contentrewardsai/action-editor-ai-image-video:ai-image-video",
		family: "browser-editor",
		hfMirrorBase: "https://m.example/models",
		cloreImageSha: "1234567",
		fetchImpl: async () =>
			new Response(JSON.stringify({ tag: "ai-image-video-sha-2d341de" }), { status: 200 }),
	});
	assert.equal(
		crossed.image,
		"ghcr.io/contentrewardsai/action-editor-browser-editor:browser-editor",
	);
	// No pin yet: the floating tag.
	const noPin = await resolveCloreCreateImage({
		cloreImage: "ghcr.io/contentrewardsai/action-editor-ai-image-video:ai-image-video",
		family: "ai-image-video",
		hfMirrorBase: "https://m.example/models",
		fetchImpl: async () => new Response("nope", { status: 404 }),
	});
	assert.equal(noPin.image, "ghcr.io/contentrewardsai/action-editor-ai-image-video:ai-image-video");
	assert.equal(noPin.imageTag, "ai-image-video");
	// The pre-rename pin spelling still maps onto the Comfy family.
	assert.equal(normalizeFamilyShaTag("clore-sha-2d341de", "ai-image-video"), "ai-image-video-sha-2d341de");
	assert.equal(normalizeFamilyShaTag("clore-sha-2d341de", "browser-editor"), null);
	assert.equal(familyOfImageTag("browser-editor-vision-sha-1234567"), "vision");
	assert.equal(familyOfImageTag("browser-editor-sha-1234567"), "browser-editor");
	assert.equal(familyOfImageTag("clore-sha-1234567"), "ai-image-video");
	assert.equal(familyOfImageTag("lightning-gpu"), null);
	for (const [family, spec] of Object.entries(IMAGE_FAMILIES)) {
		assert.equal(familyOfImageTag(spec.floating), family);
		assert.equal(familyOfImageTag(`${spec.shaPrefix}abcdef0`), family);
	}
});

test("rows from before the column keep their family on a rerent", async () => {
	const { rowImageFamily } = await import("../lib/fleet/rent");
	assert.equal(rowImageFamily({ image_family: "browser-editor", image_tag: "clore-sha-1" }), "browser-editor");
	assert.equal(rowImageFamily({ image_tag: "browser-editor-sha-d0fdd00" }), "browser-editor");
	assert.equal(rowImageFamily({ image_tag: "browser-editor-vision" }), "vision");
	assert.equal(rowImageFamily({ image_tag: "clore-sha-aa60818" }), "ai-image-video");
	assert.equal(rowImageFamily({}), "ai-image-video");
	const rent = read("lib/fleet/rent.ts");
	assert.match(rent, /select\("provider_order_id, image_family, image_tag"\)/);
	assert.match(rent, /const family = opts\.family \?\? rowImageFamily\(row \?\? \{\}\)/);
	assert.match(rent, /pickMarketplaceOffer\(familyRentProfile\(family, opts\.cfg\)/);
	const route = read("app/api/cron/fleet-rerent/route.ts");
	assert.match(route, /family: family \?\? rowImageFamily\(r\)/);
	assert.match(route, /runs on SaladCloud, not Clore/);
	assert.match(route, /orderSshEndpoint\(o\)/);
});

test("a machine is rented only where the site's address is sure: it sends its token there", async () => {
	const { rentFleetMachine } = await import("../lib/fleet/ops");
	const { parseFleetEnv } = await import("../lib/fleet/env");
	const asked = <T,>(run: () => T) => withAskedOrigin("https://evil.example", run);
	await onSite({}, async () => {
		assert.equal(asked(() => parseFleetEnv().workerAppBaseUrl), "");
		await assert.rejects(asked(() => rentFleetMachine({ family: "ai-image-video" })), /Set PUBLIC_APP_URL .*: a rented machine needs it\./);
	});
	await onSite({ settings: { address: "https://video.example.com" } }, () => assert.equal(asked(() => parseFleetEnv().workerAppBaseUrl), "https://video.example.com"));
	// AI Studio lets only the site's own domains through.
	await onSite({ workers: true }, () => assert.equal(withAskedOrigin("https://brand-b.example", () => parseFleetEnv().workerAppBaseUrl), "https://brand-b.example"));
});

test("nothing is rented, and nothing given back for it, while a machine could not reach this site or sign in to it", async () => {
	const { parseFleetEnv } = await import("../lib/fleet/env");
	const { rentCloreMachine } = await import("../lib/fleet/rent");
	const { POST } = await import("../app/api/cron/fleet-rerent/route");
	const { AppRequest } = await import("../src/web/http");
	const before = { ...process.env };
	const realFetch = globalThis.fetch;
	const asked: string[] = [];
	const offer = { id: 9, specs: { gpu: "1x NVIDIA GeForce RTX 3090", gpuram: 24 }, mrl: 168, price: { usd: { on_demand_usd: 1.65 } } };
	const clore = { createOrder: () => assert.fail("ordered a machine") } as never;
	const post = (body: object) => POST(new AppRequest("http://localhost/api/cron/fleet-rerent", { method: "POST", headers: { authorization: "Bearer cron-for-tests" }, body: JSON.stringify(body) }));
	Object.assign(process.env, { CRON_SECRET: "cron-for-tests", CLORE_API_KEY: "k", CLORE_IMAGE: "ghcr.io/acme/box:latest", PUBLIC_SUPABASE_URL: "https://sb.test", SUPABASE_SERVICE_ROLE_KEY: "service-key-for-tests" });
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		asked.push(`${init?.method ?? "GET"} ${new URL(String(input instanceof Request ? input.url : input)).pathname}`);
		return Response.json([]);
	}) as typeof fetch;
	try {
		for (const [env, secret, missing] of [
			[{ PUBLIC_APP_URL: "https://video.example.com" }, "", /WORKER_TOKEN_SECRET/],
			[{ PUBLIC_APP_URL: "http://video.example.com" }, "a-secret", /PUBLIC_APP_URL/],
		] as const) {
			process.env.WORKER_TOKEN_SECRET = secret;
			await onSite({ env }, async () => {
				const out = await rentCloreMachine({ cfg: parseFleetEnv(), chosen: { offer, vramGb: 24 } as never, now: Date.now(), ignoreDryRun: true, clore, supabase: {} as never });
				assert.match("error" in out ? out.error : "", missing);
				const refused = await post({ instanceIds: ["clore-1"] });
				assert.equal(refused.status, 500);
				assert.match(((await refused.json()) as { error: string }).error, missing);
				assert.deepEqual(asked, [], "no job is ended and no order cancelled");
				// Giving a machine back needs none of it.
				assert.equal((await post({ instanceIds: ["clore-1"], cancelOnly: true })).status, 404);
				assert.deepEqual(asked.splice(0), ["GET /rest/v1/worker_instances"]);
			});
		}
	} finally {
		globalThis.fetch = realFetch;
		for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
		Object.assign(process.env, before);
	}
});

test("a machine of the site's own is marked as given back only when Clore says so, and then at once", async () => {
	const { rerentExactServers } = await import("../lib/fleet/rent");
	const { rentalIsOver } = await import("../lib/fleet/worker-auth");
	const { POST } = await import("../app/api/cron/fleet-rerent/route");
	const { AppRequest } = await import("../src/web/http");
	const { parseFleetEnv } = await import("../lib/fleet/env");
	const before = { ...process.env };
	const realFetch = globalThis.fetch;
	const realTimeout = globalThis.setTimeout;
	const warn = console.warn;
	type Row = Record<string, unknown>;
	let rows: Row[] = [];
	const fresh = () => {
		rows = ["taken", "gone", "kept", "unread"].map((name, i) => ({ instance_id: `clore-${name}`, provider: "clore", provider_server_id: String(i + 1), provider_order_id: String(i + 11), status: "ready", enabled: true, control_token: `t-${name}` }));
	};
	/** 11: Clore takes the cancel. The others are refused: 12 is not in the list any more, 13 is. */
	let listed: Array<{ id: number; expired?: boolean }> | null = [{ id: 13 }];
	const clore = {
		cancelOrder: async (id: number) => {
			if (id !== 11) throw new Error("Clore /cancel_order → 500");
		},
		myOrders: async () => {
			if (!listed) throw new Error("Clore /my_orders → 502");
			return listed;
		},
		marketplace: async () => [],
	} as never;
	const told = () => rows.map((r) => [String(r.instance_id).slice(6), r.status, rentalIsOver(r)]);
	Object.assign(process.env, { CRON_SECRET: "cron-for-tests", CLORE_API_KEY: "k", PUBLIC_APP_URL: "https://video.example.com", CLORE_IMAGE: "ghcr.io/acme/box:latest", PUBLIC_SUPABASE_URL: "https://sb.test", SUPABASE_SERVICE_ROLE_KEY: "service-key-for-tests" });
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input instanceof Request ? input.url : input));
		if (url.host === "sb.test") {
			if (!url.pathname.endsWith("/worker_instances")) return Response.json([]);
			const named = (url.searchParams.get("instance_id") ?? "").replace(/^(eq\.|in\.\()|\)$/g, "").replaceAll('"', "").split(",");
			const found = rows.filter((r) => named.includes(String(r.instance_id)));
			if (init?.method === "PATCH") for (const r of found) Object.assign(r, JSON.parse(String(init.body)));
			return Response.json(found);
		}
		// The route asks Clore itself.
		const body = init?.body ? (JSON.parse(String(init.body)) as { id?: number }) : {};
		if (url.pathname.endsWith("/cancel_order")) return body.id === 11 ? Response.json({ code: 0 }) : new Response("{}", { status: 500 });
		if (url.pathname.endsWith("/my_orders")) return listed ? Response.json({ code: 0, orders: listed }) : new Response("{}", { status: 502 });
		return Response.json({ code: 0 });
	}) as typeof fetch;
	// The second it leaves between two questions to Clore.
	globalThis.setTimeout = ((run: () => void) => realTimeout(run, 0)) as unknown as typeof setTimeout;
	console.warn = () => undefined;
	try {
		const { getServiceSupabase } = await import("../lib/supabase/service");
		// Rented again on the same servers, none of which is on the market.
		fresh();
		const targets = rows.slice(0, 3).map((r) => ({ instanceId: String(r.instance_id), serverId: String(r.provider_server_id), orderId: String(r.provider_order_id) }));
		const rerent = await rerentExactServers({ cfg: parseFleetEnv(), targets, now: Date.now(), marketplaceWaitMs: 1, clore, supabase: getServiceSupabase() });
		assert.deepEqual(rerent.results.map((r) => r.ok), [false, false, false]);
		assert.deepEqual(told().slice(0, 3), [["taken", "terminated", true], ["gone", "terminated", true], ["kept", "unhealthy", false]]);

		// Given back: only these two are over. The third keeps its order's number, to be asked for again.
		const cancel = async (...names: string[]) => {
			const res = await POST(new AppRequest("http://localhost/api/cron/fleet-rerent", { method: "POST", headers: { authorization: "Bearer cron-for-tests" }, body: JSON.stringify({ instanceIds: names.map((n) => `clore-${n}`), cancelOnly: true }) }));
			return (await res.json()) as { ok: boolean; results: Array<{ ok: boolean; error?: string }> };
		};
		fresh();
		const out = await cancel("taken", "gone", "kept");
		assert.deepEqual([out.ok, ...out.results.map((r) => r.ok)], [false, true, true, false]);
		assert.match(String(out.results[2].error), /500/);
		assert.deepEqual(told().slice(0, 3), [["taken", "terminated", true], ["gone", "terminated", true], ["kept", "ready", false]]);
		assert.deepEqual([rows[2].enabled, rows[2].provider_order_id], [false, "13"]);
		assert.match(String(rows[2].notes), /^cancel not confirmed: /);
		assert.deepEqual([rows[0].provider_order_id, rows[0].notes], [null, "cancelled: released 1"]);
		// A list that cannot be read says nothing about an order.
		listed = null;
		assert.equal((await cancel("unread")).ok, false);
		assert.deepEqual(told()[3], ["unread", "ready", false]);
		// Asked again once Clore answers.
		listed = [];
		assert.equal((await cancel("kept", "unread")).ok, true);
		assert.deepEqual(told().slice(2), [["kept", "terminated", true], ["unread", "terminated", true]]);
	} finally {
		console.warn = warn;
		globalThis.setTimeout = realTimeout;
		globalThis.fetch = realFetch;
		for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name];
		Object.assign(process.env, before);
	}
});

test("worker_rent is support-only, blocked in live audits, and reports the SSH line", async () => {
	const { SUPPORT_OPS_TOOLS, workerFleetTools } = await import("../lib/mcp/tools/worker-fleet");
	const { isMcpLiveBlockedTool } = await import("../lib/mcp/live-blocklist");
	assert.ok(SUPPORT_OPS_TOOLS.has("worker_rent"));
	assert.ok(isMcpLiveBlockedTool("worker_rent"), "renting spends money; the audit sweep must not");
	const tool = workerFleetTools.find((t) => t.name === "worker_rent");
	assert.ok(tool);
	const props = (tool.inputSchema as { properties: Record<string, { enum?: string[] }> }).properties;
	assert.deepEqual(props.family.enum, ["ai-image-video", "browser-editor"]);
	const ops = read("lib/fleet/ops.ts");
	assert.match(ops, /export async function rentFleetMachine/);
	assert.match(ops, /runs on SaladCloud, not Clore/);
	assert.match(ops, /ssh -p \$\{port\} root@\$\{host\}/);
	// The password reaches only the support console rows, never the public status.
	assert.match(ops, /sshPassword: sshPasswordById\.get\(m\.instanceId\)/);
	const status = read("lib/fleet/worker-status.ts");
	assert.doesNotMatch(status, /ssh_password|sshPassword/);
	assert.match(status, /imageFamily: machineFamily\(machine\)/);
	const view = read("lib/fleet/types.ts");
	assert.doesNotMatch(view, /sshPassword/);
	assert.match(read("docs/mcp/tool-reference.md"), /`worker_rent`/);
});

test("the browser-editor workflow publishes its pin and the Comfy workflow publishes both names", () => {
	const editor = read(".github/workflows/build-browser-editor.yml");
	assert.match(editor, /Publish browser-editor image pin/);
	assert.match(editor, /browser-editor-image\.json/);
	assert.match(editor, /PIN_TAG: browser-editor-sha-\$\{\{ steps\.pin\.outputs\.short \}\}/);
	assert.match(editor, /id: build/);
	const comfy = read(".github/workflows/build-ai-image-video.yml");
	assert.match(comfy, /ai-image-video-image\.json clore-image\.json/);
	const example = read(".env.example");
	assert.match(example, /^# CLORE_IMAGE=ghcr\.io\/owner\/action-editor-ai-image-video:ai-image-video$/m);
	assert.doesNotMatch(example, /CLORE_IMAGE=[^\n]*extensible-content-salad-worker/);
});
