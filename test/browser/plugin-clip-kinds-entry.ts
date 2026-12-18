/**
 * A desktop plugin's clip kind, end to end in a real browser: the sample
 * plugin (desktop/examples/progress-bar) runs from its own files in a
 * sandboxed frame with the real SDK (public/sdk/v1.js); the editor's end is
 * the real message line and handlers. Nothing of the desktop app is needed:
 * the broker's `request` is the line's, as in services/plugins/broker.ts.
 */
import { getClipKind, type PluginClip } from "@actioneditor/core";
import { parsePluginManifest } from "@/lib/desktop/plugin-manifest";
import { makePluginHandlers, type PluginHandlerContext } from "@/packages/actioneditor-editor/services/plugins/handlers";
import { PluginLine } from "@/packages/actioneditor-editor/services/plugins/line";

declare global {
	interface Window {
		__pluginKinds: {
			start(manifest: unknown, page: string, grants: string[]): Promise<void>;
			kindIds(): string[];
			draw(kindId: string, data: Record<string, unknown>, localTime: number, w: number, h: number, mode: "preview" | "export"): Promise<{ width: number; height: number; filled: number; isBitmap: boolean } | null>;
			stop(): void;
			logs: string[];
		};
	}
}

let cleanups: (() => void)[] = [];
let frame: HTMLIFrameElement | null = null;
let line: PluginLine | null = null;
const logs: string[] = [];

window.__pluginKinds = {
	logs,
	async start(json, page, grants) {
		const parsed = parsePluginManifest(json);
		if (!parsed.ok) throw new Error(parsed.error);
		const manifest = parsed.manifest;
		const info = { ...manifest, grants, enabled: true } as unknown as ReturnType<PluginHandlerContext["info"]>;
		const channel = new MessageChannel();
		const port = channel.port1;
		let resolveReady: () => void = () => {};
		const ready = new Promise<void>((resolve) => {
			resolveReady = resolve;
		});
		const ctx: PluginHandlerContext = {
			id: manifest.id,
			info: () => info,
			bridge: {} as PluginHandlerContext["bridge"],
			plugins: {} as PluginHandlerContext["plugins"],
			commands: () => [],
			setCommands: () => {},
			emit: (event, params) => line?.emit(event, params),
			log: (level, text) => logs.push(`${level}: ${text}`),
			onClose: (cleanup) => cleanups.push(cleanup),
			request: (event, params, timeoutMs) => (line as PluginLine).request(event, params, timeoutMs),
			showPanel: () => {},
			hidePanel: () => {},
		};
		line = new PluginLine({
			grants: () => grants,
			post: (message) => port.postMessage(message),
			ready: resolveReady,
			refused: (text) => text && logs.push(`refused: ${text}`),
			handlers: { ...makePluginHandlers(ctx), log: (params) => void logs.push(`plugin: ${(params as { text?: string }).text}`) },
		});
		port.onmessage = (event) => line?.receive(event.data);
		frame = document.createElement("iframe");
		frame.setAttribute("sandbox", "allow-scripts");
		frame.addEventListener("load", () => frame?.contentWindow?.postMessage({ type: "init" }, "*", [channel.port2]), { once: true });
		frame.src = page;
		document.body.append(frame);
		await ready;
	},
	kindIds() {
		return ["plugin-com-example-progress-bar/progress"].filter((id) => getClipKind(id));
	},
	async draw(kindId, data, localTime, w, h, mode) {
		const kind = getClipKind(kindId);
		if (!kind) throw new Error(`no kind ${kindId}`);
		const clip = { id: "c1", type: "plugin", kind: kindId, v: 1, data, trackId: "g", startTime: 10, duration: 6, transform: {} } as unknown as PluginClip<Record<string, unknown>>;
		const image = await kind.render(clip, 10 + localTime, w, h, { frameWidth: 1920, frameHeight: 1080, mode });
		if (!image) return null;
		const bitmap = image as ImageBitmap;
		const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
		const ctx = canvas.getContext("2d") as OffscreenCanvasRenderingContext2D;
		ctx.drawImage(bitmap, 0, 0);
		// How far along the middle row the fill colour (#ff8800) reaches.
		const row = ctx.getImageData(0, Math.floor(bitmap.height / 2), bitmap.width, 1).data;
		let filled = 0;
		for (let x = 0; x < bitmap.width; x++) {
			const [r, g, b] = [row[x * 4], row[x * 4 + 1], row[x * 4 + 2]];
			if (r > 230 && g > 110 && g < 160 && b < 40) filled = x + 1;
		}
		return { width: bitmap.width, height: bitmap.height, filled, isBitmap: image instanceof ImageBitmap };
	},
	stop() {
		line?.close();
		for (const cleanup of cleanups) cleanup();
		cleanups = [];
		frame?.remove();
	},
};
