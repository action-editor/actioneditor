/**
 * The handlers for the calls that reach outside the editor: `fetch`,
 * `secrets.has/ask/delete` and `exports.onSend`, and the download behind
 * `media.add({ url })`. Wired into
 * ./handlers.ts.
 *
 * None of these reaches the network or a key from the page. Each asks the
 * app's main process over the bridge (`plugins.fetch`, `plugins.secretAsk`,
 * …), which decides from its own list what this plugin may reach and use.
 * The line (./line.ts) has already checked the grant; that only saves a
 * round trip.
 *
 * A file never crosses a plugin's message line. A body that is a handle, or
 * a large Blob, is handed to the app in pieces over the bridge and streamed
 * from the disk from there; a file fetched for `media.add` comes back the
 * same way.
 */
import type { DesktopPluginFetchFailure, DesktopPluginFetchRequest, DesktopPlugins } from "@/lib/desktop/bridge";
import { PLUGIN_FETCH_LIMITS } from "@/lib/desktop/plugin-fetch";
import { addPluginExportDestination, dropPluginExportDestinations, type PluginExportDestination } from "./export-destinations";
import type { PluginHandlerContext } from "./handlers";
import { PluginCallFailure, type PluginCallHandlers } from "./line";
import type { PluginMediaHandles } from "./media";
import { exportDestinationParam, exportFileFor, exportSendAnswer, fetchParams, PLUGIN_EXPORT_SEND_MS, PLUGIN_FETCH_INLINE_MAX, type PluginSendAnswer, secretNameParam } from "./network";

const OLD_APP = "This version of the Action Editor app cannot do that yet.";

function failure(answer: DesktopPluginFetchFailure): PluginCallFailure {
	return new PluginCallFailure(answer.code, answer.error);
}

function need<K extends keyof DesktopPlugins>(plugins: DesktopPlugins, name: K): NonNullable<DesktopPlugins[K]> {
	const call = plugins[name];
	if (typeof call !== "function") throw new PluginCallFailure("unavailable", OLD_APP);
	return (call as (...args: never[]) => unknown).bind(plugins) as NonNullable<DesktopPlugins[K]>;
}

/** Hand a Blob to the app in pieces. Resolves with the name the app holds it under, for one request. */
async function handOver(ctx: PluginHandlerContext, blob: Blob): Promise<string> {
	const open = need(ctx.plugins, "fileOpen");
	const write = need(ctx.plugins, "fileWrite");
	const close = need(ctx.plugins, "fileClose");
	const opened = await open(ctx.id, { size: blob.size });
	if (!opened.ok) throw failure(opened);
	try {
		for (let offset = 0; offset < blob.size; offset += PLUGIN_FETCH_LIMITS.chunkBytes) {
			// One piece in memory at a time; the Blob itself stays where the editor keeps it.
			const chunk = await blob.slice(offset, offset + PLUGIN_FETCH_LIMITS.chunkBytes).arrayBuffer();
			const wrote = await write(ctx.id, opened.file, chunk);
			if (!wrote.ok) throw failure(wrote);
		}
	} catch (err) {
		await close(ctx.id, opened.file).catch(() => undefined);
		throw err;
	}
	return opened.file;
}

function exact(bytes: Uint8Array): ArrayBuffer {
	const { buffer, byteOffset, byteLength } = bytes;
	if (buffer instanceof ArrayBuffer && byteOffset === 0 && byteLength === buffer.byteLength) return buffer;
	return bytes.slice().buffer as ArrayBuffer;
}

export interface PluginNetworkCalls {
	handlers: PluginCallHandlers;
	/** `media.add({ url })`: the app fetches the file under the plugin's network grants; this puts it together as a Blob. */
	download(url: string): Promise<Blob>;
}

export function makeNetworkCalls(ctx: PluginHandlerContext, shared: { handles: PluginMediaHandles<Blob> }): PluginNetworkCalls {
	/** The `send` functions this frame registered: its rows in the export dialog go when it closes. */
	const sends = new Set<PluginExportDestination["send"]>();
	let closing = false;
	ctx.onClose(() => {
		closing = true;
		dropPluginExportDestinations(ctx.id, sends);
		sends.clear();
	});

	const download = async (url: string): Promise<Blob> => {
		const fetchFile = need(ctx.plugins, "download");
		const read = need(ctx.plugins, "fileRead");
		const close = need(ctx.plugins, "fileClose");
		const got = await fetchFile(ctx.id, { url });
		if (!got.ok) throw failure(got);
		try {
			const parts: ArrayBuffer[] = [];
			for (let offset = 0; offset < got.size; offset += PLUGIN_FETCH_LIMITS.chunkBytes) {
				const piece = await read(ctx.id, got.file, offset, Math.min(PLUGIN_FETCH_LIMITS.chunkBytes, got.size - offset));
				if (!piece.ok) throw failure(piece);
				parts.push(exact(piece.bytes));
			}
			return new Blob(parts, { type: got.type.split(";")[0].trim() });
		} finally {
			await close(ctx.id, got.file).catch(() => undefined);
		}
	};

	const handlers: PluginCallHandlers = {
		// The request is made by the app's main process, which checks the address against what the user approved.
		fetch: async (params) => {
			const { url, method, headers, body } = fetchParams<Blob>(params);
			const send = need(ctx.plugins, "fetch");
			const request: DesktopPluginFetchRequest = { url, method, headers: { ...headers } };
			if (body?.kind === "text") request.body = { kind: "text", text: body.text };
			else if (body) {
				const blob = body.kind === "blob" ? body.blob : shared.handles.take(body.handle);
				if (!(blob.size > 0)) throw new PluginCallFailure("failed", "The body is empty.");
				if (blob.type && request.headers && !("content-type" in request.headers)) request.headers["content-type"] = blob.type;
				request.body = blob.size <= PLUGIN_FETCH_INLINE_MAX ? { kind: "bytes", bytes: await blob.arrayBuffer() } : { kind: "file", file: await handOver(ctx, blob) };
			}
			const answer = await send(ctx.id, request);
			if (!answer.ok) throw failure(answer);
			return {
				status: answer.status,
				statusText: answer.statusText,
				url: answer.url,
				redirected: answer.redirected,
				headers: answer.headers,
				body: exact(answer.body),
			};
		},

		"secrets.has": async (params) => {
			const name = secretNameParam(params, ctx.info()?.secrets ?? []);
			const answer = await need(ctx.plugins, "secretHas")(ctx.id, name);
			if (!answer.ok) throw new PluginCallFailure("failed", answer.error);
			return answer.set;
		},
		// The app opens its own window for the key. The plugin learns only whether one was saved.
		"secrets.ask": async (params) => {
			const name = secretNameParam(params, ctx.info()?.secrets ?? []);
			const answer = await need(ctx.plugins, "secretAsk")(ctx.id, name);
			if (answer.ok) return true;
			if (answer.canceled) return false;
			throw new PluginCallFailure("failed", answer.error);
		},
		"secrets.delete": async (params) => {
			const name = secretNameParam(params, ctx.info()?.secrets ?? []);
			const answer = await need(ctx.plugins, "secretDelete")(ctx.id, name);
			if (!answer.ok) throw new PluginCallFailure("failed", answer.error);
			return null;
		},

		// The plugin's script keeps the function; here the destination gets its row in the export dialog.
		"exports.onSend": (params) => {
			const info = ctx.info();
			const { id, label } = exportDestinationParam(params, info?.contributes?.exportDestinations ?? []);
			const send = async (blob: Blob, filename: string): Promise<PluginSendAnswer> => {
				if (closing) return { ok: false, error: "The plugin is not running." };
				if (!ctx.info()?.grants.includes("export.receive")) return { ok: false, error: 'This plugin does not have the "export.receive" permission.' };
				if (!ctx.request) return { ok: false, error: OLD_APP };
				// A handle, not the file: the plugin passes it to `fetch` as the body and the app sends the bytes.
				const file = exportFileFor(shared.handles.give(blob), blob, filename);
				try {
					return exportSendAnswer(await ctx.request("export.send", { id, file }, PLUGIN_EXPORT_SEND_MS));
				} catch (err) {
					const text = err instanceof Error ? err.message : String(err);
					ctx.log("error", `"${id}" could not send ${file.name}: ${text}`);
					return { ok: false, error: text };
				}
			};
			sends.add(send);
			addPluginExportDestination({ key: `${ctx.id}:${id}`, pluginId: ctx.id, pluginName: info?.name ?? ctx.id, id, label, send });
			return null;
		},
	};

	return { handlers, download };
}
