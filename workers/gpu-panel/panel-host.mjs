/**
 * Where the GPU panel runs, and what that machine offers.
 *
 * EC_PANEL_HOST=lightning (the default) is the Lightning studio: the
 * Action Editor account link, the upgrade card, workflow
 * updates from GitHub, and the template ignore file.
 *
 * EC_PANEL_HOST=aws is the AWS Marketplace AMI. The buyer pays AWS by the
 * hour, so nothing on the panel signs in to, sells, or links an outside
 * account; the code and workflows are the ones baked into the AMI; the panel
 * speaks HTTPS; and the first password is the instance ID, which only the
 * buyer can read in the EC2 console.
 */

const HOSTS = {
	lightning: {
		id: "lightning",
		machine: "Lightning GPU",
		mcpName: "lightning-gpu",
		contentRewards: true,
		// The account-key box: this machine runs that account's jobs.
		accountLink: true,
		upgrade: true,
		workflowUpdate: true,
		templateIgnore: true,
		// Trellis and Blender stay on Clore; the studio frees their disk.
		mesh: false,
		tls: false,
		// The upsell card and its font, Tailwind and icons from public CDNs.
		cdnAssets: true,
		comfyStartMinutes: 8,
	},
	aws: {
		id: "aws",
		machine: "AWS GPU",
		mcpName: "aws-gpu",
		// No upgrade card or sale on AWS. The account-key box stays: a
		// buyer who already uses Action Editor (any plan, Free included) can send
		// their account's jobs to this machine. Optional; the panel works without it.
		contentRewards: false,
		accountLink: true,
		upgrade: false,
		workflowUpdate: false,
		templateIgnore: false,
		// The TRELLIS packshot (MIT, no nvdiffrast) runs on the instance.
		mesh: true,
		tls: true,
		// Nothing loads from outside the instance: no upsell card, and the 3D
		// viewer comes from the image (/vendor, workers/aws/ai-image-video/panel.Dockerfile).
		cdnAssets: false,
		// A new instance reads its disk from the AMI's snapshot on first use
		// (a few MB/s), so ComfyUI's first start can take far longer than 8 minutes.
		comfyStartMinutes: 45,
	},
};

/**
 * The host this panel runs on. Anything other than "aws" is Lightning.
 * @param {Record<string, string | undefined>} [env]
 */
export function panelHost(env = process.env) {
	const id = String(env.EC_PANEL_HOST || "").trim().toLowerCase();
	return HOSTS[id] || HOSTS.lightning;
}

/**
 * Show the page's blocks for this host. On Lightning a data-host="aws" block
 * gets the hidden attribute. On AWS every data-host="lightning" block (and
 * every <!-- lightning-only --> block) is left out of the page, so the script
 * checks for those elements before using them.
 */
export function pageForHost(html, host) {
	let page = String(html);
	// AWS: Lightning's blocks (the Action Editor key, git
	// workflow updates) are not sent at all, not just hidden.
	if (host.id !== "lightning") page = dropHostBlocks(dropLightningOnly(page), "lightning");
	return page.replace(/data-host="([a-z]+)"(\s+hidden)?/g, (_m, id) =>
		id === host.id ? `data-host="${id}"` : `data-host="${id}" hidden`,
	);
}

/** Every element marked data-host="<id>", with everything inside it. */
export function dropHostBlocks(html, id) {
	let out = String(html);
	const open = new RegExp(`<([a-z][a-z0-9]*)\\b[^>]*\\bdata-host="${id}"[^>]*>`, "g");
	let m;
	while ((m = open.exec(out))) {
		const start = m.index;
		const tags = new RegExp(`<(/?)${m[1]}\\b[^>]*>`, "g");
		tags.lastIndex = start + m[0].length;
		let depth = 1;
		let end = -1;
		let t;
		while ((t = tags.exec(out))) {
			if (!t[1]) depth += 1;
			else if (--depth === 0) {
				end = t.index + t[0].length;
				break;
			}
		}
		if (end < 0) throw new Error(`<${m[1]} data-host="${id}"> does not close`);
		out = out.slice(0, start) + out.slice(end);
		open.lastIndex = start;
	}
	return out;
}

/** The page without its <!-- lightning-only --> blocks. */
function dropLightningOnly(html) {
	return String(html).replace(/[ \t]*<!-- lightning-only[\s\S]*?<!-- \/lightning-only -->\n?/g, "");
}

/** The 3D viewer the page loads from jsDelivr, and the copy an AWS image serves itself. */
export const MODEL_VIEWER_CDN = "https://cdn.jsdelivr.net/npm/@google/model-viewer@3.5.0/dist/model-viewer.min.js";
export const MODEL_VIEWER_LOCAL = "/vendor/model-viewer.min.js";

/** The files under /vendor the panel serves (from EC_PANEL_VENDOR, default workers/gpu-panel/vendor). */
export const VENDOR_FILES = Object.freeze({ "model-viewer.min.js": "text/javascript; charset=utf-8" });

/**
 * The page's outside files for this host. A host without CDN assets (AWS)
 * loses every block between <!-- lightning-only --> and its end (the upsell
 * card, its script, its font, Tailwind and the icons) and loads the 3D viewer
 * from the instance, so the page fetches nothing from the internet.
 * @param {string} html
 * @param {{ cdnAssets: boolean }} host
 */
export function pageAssets(html, host) {
	if (host.cdnAssets) return String(html);
	return dropLightningOnly(html).replaceAll(MODEL_VIEWER_CDN, MODEL_VIEWER_LOCAL);
}

/** The page's own placeholder for its words (gpu-panel.html), and what takes its place. */
export const PAGE_TEXT_SLOT = '/*PAGE_TEXT*/ { languages: { en: "English" }, text: {} }';

/**
 * The page with its words in lang (from page-text.json) where the translator reads them. "</" is escaped so no
 * text can end the script early.
 */
export function withPageText(html, json, lang = "en") {
	const page = String(html);
	if (!page.includes(PAGE_TEXT_SLOT)) throw new Error("gpu-panel.html has no page-text slot");
	const all = JSON.parse(json);
	// only the visitor's language: all of them is ~250 KB on every load
	const pick = Object.hasOwn(all.languages, lang) ? lang : "en";
	const words = JSON.stringify({ languages: all.languages, lang: pick, text: { [pick]: all.text[pick] || {} } }).replace(/<\//g, "<\\/");
	return page.replace(PAGE_TEXT_SLOT, () => words);
}

/** The page's language: the picker's ae_lang cookie, else the first of the browser's languages it has, else English. */
export function pageLangFor(acceptLanguage, cookie, languages) {
	const picked = /(?:^|;\s*)ae_lang=([a-z]{2})\b/.exec(String(cookie || ""))?.[1];
	if (picked && Object.hasOwn(languages, picked)) return picked;
	for (const part of String(acceptLanguage || "").split(",")) {
		const code = part.split(";")[0].trim().toLowerCase().split("-")[0];
		if (Object.hasOwn(languages, code)) return code;
	}
	return "en";
}

/** An EC2 instance ID. */
export function isInstanceId(value) {
	return /^i-[0-9a-f]{8,17}$/.test(String(value || ""));
}

/**
 * The first sign-in on an AWS instance: the owner types this instance's ID
 * (the EC2 console lists it beside the instance), which only their account
 * shows, and chooses a password next. AWS Marketplace accepts "verification
 * unique to the instance" in place of a default password. Spaces and case are
 * forgiven; anything that is not this instance's ID is not.
 */
export function instanceIdSignIn(given, instanceId) {
	const typed = String(given || "").trim().toLowerCase();
	return isInstanceId(typed) && isInstanceId(instanceId) && typed === instanceId;
}

const IMDS = "http://169.254.169.254/latest";

/**
 * This instance's ID from the instance metadata service (IMDSv2: a session
 * token first). Null off EC2 or when the service does not answer.
 */
export async function ec2InstanceId(fetchImpl = globalThis.fetch, timeoutMs = 2000) {
	try {
		const tokenRes = await fetchImpl(`${IMDS}/api/token`, {
			method: "PUT",
			headers: { "X-aws-ec2-metadata-token-ttl-seconds": "60" },
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!tokenRes.ok) return null;
		const token = (await tokenRes.text()).trim();
		const res = await fetchImpl(`${IMDS}/meta-data/instance-id`, {
			headers: { "X-aws-ec2-metadata-token": token },
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) return null;
		const id = (await res.text()).trim();
		return isInstanceId(id) ? id : null;
	} catch {
		return null;
	}
}

/** This instance's public IPv4 address, or null. */
export async function ec2PublicIp(fetchImpl = globalThis.fetch, timeoutMs = 2000) {
	try {
		const tokenRes = await fetchImpl(`${IMDS}/api/token`, {
			method: "PUT",
			headers: { "X-aws-ec2-metadata-token-ttl-seconds": "60" },
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!tokenRes.ok) return null;
		const token = (await tokenRes.text()).trim();
		const res = await fetchImpl(`${IMDS}/meta-data/public-ipv4`, {
			headers: { "X-aws-ec2-metadata-token": token },
			signal: AbortSignal.timeout(timeoutMs),
		});
		if (!res.ok) return null;
		const ip = (await res.text()).trim();
		return /^\d{1,3}(\.\d{1,3}){3}$/.test(ip) ? ip : null;
	} catch {
		return null;
	}
}

// Direct connect: an Action Editor page (actioneditor.com, or the owner's own editor machine)
// talks to this machine. Any https origin, plus these and EC_EDITOR_ORIGINS for http ones
// such as localhost, may call it from a page, and only on the paths a key already guards.
export const EDITOR_ORIGINS = Object.freeze([
	"https://www.actioneditor.com",
	"https://actioneditor.com",
]);

/** @param {Record<string, string | undefined>} [env] */
export function editorOrigins(env = process.env) {
	const extra = String(env.EC_EDITOR_ORIGINS || "")
		.split(",")
		.map((item) => item.trim().replace(/\/+$/, ""))
		.filter((item) => /^https?:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(item));
	return new Set([...EDITOR_ORIGINS, ...extra]);
}

export function isEditorPath(path) {
	return path === "/mcp"
		|| path.startsWith("/api/v1/")
		|| /^\/api\/jobs\/[a-f0-9]+\/(?:file|source\/[a-z0-9-]+)$/.test(path);
}

/**
 * CORS headers for an allowed editor origin on a direct-connect path, else null.
 * @param {string | undefined} origin
 * @param {string} path
 * @param {Record<string, string | undefined>} [env]
 */
export function editorCors(origin, path, env = process.env) {
	if (!origin || !isEditorPath(path)) return null;
	const clean = String(origin).replace(/\/+$/, "");
	// Any https page may call (a self-hosted Action Editor is at its own machine's
	// address): these paths answer only with the machine's key in the
	// Authorization header, and no credentials are allowed, so a page's cookies
	// for this panel are never sent or read cross-site.
	const anyHttps = /^https:\/\/[a-z0-9.-]+(?::\d+)?$/i.test(clean) || /^https:\/\/\[[0-9a-f:]+\](?::\d+)?$/i.test(clean);
	if (!anyHttps && !editorOrigins(env).has(clean)) return null;
	return {
		"Access-Control-Allow-Origin": clean,
		"Access-Control-Allow-Methods": "GET, POST, OPTIONS",
		"Access-Control-Allow-Headers": "Authorization, Content-Type",
		"Access-Control-Expose-Headers": "Content-Disposition, Content-Length, Content-Type",
		"Access-Control-Max-Age": "600",
		Vary: "Origin",
	};
}

// The jobs the editor offers on a machine, with the form each one takes.
export const EDITOR_JOB_KINDS = Object.freeze(["txt2img", "image_edit", "cutout", "narrate", "i2v", "product_mesh"]);

const EDITOR_FIELDS = Object.freeze({
	prompt: { type: "text", label: "Prompt" },
	image: { type: "image", label: "Image" },
	// Optional: the frame an i2v clip travels to.
	endImage: { type: "image", label: "End frame" },
	images: { type: "images", label: "More images" },
	text: { type: "text", label: "Script" },
	voice: { type: "voice", label: "Voice" },
	motionPrompt: { type: "text", label: "Motion" },
	durationSec: { type: "number", label: "Seconds", min: 1, max: 5 },
	count: { type: "number", label: "Images", min: 1, max: 16 },
	aspectRatio: { type: "frame", label: "Aspect ratio" },
	removeBackground: { type: "boolean", label: "Clear background" },
});

// The same sizes the panel's own Aspect ratio menu offers (width and height go with the ratio).
export const STILL_FRAMES = Object.freeze([
	["9:16", 768, 1344], ["2:3", 768, 1152], ["4:5", 832, 1040], ["3:4", 768, 1024], ["1:1", 1024, 1024],
	["3:2", 1152, 768], ["4:3", 1024, 768], ["16:9", 1344, 768], ["21:9", 1344, 576],
]);
export const VIDEO_FRAMES = Object.freeze([
	["16:9", 832, 480], ["9:16", 480, 832], ["1:1", 480, 480], ["4:5", 480, 608], ["4:3", 640, 480],
	["3:4", 480, 640], ["3:2", 720, 480], ["2:3", 480, 720], ["1.91:1", 832, 432], ["21:9", 832, 352],
]);

/**
 * @typedef {{ name: string, type: string, label: string, min?: number, max?: number, options?: { ratio: string, width: number, height: number }[] }} CatalogField
 * @param {string} name
 * @param {boolean} video
 * @returns {CatalogField}
 */
function catalogField(name, video) {
	/** @type {CatalogField} */
	const field = { name, ...EDITOR_FIELDS[/** @type {keyof typeof EDITOR_FIELDS} */ (name)] };
	if (name === "aspectRatio") {
		field.options = (video ? VIDEO_FRAMES : STILL_FRAMES).map(([ratio, width, height]) => ({ ratio, width, height }));
	}
	return field;
}

/**
 * @param {Record<string, { label: string, fields?: string[] }>} jobs
 * @param {string[][]} voices
 * @returns {{ kinds: { kind: string, label: string, output: string, fields: CatalogField[] }[], voices: { id: string, name: string, language: string }[] }}
 */
export function editorCatalog(jobs, voices) {
	const kinds = EDITOR_JOB_KINDS.filter((kind) => jobs[kind]).map((kind) => ({
		kind,
		label: jobs[kind].label,
		output: kind === "narrate" ? "audio" : kind === "i2v" ? "video" : kind === "product_mesh" ? "model" : "image",
		fields: (jobs[kind].fields || []).filter((name) => Object.hasOwn(EDITOR_FIELDS, name)).map((name) => catalogField(name, kind === "i2v")),
	}));
	return { kinds, voices: voices.map(([id, name, language]) => ({ id, name, language })) };
}
