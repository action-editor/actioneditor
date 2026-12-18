/*
 * Action Editor plugin SDK, version 1.
 *
 * A plugin's page loads this before its own script:
 *
 *     <script src="/sdk/v1.js"></script>
 *     <script src="main.js"></script>
 *
 * It defines `window.actionEditor`. Every call returns a promise and travels
 * over one message line the editor hands this page when it has loaded. A call
 * made before the line arrives waits for it. A call the user has not approved
 * is rejected with an Error whose `code` is "refused".
 *
 * A plain script on purpose: no build step, nothing imported. The types are
 * in v1.d.ts beside this file. The editor's side of each call is the table in
 * packages/actioneditor-editor/services/plugins/call-table.ts; a test fails
 * when a method named here has no row there.
 */
(() => {
	if (window.actionEditor) return;

	let port = null;
	let unsent = [];
	let nextId = 1;
	const waiting = {};
	const commandFns = {};
	const toolFns = {};
	const sendFns = {};
	const renderFns = {};
	let completeFn = null;
	const completeStops = {};
	/** How often the pieces `ai.onComplete`'s function emits are sent, and the most text an answer may be. */
	const AI_EMIT_MS = 30;
	const AI_ANSWER_MAX = 200000;
	const changeFns = [];
	const panelFns = [];
	let panelShown = false;
	let watchingProject = null;
	let gotPort;
	const ready = new Promise((resolve) => {
		gotPort = resolve;
	});

	function post(message) {
		if (port) port.postMessage(message);
		else unsent.push(message);
	}

	/** One call to the editor. Resolves with its result, rejects with an Error that has a `code`. */
	function call(method, params) {
		return new Promise((resolve, reject) => {
			const id = nextId++;
			waiting[id] = { resolve, reject };
			try {
				post({ id, method, params });
			} catch (err) {
				delete waiting[id];
				reject(err);
			}
		});
	}

	function failure(error) {
		const err = new Error(error && typeof error.message === "string" ? error.message : String(error));
		err.code = error && typeof error.code === "string" ? error.code : "failed";
		return err;
	}

	function words(value) {
		if (typeof value === "string") return value;
		if (value instanceof Error) return value.stack || value.message || String(value);
		try {
			const text = JSON.stringify(value);
			return text === undefined ? String(value) : text;
		} catch {
			return String(value);
		}
	}

	function writeLog(level, args) {
		let text = args.map(words).join(" ");
		if (text.length > 2000) text = `${text.slice(0, 2000)}…`;
		call("log", { level, text }).catch(() => {});
		try {
			(console[level] || console.log)(...args);
		} catch {
			/* no console */
		}
	}

	/** The editor asks and waits for an answer: a ping, "run this command", or the AI calling a tool. */
	function answer(message) {
		const req = message.req;
		if (message.event === "ping") {
			port.postMessage({ res: req, result: null });
			return;
		}
		if (message.event === "command") {
			const id = message.params?.id;
			const fn = Object.hasOwn(commandFns, id) ? commandFns[id] : null;
			if (!fn) {
				port.postMessage({ res: req, error: { message: "The plugin has no command with that id." } });
				return;
			}
			Promise.resolve()
				.then(() => {
					return fn();
				})
				.then(
					() => {
						port.postMessage({ res: req, result: null });
					},
					(err) => {
						port.postMessage({ res: req, error: { message: err?.message ? String(err.message) : String(err) } });
					},
				);
			return;
		}
		if (message.event === "tool") {
			const name = message.params?.name;
			const fn = Object.hasOwn(toolFns, name) ? toolFns[name] : null;
			if (!fn) {
				port.postMessage({ res: req, error: { message: "The plugin has no tool with that name." } });
				return;
			}
			Promise.resolve()
				.then(() => {
					return fn(message.params.args || {});
				})
				.then((result) => {
					// Text, or anything JSON can hold: it goes to the AI as data.
					port.postMessage({ res: req, result: result === undefined ? null : result });
				})
				.catch((err) => {
					port.postMessage({ res: req, error: { message: err?.message ? String(err.message) : String(err) } });
				});
			return;
		}
		if (message.event === "export.send") {
			const id = message.params?.id;
			const fn = Object.hasOwn(sendFns, id) ? sendFns[id] : null;
			if (!fn) {
				port.postMessage({ res: req, error: { message: "The plugin has no export destination with that id." } });
				return;
			}
			Promise.resolve()
				.then(() => {
					// A handle for the exported file, with its name, size and type: never the file itself.
					return fn(Object.freeze(Object.assign({}, message.params.file)));
				})
				.then((result) => {
					const ok = Boolean(result) && result.ok === true;
					const error = result && typeof result.error === "string" ? result.error : undefined;
					port.postMessage({ res: req, result: result && typeof result === "object" ? { ok, error } : null });
				})
				.catch((err) => {
					port.postMessage({ res: req, result: { ok: false, error: err?.message ? String(err.message) : String(err) } });
				});
			return;
		}
		if (message.event === "clip.render") {
			const id = message.params?.id;
			const fn = Object.hasOwn(renderFns, id) ? renderFns[id] : null;
			if (!fn) {
				port.postMessage({ res: req, error: { message: "The plugin draws no clip kind with that id." } });
				return;
			}
			Promise.resolve()
				.then(() => {
					const frame = Object.assign({}, message.params);
					frame.data = Object.freeze(Object.assign({}, message.params.data));
					return fn(Object.freeze(frame));
				})
				.then(toBitmap)
				.then((bitmap) => {
					// Moved, not copied: the page cannot draw on it again.
					if (bitmap) port.postMessage({ res: req, result: bitmap }, [bitmap]);
					else port.postMessage({ res: req, result: null });
				})
				.catch((err) => {
					port.postMessage({ res: req, error: { message: err?.message ? String(err.message) : String(err) } });
				});
			return;
		}
		if (message.event === "ai.complete") {
			const fn = completeFn;
			if (!fn) {
				port.postMessage({ res: req, error: { message: "The plugin does not answer AI requests." } });
				return;
			}
			const asked = Object.assign({}, message.params);
			const id = asked.id;
			// Whether this editor takes pieces before the answer. One that does not is sent the answer only.
			const streams = asked.stream === true;
			delete asked.id;
			delete asked.stream;
			// Aborted when the editor says the request was stopped ("ai.abort"): pass it to fetch, or watch it.
			const stop = new AbortController();
			completeStops[id] = stop;
			// Pieces of the answer: sent together at most about 30 times a second, in order, and never
			// after the answer, an error or a stop.
			let open = true;
			let unsentText = "";
			let emitted = "";
			let flushTimer = null;
			const flush = () => {
				if (flushTimer !== null) clearTimeout(flushTimer);
				flushTimer = null;
				const text = unsentText;
				unsentText = "";
				if (text && open && streams && !stop.signal.aborted) port.postMessage({ res: req, part: { text } });
			};
			const emit = (delta) => {
				if (!open || stop.signal.aborted || typeof delta !== "string" || !delta) return;
				// Kept up to the size an answer may be, for a function that emits and returns nothing.
				if (emitted.length <= AI_ANSWER_MAX) emitted += delta;
				if (!streams) return;
				unsentText += delta;
				if (flushTimer === null) flushTimer = setTimeout(flush, AI_EMIT_MS);
			};
			Promise.resolve()
				.then(() => {
					return fn(Object.freeze(asked), stop.signal, emit);
				})
				.then((result) => {
					// The whole answer as text, or { text, usage }. Nothing returned: the pieces emitted, joined.
					let text = typeof result === "string" ? result : result?.text;
					if (text === undefined && emitted) text = emitted;
					if (typeof text !== "string") throw new TypeError("ai.onComplete: answer with text, or with { text }.");
					flush();
					open = false;
					const usage = result && typeof result.usage === "object" && result.usage ? result.usage : undefined;
					port.postMessage({
						res: req,
						result: usage ? { text, usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens } } : { text },
					});
				})
				.catch((err) => {
					open = false;
					port.postMessage({ res: req, error: { message: err?.message ? String(err.message) : String(err) } });
				})
				.then(() => {
					if (flushTimer !== null) clearTimeout(flushTimer);
					delete completeStops[id];
				});
			return;
		}
		port.postMessage({ res: req, error: { message: "This plugin SDK does not know that request." } });
	}

	/** What an `onRender` function drew, as an ImageBitmap: from one, a canvas, ImageData or an image Blob. Nothing draws nothing. */
	function toBitmap(drawn) {
		if (drawn === null || drawn === undefined) return null;
		if (typeof ImageBitmap !== "undefined" && drawn instanceof ImageBitmap) return drawn;
		if (typeof OffscreenCanvas !== "undefined" && drawn instanceof OffscreenCanvas) return drawn.transferToImageBitmap();
		if (
			(typeof HTMLCanvasElement !== "undefined" && drawn instanceof HTMLCanvasElement) ||
			(typeof ImageData !== "undefined" && drawn instanceof ImageData) ||
			(typeof Blob !== "undefined" && drawn instanceof Blob) ||
			(typeof HTMLImageElement !== "undefined" && drawn instanceof HTMLImageElement)
		) {
			return createImageBitmap(drawn);
		}
		throw new TypeError("clips.onRender: draw into a canvas, ImageData or ImageBitmap and return it.");
	}

	/** The headers of a request as a plain object: from one, from a Headers, or from a list of pairs. */
	function plainHeaders(given) {
		const out = {};
		if (!given) return out;
		const add = (name, value) => {
			out[String(name).toLowerCase()] = String(value);
		};
		if (Array.isArray(given)) {
			given.forEach((pair) => {
				add(pair[0], pair[1]);
			});
		} else if (typeof given.forEach === "function") {
			given.forEach((value, name) => {
				add(name, value);
			});
		} else {
			Object.keys(given).forEach((name) => {
				add(name, given[name]);
			});
		}
		return out;
	}

	/** What `fetch` resolves with: a Response, as the page's own fetch would give, made from what the app read. */
	function madeResponse(answer) {
		const empty = answer.status === 204 || answer.status === 205 || answer.status === 304;
		let headers;
		try {
			headers = new Headers(answer.headers);
		} catch {
			headers = new Headers();
			Object.keys(answer.headers || {}).forEach((name) => {
				try {
					headers.set(name, answer.headers[name]);
				} catch {
					/* a header this page cannot hold is left out */
				}
			});
		}
		let res;
		try {
			res = new Response(empty ? null : answer.body, { status: answer.status, statusText: answer.statusText, headers });
		} catch {
			res = new Response(empty ? null : answer.body, { status: answer.status, headers });
		}
		Object.defineProperty(res, "url", { value: answer.url });
		Object.defineProperty(res, "redirected", { value: Boolean(answer.redirected) });
		return res;
	}

	function isPlain(value) {
		const proto = Object.getPrototypeOf(value);
		return proto === Object.prototype || proto === null || Array.isArray(value);
	}

	function onPortMessage(event) {
		const message = event.data;
		if (!message || typeof message !== "object") return;
		if (message.id !== undefined && Object.hasOwn(waiting, message.id)) {
			const wait = waiting[message.id];
			delete waiting[message.id];
			if (message.error !== undefined && message.error !== null) wait.reject(failure(message.error));
			else wait.resolve(message.result);
			return;
		}
		if (typeof message.req === "number") {
			answer(message);
			return;
		}
		if (message.event === "project.change") {
			changeFns.slice().forEach((fn) => {
				try {
					fn();
				} catch (err) {
					writeLog("error", ["project.onChange listener failed:", err]);
				}
			});
			return;
		}
		if (message.event === "ai.abort") {
			const id = message.params?.id;
			if (Object.hasOwn(completeStops, id)) completeStops[id].abort();
			return;
		}
		if (message.event === "panel") {
			panelShown = Boolean(message.params?.shown);
			panelFns.slice().forEach((fn) => {
				try {
					fn(panelShown);
				} catch (err) {
					writeLog("error", ["ui.onPanelChange listener failed:", err]);
				}
			});
		}
	}

	// The line arrives once, from the editor's page, as a port. Nothing else sent to this window is listened to.
	window.addEventListener("message", (event) => {
		if (port || event.source !== window.parent) return;
		if (!event.data || event.data.type !== "init" || !event.ports || !event.ports[0]) return;
		port = event.ports[0];
		port.onmessage = onPortMessage;
		port.postMessage({ ready: 1 });
		const queued = unsent;
		unsent = [];
		queued.forEach((message) => {
			port.postMessage(message);
		});
		gotPort();
	});

	// The editor cannot see this page's console, so what goes wrong here is sent to the plugin's log.
	window.addEventListener("error", (event) => {
		writeLog("error", ["Uncaught:", event.error || event.message]);
	});
	window.addEventListener("unhandledrejection", (event) => {
		writeLog("error", ["Unhandled rejection:", event.reason]);
	});

	const log = (...args) => writeLog("info", args);
	log.info = log;
	log.warn = (...args) => writeLog("warn", args);
	log.error = (...args) => writeLog("error", args);

	window.actionEditor = Object.freeze({
		/** The plugin interface version this script speaks. */
		apiVersion: 1,
		/** Resolves when the line to the editor is open. Calls made earlier wait by themselves. */
		ready,

		/** The app, this plugin, and the permissions the user approved. */
		info: () => {
			return call("info");
		},

		/** A line in this plugin's log (Settings → Plugins, Developer). Also `log.warn` and `log.error`. */
		log,

		ui: Object.freeze({
			/** A short notice in the editor, under the plugin's name. `options.kind`: "info", "success", "warning" or "error". */
			toast: (text, options) => {
				return call("ui.toast", { text: String(text), kind: options?.kind });
			},
			/** Needs the "ui.panel" permission. Show this page in the editor's side panel. It is not loaded again: it is this same page, made visible. */
			showPanel: () => {
				return call("ui.showPanel");
			},
			hidePanel: () => {
				return call("ui.hidePanel");
			},
			/** Call `fn(shown)` when the panel is shown or hidden, by this plugin or by the person closing it. Returns the function that stops it. */
			onPanelChange: (fn) => {
				if (typeof fn !== "function") throw new TypeError("ui.onPanelChange needs a function.");
				panelFns.push(fn);
				return () => {
					const at = panelFns.indexOf(fn);
					if (at >= 0) panelFns.splice(at, 1);
				};
			},
			/** Whether the panel is showing now. */
			panelShown: () => {
				return panelShown;
			},
		}),

		/** Needs the "project.write" permission. */
		editor: Object.freeze({
			/**
			 * Run one of the editor's tools on the open project, such as
			 * `editor.call('editor_add_text', { text: 'Hello' })`. The arguments are
			 * checked and the call is one undo step. Calls run one at a time. A tool
			 * that is not open to plugins is rejected with code "refused". A file in
			 * the project's library goes on the timeline by its id from `media.list`
			 * or `media.add`: `editor.call('editor_add_media', { kind, mediaId })`.
			 */
			call: (tool, args) => {
				return call("editor.call", { tool, args: args === undefined ? {} : args });
			},
		}),

		media: Object.freeze({
			/** Needs "media.read". The files in the open project: a list of { id, name, kind, size, duration, width, height }. */
			list: () => {
				return call("media.list");
			},
			/**
			 * Needs "media.read". One file: { id, name, kind, type, size, blob, handle }.
			 * `blob` is the file itself; show it with `URL.createObjectURL(blob)` as
			 * the `src` of an <img>, <video> or <audio>. `handle` names it when
			 * passing it back to the editor.
			 */
			open: (id) => {
				return call("media.open", { id });
			},
			/**
			 * Needs "media.import". Add a file to the open project:
			 * `media.add({ blob, name: "cover.png" })`, `{ handle, name }` with a
			 * handle from `media.open`, or `{ url, name }` for an address one of
			 * this plugin's "network:" permissions covers (the app fetches it; 2 GB
			 * at most). Resolves with { id, name, kind }.
			 */
			add: (file) => {
				const from = file || {};
				return call("media.add", { name: from.name, blob: from.blob, handle: from.handle, url: from.url });
			},
		}),

		/**
		 * Needs a "network:" permission that covers the address. The request is
		 * made by the app, not by this page: https to a host the manifest names,
		 * or http to a program on this computer ("network:local:<port>") or a
		 * device on the home network ("network:lan:<address>:<port>"). No
		 * cookies; redirects are followed (5 at most) only to addresses the
		 * permissions cover; 30 seconds; an answer of 25 MB at most.
		 *
		 * `init`: { method, headers, body }. `body` is text, an object or array
		 * (sent as JSON), bytes, a Blob, or a file: what `exports.onSend` hands
		 * over or `media.open` resolves with (anything with a `handle`), which
		 * the app sends straight from the disk. `{{secret:name}}` in a header's
		 * value or in a text body is filled in by the app, for the places that
		 * secret's "sendTo" names. Resolves with a Response.
		 */
		fetch: (url, init) => {
			const options = init || {};
			let headers;
			let body;
			try {
				headers = plainHeaders(options.headers);
				const given = options.body;
				const typed = (type) => {
					if (type && !Object.hasOwn(headers, "content-type")) headers["content-type"] = type;
				};
				if (given === undefined || given === null) body = undefined;
				else if (typeof given === "string") body = { text: given };
				else if (given instanceof Blob) body = { blob: given };
				else if (given instanceof ArrayBuffer || ArrayBuffer.isView(given)) body = { blob: new Blob([given]) };
				else if (typeof URLSearchParams !== "undefined" && given instanceof URLSearchParams) {
					body = { text: given.toString() };
					typed("application/x-www-form-urlencoded;charset=UTF-8");
				} else if (typeof given === "object" && typeof given.handle === "string") {
					body = { handle: given.handle };
					typed(typeof given.type === "string" ? given.type : "");
				} else if (typeof given === "object" && isPlain(given)) {
					body = { text: JSON.stringify(given) };
					typed("application/json");
				} else throw new TypeError("fetch's body is text, JSON, bytes, a Blob or a file with a handle.");
			} catch (err) {
				return Promise.reject(err);
			}
			return call("fetch", { url: String(url), method: options.method, headers, body }).then(madeResponse);
		},

		/**
		 * Needs the "secrets" permission. Keys the person types into the app's
		 * own window, for the names under "secrets" in plugin.json. A plugin
		 * never reads one: write `{{secret:name}}` in a `fetch` header or text
		 * body and the app fills it in.
		 */
		secrets: Object.freeze({
			/** Whether a value is saved. */
			has: (name) => {
				return call("secrets.has", { name });
			},
			/** Open the app's window for this key. Resolves with true when one was saved, false when the person closed it. */
			ask: (name) => {
				return call("secrets.ask", { name });
			},
			delete: (name) => {
				return call("secrets.delete", { name });
			},
		}),

		/**
		 * The signed-in account (stage P5). Only on a site's editor where
		 * someone is signed in; elsewhere every call is refused. The site's
		 * owner decides which calls the person confirms each time.
		 */
		account: Object.freeze({
			/**
			 * Run one of the account's tools by name, with its arguments, as the AI
			 * in the editor would. Only some tools, each under its own permission:
			 * "account.credits" for paid cloud jobs (and mcp_job_status to follow
			 * one), "account.post" for social posts, "account.files.read" and
			 * "account.files.write" for the account's files. No argument may name
			 * an address.
			 */
			call: (tool, args) => {
				return call("account.call", { tool: String(tool), args: args === undefined ? {} : args });
			},
			files: Object.freeze({
				/** Needs "account.files.read". The account's files and folders, as folder_browse answers. */
				list: (args) => {
					return call("account.files.list", { args: args === undefined ? {} : args });
				},
				/** Needs "account.files.read". A file by an address `list` gave: `{ name, type, size, blob, handle }`. */
				open: (url) => {
					return call("account.files.open", { url: String(url) });
				},
				/** Needs "account.files.write". Save a file to the account's storage: `{ name, blob }` or `{ name, handle }`. */
				save: (file) => {
					const from = file || {};
					return call("account.files.save", { name: from.name, blob: from.blob, handle: from.handle });
				},
			}),
		}),

		/** Needs the "export.receive" permission. */
		exports: Object.freeze({
			/**
			 * Answer a "Send to…" row of the dialog shown after an export, for an
			 * id under "exportDestinations" in plugin.json. `fn(file)` gets
			 * { handle, name, size, type }; pass `file` as the body of `fetch` and
			 * the app sends the bytes. It answers { ok: true }, or
			 * { ok: false, error } with words for the person.
			 */
			onSend: (id, fn) => {
				if (typeof fn !== "function") return Promise.reject(new TypeError("exports.onSend needs a function."));
				const had = Object.hasOwn(sendFns, id) ? sendFns[id] : null;
				// In place before the editor shows the row: it may be clicked the moment it is there.
				sendFns[id] = fn;
				return call("exports.onSend", { id }).catch((err) => {
					if (had) sendFns[id] = had;
					else delete sendFns[id];
					throw err;
				});
			},
		}),

		/** Needs the "clips.kinds" permission. */
		clips: Object.freeze({
			/**
			 * Draw the clip kind with this id, one of "clipKinds" in plugin.json.
			 * `fn(frame)` gets { id, clipId, data, time, localTime, duration,
			 * width, height, frameWidth, frameHeight, mode } and returns (or
			 * resolves with) a canvas, OffscreenCanvas, ImageData or ImageBitmap
			 * of width × height pixels, or null to draw nothing. Until this is
			 * called, and after the page closes, the kind's clips show as locked
			 * boxes and cannot be exported.
			 */
			onRender: (id, fn) => {
				if (typeof fn !== "function") return Promise.reject(new TypeError("clips.onRender needs a function."));
				const had = Object.hasOwn(renderFns, id) ? renderFns[id] : null;
				// In place before the editor registers the kind: it may ask for a frame at once.
				renderFns[id] = fn;
				return call("clips.onRender", { id }).catch((err) => {
					if (had) renderFns[id] = had;
					else delete renderFns[id];
					throw err;
				});
			},
		}),

		commands: Object.freeze({
			/** A command the user can run. Registering an id again replaces it. */
			register: (id, label, fn) => {
				if (typeof fn !== "function") return Promise.reject(new TypeError("commands.register needs a function."));
				return call("commands.register", { id, label }).then(() => {
					commandFns[id] = fn;
				});
			},
			unregister: (id) => {
				delete commandFns[id];
				return call("commands.unregister", { id });
			},
		}),

		/** Needs the "director.tools" permission. Tools the AI in the editor, and an AI app the person connected, can call. */
		tools: Object.freeze({
			/**
			 * Add a tool: `tools.register("generate_image", "Make a picture from a
			 * description.", { type: "object", properties: { prompt: { type: "string" } },
			 * required: ["prompt"] }, async ({ prompt }) => "Added cat.png")`.
			 * `name` is lower-case letters, digits and "_"; the AI sees it as
			 * `plugin_<short id>_<name>`. `fn(args)` answers with text or anything
			 * JSON can hold, within 60 seconds. At most 8 tools; the description
			 * and schema together 2 KB. Registering a name again replaces it.
			 * Resolves with { name, enabled }: the name the AI calls, and whether
			 * the person has it switched on.
			 */
			register: (name, description, schema, fn) => {
				if (typeof fn !== "function") return Promise.reject(new TypeError("tools.register needs a function."));
				const had = Object.hasOwn(toolFns, name) ? toolFns[name] : null;
				// In place before the editor knows the tool: it may be called the moment it is listed.
				toolFns[name] = fn;
				return call("tools.register", { name, description, schema }).catch((err) => {
					if (had) toolFns[name] = had;
					else delete toolFns[name];
					throw err;
				});
			},
			unregister: (name) => {
				delete toolFns[name];
				return call("tools.unregister", { name });
			},
		}),

		/** Needs the "ai.backend" permission. */
		ai: Object.freeze({
			/**
			 * Answer the AI models under "llmBackends" in plugin.json. `fn(request,
			 * signal, emit)` gets { backend, model, prompt, systemPrompt?, json,
			 * schema?, maxTokens?, temperature?, thinking? } each time the person
			 * asks one of those models something, and returns (or resolves with)
			 * the whole answer: text, or { text, usage: { inputTokens,
			 * outputTokens } }. To stream, call `emit(delta)` with each piece of
			 * text as it is produced; the answer returned is still the whole text
			 * (a function that emitted and returns nothing answers with the pieces
			 * joined). `signal` aborts when the person stops the request; `emit`
			 * does nothing from then on. Until this is called, picking one of the
			 * models answers with an error. Calling it again replaces the function.
			 */
			onComplete: (fn) => {
				if (typeof fn !== "function") return Promise.reject(new TypeError("ai.onComplete needs a function."));
				const had = completeFn;
				// In place before the editor knows: a request may come the moment it does.
				completeFn = fn;
				return call("ai.onComplete").catch((err) => {
					completeFn = had;
					throw err;
				});
			},
		}),

		/** Needs the "llm.local" permission. */
		llm: Object.freeze({
			/**
			 * Ask the AI model that is already running in the app:
			 * `llm.chat([{ role: "user", content: "Three titles for…" }], { maxTokens: 200 })`.
			 * Resolves with { text, model }. Roles are "system", "user" and
			 * "assistant"; the last message is the user's. One call at a time. When
			 * no model is loaded it is rejected ("No local model is running"), and
			 * nothing is downloaded.
			 */
			chat: (messages, options) => {
				return call("llm.chat", { messages, options });
			},
		}),

		/** This plugin's own saved values (5 MB in all). Anything JSON can hold. */
		storage: Object.freeze({
			/** The value, or null when nothing was saved under that name. */
			get: (key) => {
				return call("storage.get", { key });
			},
			set: (key, value) => {
				return call("storage.set", { key, value });
			},
			delete: (key) => {
				return call("storage.delete", { key });
			},
		}),

		/** Needs the "project.read" permission. */
		project: Object.freeze({
			/** The open project: its tracks and clips, as the AI in the editor sees them. */
			state: () => {
				return call("project.state");
			},
			/** What is selected: a list of { type, id, trackId? }. */
			selection: () => {
				return call("project.selection");
			},
			/** Call `fn` after the project changes. Resolves with the function that stops it. */
			onChange: (fn) => {
				if (typeof fn !== "function") return Promise.reject(new TypeError("project.onChange needs a function."));
				if (!watchingProject) {
					watchingProject = call("project.onChange").catch((err) => {
						watchingProject = null;
						throw err;
					});
				}
				return watchingProject.then(() => {
					changeFns.push(fn);
					return () => {
						const at = changeFns.indexOf(fn);
						if (at >= 0) changeFns.splice(at, 1);
					};
				});
			},
		}),
	});
})();
