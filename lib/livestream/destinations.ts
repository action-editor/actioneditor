/**
 * PLUGGABLE SEAM: livestream destinations (index: docs/PLUGGABLE-SEAMS.md)
 *
 * Where a livestream can be sent, as a list of presets: YouTube, Twitch,
 * Facebook, Kick, and "Custom RTMP" for any other server.
 *
 * A preset is data: the server address a platform gives everyone, where to
 * find the stream key, and what the platform asks of the stream. Choosing one
 * only fills in the address. What is saved and what FFmpeg is given stay the
 * `{ url, key }` they always were (./local-playlist.ts, LocalStreamOut;
 * lib/desktop/node/live-stream.ts, parseStreamTargets), so a playlist saved
 * before presets existed plays as it did: it is "custom".
 *
 * Nothing here signs in to a platform or calls one. A stream key is typed by
 * the person, kept on their computer, and never put in a message this file
 * makes: every error string below is fixed text.
 *
 * Pure: no browser, no Node, no server. Safe to import from either side.
 *
 * What plugs in: a preset (a StreamDestinationProvider). Built-in code adds
 * the five in BUILT_IN. An editor plugin adds its own as data, under
 * `contributes.streamDestinations` in its plugin.json
 * (lib/desktop/plugin-manifest.ts): the broker registers them with
 * `registerStreamDestination` while the plugin is switched on and holds
 * `editor.presets`, and takes them out when it is not
 * (packages/actioneditor-editor/services/plugins/contributions.ts). No site
 * setting or pack reaches it.
 *
 * To add a built-in: a descriptor in BUILT_IN. Its id is lower-case letters,
 * digits, "-" and "_", 40 at most, starting with a letter or digit.
 * To add one from a plugin: an entry of `contributes.streamDestinations`
 * (docs/PLUGINS.md, section 3). Its id is `plugin-<plugin id, dots as
 * dashes>/<name>`, 80 at most, so it can never be a built-in's.
 * Either id is saved with the destination (ID_SHAPE), so it is never
 * renamed. A registered one must pass the checks in
 * `registerStreamDestination`: an rtmp or rtmps address (or none, for one
 * the person pastes), `requiresTls` for rtmps, an https key page. A plugin's
 * has no `validateKey`: that is code, and plugin.json holds data.
 *
 * Keep in step: nothing else lists presets. The picker
 * (packages/actioneditor-editor/editor/LocalLivestreamParts.tsx) draws
 * ALL_STREAM_DESTINATIONS, and what is saved and sent stays `{ url, key }`
 * (./local-playlist.ts; lib/desktop/node/live-stream.ts `parseStreamTargets`
 * checks the address again). The first test in
 * test/stream-destinations.test.ts pins the built-in ids, in order.
 *
 * Do not: branch on a preset's id where a destination is typed, saved or
 * sent (the one id code may name is CUSTOM_STREAM_DESTINATION_ID). What
 * differs between platforms is a field of the descriptor: `ingest`,
 * `keyHelp`, `limits`, `validateKey`. Do not put a stream key in any text a
 * descriptor returns.
 *
 * Not pluggable yet: the picker reads the list when it is drawn and is not
 * told when a plugin's preset comes or goes, so one added while the
 * livestream panel is open shows the next time the panel is drawn. A row
 * saved with a plugin's preset keeps its `{ url, key }` and plays without the
 * plugin; the picker then shows it as a preset that is not here. A preset
 * only fills in an address. It cannot sign in to
 * a platform, fetch a key, or change how the stream is encoded (`limits` is
 * told to the person, not applied). Labels and advice are English text in
 * the descriptor, not messages in lib/i18n.
 *
 * Tests: test/stream-destinations.test.ts.
 */

export type StreamProtocol = "rtmp" | "rtmps";

export interface StreamIngestOptions {
	/** The server address the person typed, for a preset that has none of its own. */
	customUrl?: string;
}

export interface StreamDestinationProvider {
	/** Saved with the destination. Lower case letters, digits, `-` and `_`. */
	id: string;
	label: string;
	ingest: {
		/**
		 * The server address the stream key goes after. A string is the same for
		 * everyone and is not typed. A function, or an empty string, means the
		 * person pastes the address the platform shows them.
		 */
		url: string | ((opts: StreamIngestOptions) => string);
		/** What the address starts with. For a pasted address, what the platform usually gives. */
		protocol: StreamProtocol;
		/** The app's FFmpeg must have TLS built in to reach this server. */
		requiresTls: boolean;
	};
	keyHelp: {
		/** What the platform calls the key, e.g. "Stream key". */
		label: string;
		/** The page where the platform shows the key (https). Empty when there is no one page. */
		whereToFindUrl: string;
		placeholder: string;
	};
	/** What the platform asks of a stream. Told to the person; the app does not change its encoding by it. */
	limits?: {
		maxBitrateKbps?: number;
		/** Width × height, e.g. "1920x1080". */
		maxResolution?: string;
		keyframeSeconds?: number;
	};
	/**
	 * A reason this does not look like the platform's key, or null. Advice, not
	 * a refusal (a platform can change its keys). Must never repeat the key.
	 */
	validateKey?(key: string): string | null;
}

/** The preset a destination saved without one has: any server, address typed by hand. */
export const CUSTOM_STREAM_DESTINATION_ID = "custom";

const BUILT_IN: StreamDestinationProvider[] = [
	{
		id: "youtube",
		label: "YouTube Live",
		ingest: { url: "rtmp://a.rtmp.youtube.com/live2", protocol: "rtmp", requiresTls: false },
		keyHelp: {
			label: "Stream key",
			whereToFindUrl: "https://www.youtube.com/live_dashboard",
			placeholder: "xxxx-xxxx-xxxx-xxxx-xxxx",
		},
		limits: { keyframeSeconds: 2 },
	},
	{
		id: "twitch",
		label: "Twitch",
		ingest: { url: "rtmp://live.twitch.tv/app", protocol: "rtmp", requiresTls: false },
		keyHelp: {
			label: "Primary stream key",
			whereToFindUrl: "https://dashboard.twitch.tv/settings/stream",
			placeholder: "live_…",
		},
		limits: { maxBitrateKbps: 6000, maxResolution: "1920x1080", keyframeSeconds: 2 },
		validateKey: (key) =>
			key.startsWith("live_") ? null : "A Twitch stream key starts with live_. Copy it again from the Twitch dashboard.",
	},
	{
		id: "facebook",
		label: "Facebook Live",
		ingest: { url: "rtmps://live-api-s.facebook.com:443/rtmp/", protocol: "rtmps", requiresTls: true },
		keyHelp: {
			label: "Stream key",
			whereToFindUrl: "https://www.facebook.com/live/producer",
			placeholder: "FB-…",
		},
		limits: { keyframeSeconds: 2 },
	},
	{
		// Kick shows each channel its own server address next to the key, so none is fixed here.
		id: "kick",
		label: "Kick",
		ingest: { url: (opts) => opts.customUrl ?? "", protocol: "rtmps", requiresTls: true },
		keyHelp: {
			label: "Stream key",
			whereToFindUrl: "https://dashboard.kick.com/channel/stream",
			placeholder: "sk_…",
		},
	},
	{
		id: CUSTOM_STREAM_DESTINATION_ID,
		label: "Custom RTMP",
		ingest: { url: (opts) => opts.customUrl ?? "", protocol: "rtmp", requiresTls: false },
		keyHelp: { label: "Stream key", whereToFindUrl: "", placeholder: "Stream key" },
	},
];

const BUILT_IN_IDS = new Set(BUILT_IN.map((p) => p.id));

/**
 * Every preset, built in first. One array for the life of the page:
 * registerStreamDestination adds to it, so read it when it is needed.
 */
export const ALL_STREAM_DESTINATIONS: StreamDestinationProvider[] = [...BUILT_IN];

/** A built-in's bare id, or `owner/name` (80 at most) for one a plugin adds: `plugin-com-example-live/studio`. */
const ID_SHAPE = /^[a-z0-9][a-z0-9_-]{0,39}$|^(?=.{3,80}$)[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;

/** A saved `provider` that could be a preset's id (whether or not that preset is here now). */
export function isStreamDestinationId(value: unknown): value is string {
	return typeof value === "string" && ID_SHAPE.test(value);
}

function isRtmpAddress(value: string, protocol?: StreamProtocol): boolean {
	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		return false;
	}
	if (parsed.protocol !== "rtmp:" && parsed.protocol !== "rtmps:") return false;
	if (protocol && parsed.protocol !== `${protocol}:`) return false;
	return Boolean(parsed.hostname);
}

/**
 * Add a preset (or replace one added earlier under the same id). Returns the
 * call that takes it away again. A built-in preset cannot be replaced, and a
 * descriptor that could not work throws: nothing is half added.
 */
export function registerStreamDestination(provider: StreamDestinationProvider): () => void {
	if (!provider || typeof provider !== "object") throw new Error("A stream destination is an object.");
	if (!isStreamDestinationId(provider.id)) {
		throw new Error("A stream destination's id is lower case letters, digits, - and _ (40 at most), or owner/name.");
	}
	if (BUILT_IN_IDS.has(provider.id)) throw new Error(`"${provider.id}" is a built-in stream destination.`);
	if (typeof provider.label !== "string" || !provider.label.trim()) throw new Error("A stream destination needs a label.");
	const ingest = provider.ingest;
	if (!ingest || (ingest.protocol !== "rtmp" && ingest.protocol !== "rtmps")) {
		throw new Error("A stream destination's protocol is rtmp or rtmps.");
	}
	if (typeof ingest.url !== "string" && typeof ingest.url !== "function") {
		throw new Error("A stream destination's address is text, or empty for one the person pastes.");
	}
	if (typeof ingest.url === "string" && ingest.url && !isRtmpAddress(ingest.url, ingest.protocol)) {
		throw new Error(`A stream destination's address starts with ${ingest.protocol}:// and names a host.`);
	}
	if (ingest.protocol === "rtmps" && ingest.requiresTls !== true) {
		throw new Error("An rtmps destination needs TLS: set requiresTls.");
	}
	const help = provider.keyHelp;
	if (!help || typeof help.label !== "string" || typeof help.placeholder !== "string" || typeof help.whereToFindUrl !== "string") {
		throw new Error("A stream destination needs keyHelp: label, whereToFindUrl and placeholder.");
	}
	// It is shown as a link: nothing but a web page.
	if (help.whereToFindUrl && !/^https:\/\//i.test(help.whereToFindUrl)) {
		throw new Error("A stream destination's key page is an https address.");
	}
	const at = ALL_STREAM_DESTINATIONS.findIndex((p) => p.id === provider.id);
	if (at >= 0) ALL_STREAM_DESTINATIONS[at] = provider;
	else ALL_STREAM_DESTINATIONS.push(provider);
	return () => {
		const i = ALL_STREAM_DESTINATIONS.indexOf(provider);
		if (i >= 0) ALL_STREAM_DESTINATIONS.splice(i, 1);
	};
}

/** The preset with this id; "Custom RTMP" for none, for an old row, and for a preset that is no longer here. */
export function streamDestination(id: unknown): StreamDestinationProvider {
	const hit = typeof id === "string" ? ALL_STREAM_DESTINATIONS.find((p) => p.id === id) : undefined;
	return hit ?? (ALL_STREAM_DESTINATIONS.find((p) => p.id === CUSTOM_STREAM_DESTINATION_ID) as StreamDestinationProvider);
}

/** The preset's own server address, or null when the person pastes one. */
export function fixedIngestUrl(provider: StreamDestinationProvider): string | null {
	return typeof provider.ingest.url === "string" && provider.ingest.url ? provider.ingest.url : null;
}

/**
 * The `{ url, key }` that is saved and given to the app: the preset's address
 * (or the one typed, when it has none) and the key, both trimmed. Checking
 * them is checkDestination's, and then the app's own (parseStreamTargets).
 */
export function resolveDestination(
	provider: StreamDestinationProvider,
	opts: { key?: string; customUrl?: string },
): { url: string; key: string } {
	const customUrl = (opts.customUrl ?? "").trim();
	const fixed = fixedIngestUrl(provider);
	const url = fixed ?? (typeof provider.ingest.url === "function" ? provider.ingest.url({ customUrl }) : customUrl);
	return { url: (typeof url === "string" ? url : "").trim(), key: (opts.key ?? "").trim() };
}

/**
 * The address a row holds after another preset is picked: the new preset's
 * own, or what was typed, except that an address the old preset filled in is
 * cleared (YouTube's address is not Kick's).
 */
export function addressAfterPick(from: StreamDestinationProvider, to: StreamDestinationProvider, typedUrl: string): string {
	const fixed = fixedIngestUrl(to);
	if (fixed) return fixed;
	const was = fixedIngestUrl(from);
	return was && typedUrl.trim() === was ? "" : typedUrl;
}

/** Whether sending there needs TLS: the preset says so, or the address typed is an rtmps:// one. */
export function destinationNeedsTls(provider: StreamDestinationProvider, url: string): boolean {
	const address = url.trim().toLowerCase();
	if (address) return address.startsWith("rtmps://");
	return provider.ingest.requiresTls;
}

/**
 * Why this cannot be sent to, in words for the person, or null. Fixed text:
 * the key is never part of it. (An empty key is fine for a pasted address,
 * which may already end in the key.)
 */
export function checkDestination(
	provider: StreamDestinationProvider,
	opts: { key?: string; customUrl?: string },
): string | null {
	const { url, key } = resolveDestination(provider, opts);
	if (!url) return "Enter the server address (it starts with rtmp://).";
	if (!isRtmpAddress(url)) return "The server address starts with rtmp:// (or rtmps://).";
	if (/^(rtmps?|https?):\/\//i.test(key)) return "That is a server address, not a stream key.";
	if (/\s/.test(key)) return "The stream key has a space in it. Copy it again.";
	if (!/^[\x21-\x7e]*$/.test(key) || /["'`\\]/.test(key)) return "The stream key has characters that cannot be in one.";
	if (!key && fixedIngestUrl(provider)) return `Enter the ${provider.label} stream key.`;
	return null;
}

/** The preset's own doubt about a key (advice, not a refusal), or null. Never repeats the key. */
export function streamKeyAdvice(provider: StreamDestinationProvider, key: string): string | null {
	const typed = key.trim();
	if (!typed || !provider.validateKey) return null;
	let said: string | null = null;
	try {
		said = provider.validateKey(typed);
	} catch {
		return null;
	}
	if (typeof said !== "string" || !said) return null;
	// A preset added at run time is not trusted to keep the key out of its words.
	return said.includes(typed) ? "That does not look like this platform's stream key." : said;
}

/** What the platform asks of a stream, as one line, or "" when the preset says nothing. */
export function streamLimitsText(provider: StreamDestinationProvider): string {
	const limits = provider.limits;
	if (!limits) return "";
	const parts: string[] = [];
	if (limits.maxResolution) parts.push(`up to ${limits.maxResolution.replace("x", "×")}`);
	if (limits.maxBitrateKbps) parts.push(`${limits.maxBitrateKbps} kbit/s at most`);
	if (limits.keyframeSeconds) parts.push(`a keyframe every ${limits.keyframeSeconds} s`);
	return parts.join(", ");
}

/** One destination as it is saved. `provider` is absent on a row from before presets, and on a custom one. */
export interface SavedStreamDestination {
	url: string;
	key: string;
	provider?: string;
}

/**
 * A saved destination as it should be read, or null when it has no address.
 * Tolerant: a row with no `provider`, or one that is not an id, is custom and
 * comes back without the field, exactly as it was saved. An id whose preset
 * is not here now is kept (the preset may be added later); it plays by its
 * saved `url` either way. `trim` is for what was just typed.
 */
export function parseSavedDestination(raw: unknown, trim = true): SavedStreamDestination | null {
	if (!raw || typeof raw !== "object") return null;
	const o = raw as Record<string, unknown>;
	const text = (v: unknown) => (typeof v === "string" ? (trim ? v.trim() : v) : "");
	const url = text(o.url);
	if (!url) return null;
	const provider = typeof o.provider === "string" ? o.provider.trim() : "";
	return isStreamDestinationId(provider) && provider !== CUSTOM_STREAM_DESTINATION_ID
		? { url, key: text(o.key), provider }
		: { url, key: text(o.key) };
}

/** What to save for a preset and what was typed: `{ url, key }`, plus the preset's id unless it is custom. */
export function savedDestination(
	provider: StreamDestinationProvider,
	opts: { key?: string; customUrl?: string },
): SavedStreamDestination {
	const resolved = resolveDestination(provider, opts);
	return provider.id === CUSTOM_STREAM_DESTINATION_ID ? resolved : { ...resolved, provider: provider.id };
}
