/**
 * Types for the Action Editor plugin SDK, version 1 (`/sdk/v1.js`, which a
 * plugin's page loads and which defines `window.actionEditor`).
 *
 * Copy this file beside a plugin's code, or name it in a `/// <reference>`:
 * it declares the global and imports nothing.
 */

declare namespace ActionEditorPlugin {
	/** Why a call was not answered. `refused`: the user has not approved the permission it needs. */
	type ErrorCode = "refused" | "unknown" | "unavailable" | "too_large" | "rate" | "timeout" | "failed";

	/** What a rejected call rejects with. */
	interface CallError extends Error {
		code: ErrorCode;
	}

	/**
	 * A permission that takes no parameter, as "permissions" in plugin.json
	 * lists it. "ui.builtins" lets the manifest hide or replace built-in parts
	 * of the editor ("contributes.hides", "contributes.panel.replaces"); the
	 * prompt words it as a warning, and switching the plugin off puts every
	 * part back. "editor.presets" lets the manifest add data to the editor's
	 * menus ("contributes.captionStyles", "presets", "fonts",
	 * "streamDestinations", "textAnimations", "captionAnimations",
	 * "transitions"); it opens no call, and switching the plugin off takes the
	 * data out. "ai.backend" lets the plugin answer the editor's AI requests
	 * for the models under "contributes.llmBackends": what the person asks, and
	 * the text sent with it, goes to the plugin, so the prompt words it as a
	 * warning.
	 */
	type FixedPermission =
		| "project.read"
		| "project.write"
		| "media.read"
		| "media.import"
		| "export.receive"
		| "director.tools"
		| "ui.panel"
		| "ui.builtins"
		| "editor.presets"
		| "ai.backend"
		| "secrets"
		| "llm.local"
		| "clips.kinds"
		| "account.files.read"
		| "account.files.write"
		| "account.credits"
		| "account.post";

	/** "network:<host>", "network:local:<port>" or "network:lan:<address>:<port>". */
	type NetworkPermission = `network:${string}`;
	type Permission = FixedPermission | NetworkPermission;

	/**
	 * A built-in part of the editor, as plugin.json names it: a side panel
	 * ("panel.history"), a section of the rail ("rail.training") or a tab of
	 * Settings ("settings.shortcuts"). After the dot: a letter, then letters,
	 * digits and "-", 32 at most. An id this editor has no part for is
	 * accepted and does nothing. "settings.plugins" cannot be hidden.
	 */
	type BuiltinPart = `panel.${string}` | `rail.${string}` | `settings.${string}`;

	/** "contributes.panel" in plugin.json. Needs the "ui.panel" permission. */
	interface ManifestPanel {
		label: string;
		/**
		 * Needs the "ui.builtins" permission too. One built-in side panel that
		 * is left out while this panel is open. The editor opens this panel by
		 * itself when the page is ready; closing it brings the built-in one back.
		 */
		replaces?: `panel.${string}`;
	}

	/** The parts of "contributes" in plugin.json that change the editor's own interface. */
	interface ManifestInterface {
		panel?: ManifestPanel;
		/**
		 * Needs the "ui.builtins" permission. Up to 16 built-in parts that are
		 * left out while the plugin is switched on and holds that permission.
		 */
		hides?: BuiltinPart[];
	}

	/**
	 * An easing by name, as the keyframes of a text or caption animation take
	 * it: "linear", or ease + In, Out or InOut + Quad, Cubic, Quart, Quint,
	 * Sine, Expo, Circ, Back, Elastic or Bounce ("easeOutCubic").
	 */
	type EasingName =
		| "linear"
		| `ease${"In" | "Out" | "InOut"}${"Quad" | "Cubic" | "Quart" | "Quint" | "Sine" | "Expo" | "Circ" | "Back" | "Elastic" | "Bounce"}`;

	/** One point of a track: where in the phase (0 to 1, rising), the value there, and the easing from the point before. */
	interface SpecKeyframe {
		at: number;
		value: number;
		easing?: EasingName;
	}

	/**
	 * What a text animation's track can drive. A value outside its range is
	 * brought into it: opacity 0 to 1; offsets -2000 to 2000 pixels; scales 0
	 * to 10; rotation -3600 to 3600 degrees; blur 0 to 100 pixels; skews -89
	 * to 89 degrees. Up to 32 keyframes a track.
	 */
	interface TextAnimationSpecTracks {
		opacity?: SpecKeyframe[];
		offsetX?: SpecKeyframe[];
		offsetY?: SpecKeyframe[];
		scale?: SpecKeyframe[];
		scaleX?: SpecKeyframe[];
		scaleY?: SpecKeyframe[];
		rotation?: SpecKeyframe[];
		blur?: SpecKeyframe[];
		skewX?: SpecKeyframe[];
		skewY?: SpecKeyframe[];
	}

	/** One phase of a text animation: at least one track, and the easing for keyframes that name none. */
	interface TextAnimationSpecPhase {
		easing?: EasingName;
		tracks: TextAnimationSpecTracks;
	}

	/**
	 * "spec" of an entry of "contributes.textAnimations": how one unit of the
	 * text arrives ("in": 0 is not there yet, 1 is in place) and leaves ("out":
	 * 0 is in place, 1 is gone; left out, "in" backwards). 8 KB at most; a
	 * field the editor does not know is refused.
	 */
	interface TextAnimationSpec {
		/** At most 200 characters. */
		description?: string;
		category?: "entrance" | "emphasis" | "exit" | "continuous";
		/** What is animated on its own. Default "character". */
		unit?: "all" | "line" | "word" | "character";
		/** Seconds from one unit to the next, 0 to 2. */
		stagger?: number;
		/** Seconds, 0 to 30. Default 0.5. */
		inDuration?: number;
		/** Seconds, 0 to 30. Default 0.3. */
		outDuration?: number;
		in?: TextAnimationSpecPhase;
		out?: TextAnimationSpecPhase;
	}

	/** What a caption animation's track can drive: opacity 0 to 1, scale 0 to 10, offsets in caption pixels or font sizes. */
	interface CaptionAnimationSpecTracks {
		opacity?: SpecKeyframe[];
		scale?: SpecKeyframe[];
		offsetX?: SpecKeyframe[];
		offsetY?: SpecKeyframe[];
	}

	interface CaptionAnimationSpecPhase {
		/** Seconds, 0.01 to 10. */
		duration: number;
		easing?: EasingName;
		tracks: CaptionAnimationSpecTracks;
		/** For the whole caption's "in" and "out" only: seconds from one word to the next, 0 to 2. */
		stagger?: number;
	}

	/** What a word looks like in one state. "color": "highlight", "upcoming", "upcoming-or-dim" or a hex colour. */
	interface CaptionAnimationSpecWordState {
		opacity?: number;
		scale?: number;
		offsetX?: number;
		offsetY?: number;
		color?: string;
		style?: "normal" | "highlighted" | "hidden" | "active";
	}

	/**
	 * "spec" of an entry of "contributes.captionAnimations": which words are
	 * in the frame, what a word looks like before, while and after it is
	 * spoken, and tracks for a word and for the whole caption. 8 KB at most.
	 */
	interface CaptionAnimationSpec {
		/** At most 200 characters. */
		description?: string;
		/** "started": the caption grows as it is spoken. "active": the word being spoken alone. Default "all". */
		show?: "all" | "started" | "active";
		/** What an offset is counted in. Default "px". */
		offsetUnit?: "px" | "em";
		in?: CaptionAnimationSpecPhase;
		out?: CaptionAnimationSpecPhase;
		word?: { in?: CaptionAnimationSpecPhase; active?: CaptionAnimationSpecPhase; out?: CaptionAnimationSpecPhase };
		states?: { upcoming?: CaptionAnimationSpecWordState; active?: CaptionAnimationSpecWordState; spoken?: CaptionAnimationSpecWordState };
	}

	/**
	 * A number setting's value in place of a number: value * times + plus
	 * ("times" default 1, "plus" default 0, each -100 to 100), pulled into the
	 * range of the field it stands in.
	 */
	interface TransitionSpecNumberRef {
		param: string;
		times?: number;
		plus?: number;
	}

	type TransitionSpecNumber = number | TransitionSpecNumberRef;

	/** A value over a transition: [at, value] pairs, 1 to 32, "at" from 0 to 1 and rising. */
	type TransitionSpecTrack = Array<[at: number, value: TransitionSpecNumber]>;

	/** An edge hides a rectangle; a corner hides behind a 45-degree edge ("bottom-right" shows from the top left). */
	type TransitionSpecEdge = "left" | "right" | "top" | "bottom" | "top-left" | "top-right" | "bottom-left" | "bottom-right";

	/** Draw the layer only while a boolean setting is "is" (default true), or a choice setting is the option "is" names. */
	interface TransitionSpecWhen {
		param: string;
		is?: boolean | string;
	}

	/**
	 * A setting of a transition, drawn in the inspector under "label" (1 to 80
	 * characters). "key" is a lower-case letter, then letters and digits, 32
	 * at most, and not "curve". The user's value is stored on the transition;
	 * a number outside "min" to "max" is pulled in, any other value that does
	 * not fit is the default.
	 */
	type TransitionSpecParam =
		| { key: string; label: string; type: "number"; min: number; max: number; default: number; step?: number; unit?: string }
		| { key: string; label: string; type: "choice"; options: Array<{ value: string; label: string }>; default: string }
		| { key: string; label: string; type: "boolean"; default: boolean }
		| { key: string; label: string; type: "color"; default: string };

	/** When a layer is drawn: while from <= progress < to. Without "to", through to the end. */
	interface TransitionSpecShow {
		from?: number;
		to?: number;
	}

	/** One of the two clips' frames. "x" and "y" are shares of the frame, -2 to 2; "scale" is 0 to 10 about "origin". */
	interface TransitionSpecFrameLayer {
		source: "outgoing" | "incoming";
		show?: TransitionSpecShow;
		when?: TransitionSpecWhen;
		opacity?: TransitionSpecTrack;
		x?: TransitionSpecTrack;
		y?: TransitionSpecTrack;
		scale?: TransitionSpecTrack;
		origin?: { x: TransitionSpecNumber; y: TransitionSpecNumber };
		/**
		 * The frame with "inset" of it hidden (0 to 1), measured from "edge": an
		 * edge, a corner, or a choice setting whose options are all edges or
		 * corners. "feather" is the width of the soft band at the cut, as a
		 * share of the distance the edge travels, 0 (hard, the default) to 1.
		 */
		clip?: { edge: TransitionSpecEdge | { param: string }; inset: TransitionSpecTrack; feather?: TransitionSpecNumber };
	}

	/** A flat colour over the whole frame: "black", "white", "#rgb", "#rrggbb" or a colour setting. */
	interface TransitionSpecColorLayer {
		source: "color";
		color: string | { param: string };
		show?: TransitionSpecShow;
		when?: TransitionSpecWhen;
		opacity?: TransitionSpecTrack;
	}

	/**
	 * "spec" of an entry of "contributes.transitions": 1 to 8 layers, drawn
	 * first to last, over the transition's progress. 8 KB at most.
	 */
	interface TransitionSpec {
		layers: Array<TransitionSpecFrameLayer | TransitionSpecColorLayer>;
		/** Settings the inspector offers, 8 at most. */
		params?: TransitionSpecParam[];
		/** A curve name, or a choice setting whose options are all curve names. */
		easing?: "linear" | "ease" | "ease-in" | "ease-out" | "ease-in-out" | { param: string };
		/** Seconds, 0.1 to 10. Default 1. */
		defaultDuration?: number;
		category?: "basic" | "motion" | "blur" | "creative";
		/** At most 120 characters. */
		description?: string;
	}

	/** An entry of "contributes.streamDestinations": where a livestream can be sent. Data only. */
	interface ManifestStreamDestination {
		name: string;
		label: string;
		ingest: {
			/** rtmp:// or rtmps:// and a host; empty when the person pastes the address. */
			url: string;
			protocol: "rtmp" | "rtmps";
			/** Must be true for "rtmps". */
			requiresTls: boolean;
		};
		keyHelp: {
			label: string;
			/** An https page, or empty. */
			whereToFindUrl: string;
			placeholder: string;
		};
		limits?: { maxBitrateKbps?: number; maxResolution?: string; keyframeSeconds?: number };
	}

	/**
	 * The parts of "contributes" in plugin.json that are data for the editor's
	 * menus. All need the "editor.presets" permission. Every "name" is a
	 * lower-case letter, then lower-case letters, digits and "-", 32 at most;
	 * the id a project keeps is "plugin-<the plugin's id, dots as dashes>/<name>".
	 * They are in the menus while the plugin is switched on and holds the
	 * permission, and none of the plugin's code runs when one is used.
	 */
	interface ManifestData {
		/** Up to 16. "style" is a caption style, copied into a caption when the look is applied. */
		captionStyles?: Array<{ name: string; label: string; style: Record<string, unknown> }>;
		/** Up to 16. */
		textAnimations?: Array<{ name: string; label: string; spec: TextAnimationSpec }>;
		/** Up to 16. */
		captionAnimations?: Array<{ name: string; label: string; spec: CaptionAnimationSpec }>;
		/** Up to 16. */
		transitions?: Array<{ name: string; label: string; spec: TransitionSpec }>;
		/** Up to 16. "src" is the https address of the font's file. */
		fonts?: Array<{ family: string; src: string }>;
		/**
		 * A preset pack without its packVersion, id, name, author and version:
		 * a list of presets for each family ("filterLooks", "motionPresets",
		 * "particlePresets", "svgAnimations", "pipPresets", "exportPresets",
		 * "luts", "stickers", "sounds").
		 */
		presets?: Record<string, Array<Record<string, unknown>>>;
		/** Up to 8. */
		streamDestinations?: ManifestStreamDestination[];
	}

	/** One model of an AI backend, as the model picker lists it. */
	interface ManifestLLMModel {
		/** What `ai.onComplete` is handed as "model": lower-case letters, digits, ".", "-" and "_", 40 at most. */
		id: string;
		/** One line, 60 characters at most. */
		label: string;
		/** The model's context window in tokens, 256 to 4,000,000, when known. */
		contextTokens?: number;
	}

	/**
	 * The part of "contributes" in plugin.json that offers AI models. Needs
	 * the "ai.backend" permission, and a page that calls `ai.onComplete`.
	 */
	interface ManifestAi {
		/**
		 * Up to 2 backends of up to 8 models each. "name" is a lower-case
		 * letter, then lower-case letters, digits and "-", 32 at most; the
		 * backend's id is "plugin-<the plugin's id, dots as dashes>/<name>".
		 * "label" (60 characters at most) is the heading its models are listed
		 * under. A model is used only when the person picks it.
		 */
		llmBackends?: Array<{ name: string; label: string; models: ManifestLLMModel[] }>;
	}

	/** What `ai.onComplete`'s function is handed: one question for one of the plugin's models. */
	interface AiRequest {
		/** The backend's "name" in plugin.json, and the "id" of the model the person picked. */
		readonly backend: string;
		readonly model: string;
		readonly prompt: string;
		readonly systemPrompt?: string;
		/** The answer must be JSON. The prompt already says so. */
		readonly json: boolean;
		/** A JSON Schema the answer must satisfy, when there is one. The prompt already carries it. */
		readonly schema?: Record<string, unknown>;
		readonly maxTokens?: number;
		readonly temperature?: number;
		/** True when a thinking model may reason first. Absent: answer directly. */
		readonly thinking?: boolean;
	}

	/** What `ai.onComplete`'s function answers with: the whole answer, 200,000 characters at most. */
	interface AiResult {
		text: string;
		usage?: { inputTokens?: number; outputTokens?: number };
	}

	/**
	 * The third thing `ai.onComplete`'s function is handed: call it with each
	 * piece of the answer as it is produced. Anything but non-empty text is
	 * ignored, and so is a call after the function has answered, thrown or
	 * been stopped.
	 */
	type AiEmit = (delta: string) => void;

	interface Info {
		apiVersion: number;
		app: { name: string; version: string; platform: string };
		plugin: { id: string; name: string; version: string };
		/** What the user approved. It can be less than the manifest asks for. */
		permissions: string[];
	}

	interface StateClip {
		id: string;
		/** "media", "text", "svg", "shape", "sticker", "lottie", "scene3d", "object3d" or "caption". */
		kind: string;
		/** Seconds from the start of the project. */
		start: number;
		duration: number;
		text?: string;
		mergeKey?: string | null;
	}

	interface StateTrack {
		id: string;
		type: string;
		/** 0 is the front. */
		index: number;
		hidden: boolean;
		clips: StateClip[];
	}

	/** The open project as the AI in the editor sees it (`editor_state`). More fields than are listed here. */
	interface ProjectState {
		tracks: StateTrack[];
		duration: number;
		[key: string]: unknown;
	}

	interface SelectionItem {
		type: string;
		id: string;
		trackId?: string;
	}

	/** One file in the open project (`media.list`). */
	interface MediaEntry {
		id: string;
		name: string;
		/** "video", "audio", "image" or "model". */
		kind: string;
		/** Bytes; 0 when the project does not say. */
		size: number;
		/** Seconds; 0 for a picture. */
		duration: number;
		width: number;
		height: number;
	}

	/** One file, opened (`media.open`). */
	interface MediaFile {
		id: string;
		name: string;
		kind: string;
		/** The Blob's type, such as "video/mp4". It can be empty. */
		type: string;
		size: number;
		/** The file itself. `URL.createObjectURL(blob)` gives an address for an <img>, <video> or <audio> in this page. */
		blob: Blob;
		/** Names this file when passing it back to the editor. Good until this page is reloaded. */
		handle: string;
	}

	/** What `media.add` takes: a name ending in the kind of file (png, jpg, jpeg, webp, gif, mp4, m4v, mov, webm, mp3, wav, m4a, aac, ogg, flac), and the file as one of a Blob or a handle. */
	type MediaToAdd = { name: string; blob: Blob } | { name: string; handle: string } | { name: string; url: string };

	/** A file the app holds, named by a handle: what `exports.onSend` hands over, and what `media.open` resolves with. */
	interface FileHandle {
		handle: string;
		name?: string;
		size?: number;
		type?: string;
	}

	/** The exported file a "Send to…" row hands a plugin. Pass it as the body of `fetch`. */
	interface ExportFile {
		/** Names the file. Good until this page is reloaded. */
		handle: string;
		name: string;
		/** Bytes. */
		size: number;
		/** Such as "video/mp4". */
		type: string;
	}

	/** What an `exports.onSend` function answers. `error` is shown to the person. */
	type SendResult = { ok: true } | { ok: false; error?: string };

	interface FetchInit {
		/** GET (the default), HEAD, POST, PUT, PATCH, DELETE or OPTIONS. */
		method?: string;
		/** `Host`, `Cookie`, `Origin`, `Referer`, `Content-Length` and the like cannot be set. `{{secret:name}}` in a value is filled in by the app. */
		headers?: Record<string, string> | Headers | [string, string][];
		/**
		 * Text; an object or array, sent as JSON; bytes; a Blob; or a file with a
		 * handle, which the app sends from the disk. `{{secret:name}}` is filled
		 * in for text and JSON only.
		 */
		body?: string | Blob | ArrayBuffer | ArrayBufferView | URLSearchParams | FileHandle | Record<string, unknown> | unknown[] | null;
	}

	/** The arguments of a tool the AI can call: a JSON Schema object with named fields. No "$ref". */
	interface ToolSchema {
		type: "object";
		properties?: Record<string, { type?: string | string[]; description?: string; enum?: unknown[]; [key: string]: unknown }>;
		required?: string[];
		additionalProperties?: boolean;
	}

	/** What a clip kind's `onRender` function is handed: one frame to draw. */
	interface ClipFrame {
		/** The kind's id, as "clipKinds" in plugin.json has it. */
		id: string;
		clipId: string;
		/** The clip's settings, keyed as the kind's "fields" are. */
		data: Readonly<Record<string, unknown>>;
		/** Seconds from the start of the project, and from the start of the clip. */
		time: number;
		localTime: number;
		/** The clip's length in seconds. */
		duration: number;
		/** The picture to draw, in pixels. */
		width: number;
		height: number;
		/** The whole video frame, in pixels, for sizing text or strokes to it. */
		frameWidth: number;
		frameHeight: number;
		/** "preview" in the editor, "export" when a video or a still is made. */
		mode: "preview" | "export";
	}

	/** What an `onRender` function may return. Null draws nothing this frame. */
	type ClipDrawing = OffscreenCanvas | HTMLCanvasElement | ImageData | ImageBitmap | null;

	/** One message of `llm.chat`. */
	interface ChatMessage {
		role: "system" | "user" | "assistant";
		content: string;
	}

	interface Log {
		(...args: unknown[]): void;
		info(...args: unknown[]): void;
		warn(...args: unknown[]): void;
		error(...args: unknown[]): void;
	}

	interface Api {
		readonly apiVersion: 1;
		/** Resolves when the line to the editor is open. Calls made earlier wait by themselves. */
		readonly ready: Promise<void>;
		info(): Promise<Info>;
		/** A line in this plugin's log, which the Plugins tab shows. */
		readonly log: Log;
		readonly ui: {
			/** A short notice in the editor, under the plugin's name. */
			toast(text: string, options?: { kind?: "info" | "success" | "warning" | "error" }): Promise<void>;
			/**
			 * Needs the "ui.panel" permission. Show this page in the editor's side panel. The page is not loaded again.
			 * A panel with "replaces" in plugin.json (and the "ui.builtins" permission) stands in for that built-in panel while it is shown.
			 */
			showPanel(): Promise<void>;
			hidePanel(): Promise<void>;
			/** Call `fn(shown)` when the panel is shown or hidden, by this plugin or by the person closing it. Returns the function that stops it. */
			onPanelChange(fn: (shown: boolean) => void): () => void;
			/** Whether the panel is showing now. */
			panelShown(): boolean;
		};
		/** Needs the "project.write" permission. */
		readonly editor: {
			/**
			 * Run one of the editor's tools on the open project. The arguments are
			 * checked against the tool and the call is one undo step. Calls run one
			 * at a time. Open to plugins: editor_state, editor_get_clip,
			 * editor_add_text, editor_add_shape, editor_add_svg, editor_add_captions,
			 * editor_add_marker, editor_add_track, template_component_insert,
			 * editor_add_media (only as `{ kind, mediaId }` with an id from
			 * `media.list` or `media.add`, plus start, duration, trimStart, trackId,
			 * x, y, scale, opacity, fit, fadeIn, fadeOut; never `src`),
			 * editor_set_text, editor_animate_text, editor_edit_clip,
			 * editor_edit_track, editor_set_props, editor_set_keyframes,
			 * editor_set_motion, editor_set_motion_path, editor_set_transition,
			 * editor_set_speed, editor_set_crop, editor_set_mask, editor_set_audio,
			 * editor_set_effects, editor_set_look, editor_captions_io,
			 * editor_set_project. Any other tool, and an argument that names an
			 * address, is rejected with code "refused".
			 */
			call<T = Record<string, unknown>>(tool: string, args?: Record<string, unknown>): Promise<T>;
		};
		readonly media: {
			/** Needs "media.read". The files in the open project. */
			list(): Promise<MediaEntry[]>;
			/** Needs "media.read". */
			open(id: string): Promise<MediaFile>;
			/** Needs "media.import". Adds the file to the open project's media. */
			add(file: MediaToAdd): Promise<{ id: string; name: string; kind: string }>;
		};
		/**
		 * The signed-in account. Only in a site's editor where someone is signed
		 * in; elsewhere every call is rejected with code "refused". The site's
		 * owner decides which calls the person confirms each time; one they
		 * decline is rejected with code "refused".
		 */
		readonly account: {
			/**
			 * One of the account's tools, by name: "account.credits" for paid cloud
			 * jobs (and mcp_job_status), "account.post" for social posts,
			 * "account.files.read" and "account.files.write" for files. A tool
			 * named editor_* needs "project.write" too. No argument may name an
			 * address.
			 */
			call(tool: string, args?: Record<string, unknown>): Promise<unknown>;
			readonly files: {
				/** Needs "account.files.read". As folder_browse answers. */
				list(args?: Record<string, unknown>): Promise<unknown>;
				/** Needs "account.files.read". A file by an address a list gave. */
				open(url: string): Promise<{ name: string; type: string; size: number; blob: Blob; handle: string }>;
				/** Needs "account.files.write". Saves the file to the account's storage. */
				save(file: { name: string; blob?: Blob; handle?: string }): Promise<{ url: string; mediaId: string | null }>;
			};
		};
		/**
		 * Needs a "network:" permission that covers the address. The app makes
		 * the request: https to a host the manifest names, or http to
		 * "network:local:<port>" or "network:lan:<address>:<port>". No cookies,
		 * 5 redirects at most (each to an address the permissions cover), 30
		 * seconds, an answer of 25 MB at most. Rejected with code "refused" for
		 * an address the person has not approved.
		 */
		fetch(url: string, init?: FetchInit): Promise<Response>;
		/** Needs the "secrets" permission. There is no call that reads a key: write `{{secret:name}}` in a `fetch` header or text body. */
		readonly secrets: {
			has(name: string): Promise<boolean>;
			/** Opens the app's own window for the key. True when one was saved, false when the person closed it. */
			ask(name: string): Promise<boolean>;
			delete(name: string): Promise<void>;
		};
		/** Needs the "export.receive" permission. */
		readonly exports: {
			/** Answer a "Send to…" row of the export dialog, for an id under "exportDestinations" in plugin.json. */
			onSend(id: string, fn: (file: ExportFile) => SendResult | Promise<SendResult>): Promise<void>;
		};
		/** Needs the "clips.kinds" permission. */
		readonly clips: {
			/**
			 * Draw the clip kind with this id, one of "clipKinds" in plugin.json.
			 * From then on the kind is offered in the Graphics panel, and the
			 * editor places, times, saves and undoes its clips and builds their
			 * settings from "fields"; `fn` draws each frame at `width` × `height`
			 * within 3 seconds in the editor and 20 seconds in an export. Until
			 * this is called, and while the plugin is off, its clips show as
			 * locked boxes and export refuses them.
			 */
			onRender(id: string, fn: (frame: ClipFrame) => ClipDrawing | Promise<ClipDrawing>): Promise<void>;
		};
		/** Needs the "ai.backend" permission. */
		readonly ai: {
			/**
			 * Answer the AI models under "llmBackends" in plugin.json. `fn` is
			 * called each time the person asks one of those models something,
			 * and returns the whole answer within 5 minutes: text, or
			 * `{ text, usage }`. The question is 400,000 characters at most and
			 * the answer 200,000; pictures are never sent. `signal` aborts when
			 * the person stops the request. To stream, call `emit(delta)` with
			 * each piece of text as it is produced, and still return the whole
			 * answer (return nothing and the answer is the pieces joined).
			 * Pieces are sent on about 30 times a second, count toward the
			 * 200,000 characters, and do nothing once the request has ended. Until
			 * this is called, a request for one of the models fails with a
			 * sentence saying the plugin is not answering. Calling it again
			 * replaces the function.
			 */
			onComplete(fn: (request: AiRequest, signal: AbortSignal, emit: AiEmit) => string | AiResult | void | Promise<string | AiResult | void>): Promise<void>;
		};
		readonly commands: {
			/** A command the user can run from the Plugins tab. At most 32; registering an id again replaces it. */
			register(id: string, label: string, fn: () => void | Promise<void>): Promise<void>;
			unregister(id: string): Promise<void>;
		};
		/** Needs the "director.tools" permission. */
		readonly tools: {
			/**
			 * Add a tool the AI in the editor, and an AI app the person connected
			 * to the editor, can call. `name` is 1 to 32 lower-case letters, digits
			 * or "_", starting with a letter; the AI sees `plugin_<short id>_<name>`.
			 * `description` says what it does (the AI chooses by it). `schema`
			 * describes the arguments; left out, the tool takes none. `fn` gets the
			 * arguments and answers with text or anything JSON can hold, within 60
			 * seconds; the answer is shown to the AI as data from this plugin, cut
			 * at 16,000 characters. At most 8 tools per plugin, 2 KB of description
			 * and schema each, 32 plugin tools in the app. Registering a name again
			 * replaces it. The person can switch each tool off in Settings →
			 * Plugins: `enabled` says whether it is on now.
			 */
			register(
				name: string,
				description: string,
				schema: ToolSchema | null | undefined,
				fn: (args: Record<string, unknown>) => unknown | Promise<unknown>,
			): Promise<{ name: string; enabled: boolean }>;
			unregister(name: string): Promise<void>;
		};
		/** Needs the "llm.local" permission. */
		readonly llm: {
			/**
			 * Ask the AI model already running in the app. At most 32 messages and
			 * 24,000 characters in all; the last message is the user's. One call at
			 * a time per plugin, stopped after 120 seconds. `maxTokens` is 512
			 * unless given, 1024 at most. Rejected with "No local model is
			 * running…" when none is loaded: nothing is downloaded or started.
			 */
			chat(messages: ChatMessage[], options?: { maxTokens?: number; temperature?: number }): Promise<{ text: string; model: string }>;
		};
		/** This plugin's own saved values, 5 MB in all. Anything JSON can hold. */
		readonly storage: {
			/** The value, or null when nothing was saved under that name. */
			get<T = unknown>(key: string): Promise<T | null>;
			set(key: string, value: unknown): Promise<void>;
			delete(key: string): Promise<void>;
		};
		/** Needs the "project.read" permission. */
		readonly project: {
			state(): Promise<ProjectState>;
			selection(): Promise<SelectionItem[]>;
			/** Call `fn` after the project changes. Resolves with the function that stops it. */
			onChange(fn: () => void): Promise<() => void>;
		};
	}
}

declare const actionEditor: ActionEditorPlugin.Api;

interface Window {
	actionEditor: ActionEditorPlugin.Api;
}
