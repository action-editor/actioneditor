// The webhook sample: a "Send to my webhook" row in the dialog shown after an export.
//
// It runs in a closed frame with no network of its own. `actionEditor.fetch` asks the app to make
// the request, and the app makes it only to the place this plugin's plugin.json names and the
// person approved: here a receiver on this computer, port 8787. To try it, start the receiver:
//
//     node desktop/examples/webhook-export/test-receiver.mjs
//
// A real plugin would name its service instead ("network:hooks.example.com", https) and nothing
// else here would change.
const RECEIVER = "http://127.0.0.1:8787";

(async () => {
	const info = await actionEditor.info();
	actionEditor.log(`${info.plugin.name} ${info.plugin.version} started`);

	// Needs "export.receive". `file` is a handle with a name, a size and a type: never the bytes.
	await actionEditor.exports.onSend("webhook", async (file) => {
		// Needs "secrets". The app opens its own window for the key; this code never sees it.
		if (!(await actionEditor.secrets.has("token"))) {
			const saved = await actionEditor.secrets.ask("token");
			if (!saved) return { ok: false, error: "Enter the webhook token first." };
		}
		const res = await actionEditor.fetch(`${RECEIVER}/upload?name=${encodeURIComponent(file.name)}`, {
			method: "POST",
			// Filled in by the app just before the request leaves, and only for "local:8787" (the secret's sendTo).
			headers: { authorization: "Bearer {{secret:token}}" },
			// The handle: the app streams the file from the disk. The bytes never come through this frame.
			body: file,
		});
		if (!res.ok) return { ok: false, error: `The receiver answered ${res.status}.` };
		const said = await res.json();
		actionEditor.log(`sent ${file.name}: the receiver got ${said.size} of ${file.size} bytes`);
		return said.size === file.size ? { ok: true } : { ok: false, error: `Only ${said.size} of ${file.size} bytes arrived.` };
	});

	await actionEditor.commands.register("enter-token", "Enter the webhook token", async () => {
		const saved = await actionEditor.secrets.ask("token");
		await actionEditor.ui.toast(saved ? "The token is saved." : "No token was entered.");
	});

	await actionEditor.commands.register("forget-token", "Forget the webhook token", async () => {
		await actionEditor.secrets.delete("token");
		await actionEditor.ui.toast("The token was forgotten.");
	});

	// What the app refuses, shown in this plugin's log (Settings → Plugins, Developer).
	await actionEditor.commands.register("try-the-limits", "Try what this plugin may not do", async () => {
		const attempt = async (what, run) => {
			try {
				actionEditor.log(`${what}: ${await run()}`);
			} catch (err) {
				actionEditor.log(`${what}: ${err.code}: ${err.message}`);
			}
		};
		// A host the manifest does not name.
		await attempt("a host that is not allowed", async () => (await actionEditor.fetch("https://example.com/")).status);
		// Another port on this computer.
		await attempt("another port on this computer", async () => (await actionEditor.fetch("http://127.0.0.1:8788/")).status);
		// The receiver sends the request on to that other port: the redirect is checked again.
		await attempt("a redirect to a place that is not allowed", async () => (await actionEditor.fetch(`${RECEIVER}/redirect-out`)).status);
		// A header a plugin may not set.
		await attempt("a cookie header", async () => (await actionEditor.fetch(`${RECEIVER}/echo`, { headers: { cookie: "a=b" } })).status);
		// A key in an address ends up in logs and history, so it is refused.
		await attempt("the key in an address", async () => (await actionEditor.fetch(`${RECEIVER}/echo?token={{secret:token}}`)).status);
		// The receiver repeats the request back. The key in its answer is taken out before this frame gets it.
		await attempt("the key, echoed back", async () => {
			const res = await actionEditor.fetch(`${RECEIVER}/echo`, { method: "POST", headers: { authorization: "Bearer {{secret:token}}" }, body: "token={{secret:token}}" });
			return await res.text();
		});
		// More than a plugin's request may read (25 MB).
		await attempt("an answer that is too large", async () => (await actionEditor.fetch(`${RECEIVER}/large`)).status);
		await actionEditor.ui.toast("Done. The answers are in this plugin's log.");
	});
})().catch((err) => actionEditor.log.error("the webhook sample could not start:", err));
