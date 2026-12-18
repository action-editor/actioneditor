// The ComfyUI sample: a tool the AI can call, `generate_image(prompt)`.
//
// It sends a small text-to-image workflow to a ComfyUI running on this
// computer (http://127.0.0.1:8188), waits for the picture and adds it to the
// open project's media. It runs in a closed frame inside the editor;
// `actionEditor` is all it has, and its requests are made by the app, only to
// the port its manifest names ("network:local:8188").
//
// No ComfyUI at hand? `node desktop/examples/comfy-image/mock-comfy.mjs`
// answers the same addresses with a drawn picture.
(async () => {
	const COMFY = "http://127.0.0.1:8188";
	// The AI waits 60 seconds for a tool at most; give up a little sooner, with a sentence it can pass on.
	const WAIT_MS = 50_000;

	const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

	// Needs a "network:" permission. `fetch` here is the app's, not the browser's: this frame has no network of its own.
	async function comfy(path, init) {
		let res;
		try {
			res = await actionEditor.fetch(COMFY + path, init);
		} catch (err) {
			throw new Error(`ComfyUI could not be reached on port 8188 (${String(err.message).replace(/\.$/, "")}). Is it running on this computer?`);
		}
		if (!res.ok) throw new Error(`ComfyUI answered ${res.status} for ${path.split("?")[0]}.`);
		return res;
	}

	/** The first checkpoint this ComfyUI has: the workflow needs one by name. */
	async function firstCheckpoint() {
		const info = await (await comfy("/object_info/CheckpointLoaderSimple")).json();
		const names = info?.CheckpointLoaderSimple?.input?.required?.ckpt_name?.[0];
		if (!Array.isArray(names) || names.length === 0) throw new Error("This ComfyUI has no checkpoint model installed.");
		return names[0];
	}

	/** The smallest text-to-image workflow, in ComfyUI's API form: node id → { class_type, inputs }. */
	function workflow(prompt, checkpoint) {
		return {
			4: { class_type: "CheckpointLoaderSimple", inputs: { ckpt_name: checkpoint } },
			5: { class_type: "EmptyLatentImage", inputs: { width: 512, height: 512, batch_size: 1 } },
			6: { class_type: "CLIPTextEncode", inputs: { text: prompt, clip: ["4", 1] } },
			7: { class_type: "CLIPTextEncode", inputs: { text: "", clip: ["4", 1] } },
			3: {
				class_type: "KSampler",
				inputs: {
					seed: Math.floor(Math.random() * 2 ** 32),
					steps: 20,
					cfg: 7,
					sampler_name: "euler",
					scheduler: "normal",
					denoise: 1,
					model: ["4", 0],
					positive: ["6", 0],
					negative: ["7", 0],
					latent_image: ["5", 0],
				},
			},
			8: { class_type: "VAEDecode", inputs: { samples: ["3", 0], vae: ["4", 2] } },
			9: { class_type: "SaveImage", inputs: { filename_prefix: "action-editor", images: ["8", 0] } },
		};
	}

	/** Ask `/history/<id>` until the picture is listed. */
	async function waitForImage(promptId, deadline) {
		while (Date.now() < deadline) {
			const history = await (await comfy(`/history/${encodeURIComponent(promptId)}`)).json();
			const entry = history?.[promptId];
			if (entry?.status?.status_str === "error") throw new Error("ComfyUI could not make the picture. Its own window says why.");
			for (const output of Object.values(entry?.outputs ?? {})) {
				const image = output?.images?.[0];
				if (image?.filename) return image;
			}
			await sleep(1000);
		}
		throw new Error("ComfyUI is still working on the picture. Try again in a moment.");
	}

	function fileName(prompt) {
		const words = prompt
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-+|-+$/g, "")
			.slice(0, 40);
		return `${words || "picture"}.png`;
	}

	async function generateImage(prompt) {
		const text = String(prompt ?? "").trim();
		if (!text) throw new Error("Say what the picture should show.");
		const deadline = Date.now() + WAIT_MS;
		const checkpoint = await firstCheckpoint();
		const queued = await (
			await comfy("/prompt", {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ prompt: workflow(text, checkpoint), client_id: "action-editor-comfy-image" }),
			})
		).json();
		if (!queued?.prompt_id) throw new Error("ComfyUI did not take the workflow.");
		const image = await waitForImage(queued.prompt_id, deadline);
		const query = new URLSearchParams({ filename: image.filename, subfolder: image.subfolder ?? "", type: image.type ?? "output" });
		const bytes = await (await comfy(`/view?${query}`)).bytes();
		// Needs "media.import": the picture goes into the open project's media, as a file the person dropped in would.
		const name = fileName(text);
		const added = await actionEditor.media.add({ blob: new Blob([bytes], { type: "image/png" }), name });
		actionEditor.log(`made ${added.name} for "${text.slice(0, 80)}"`);
		return { message: `Made a picture and added it to the project's media as "${added.name}".`, mediaId: added.id, name: added.name, checkpoint };
	}

	// Needs "director.tools". The AI in the editor, and an AI app connected to the editor, see this as
	// plugin_<short id>_generate_image. What it answers is shown to the AI as data from this plugin.
	const registered = await actionEditor.tools.register(
		"generate_image",
		"Make a picture from a text description with ComfyUI on this computer, and add it to the open project's media. Takes up to a minute.",
		{
			type: "object",
			properties: { prompt: { type: "string", description: "What the picture shows, in a sentence or two." } },
			required: ["prompt"],
		},
		({ prompt }) => generateImage(prompt),
	);
	actionEditor.log(`the AI can call ${registered.name}${registered.enabled ? "" : " (switched off in Settings → Plugins)"}`);

	// The same thing from Settings → Plugins, without the AI.
	await actionEditor.commands.register("test-image", "Make a test picture", async () => {
		const made = await generateImage("a red bicycle leaning on a yellow wall");
		await actionEditor.ui.toast(made.message, { kind: "success" });
	});
})().catch((err) => actionEditor.log.error("comfy-image could not start:", err));
