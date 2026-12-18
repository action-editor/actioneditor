/**
 * Development hooks on `window` for scripts that drive a local editor tab.
 *
 * `scripts/render-graphic-previews.ts --local` opens the guest editor on the
 * dev server under Playwright and needs three things no UI exposes: run a
 * browser tool handler by name, render the open project to a GIF and hand the
 * bytes back (the MCP handler uploads instead, which a guest cannot), and read
 * the project settings. Installed by the guest editor page only, and never
 * when NODE_ENV is production, so the production bundle has no `__openreelDev`.
 */

export interface OpenReelDevHooks {
	/** Run a browser tool handler (`defaultMcpRelayHandlers`) by tool name; `onProgress` sees its progress. */
	runTool: (name: string, args?: Record<string, unknown>, onProgress?: (p: unknown) => void) => Promise<unknown>;
	/** Run a tool the way the AI Director does (runDirectorMcpTool), a guest's routing included. */
	runDirectorTool: (name: string, args?: Record<string, unknown>) => Promise<unknown>;
	/** Render the open project to an animated GIF and return it as base64. */
	renderGif: (opts: {
		startTime: number;
		endTime: number;
		width: number;
		height: number;
		frameRate?: number;
	}) => Promise<string>;
	/** The open project's canvas size and timeline duration. */
	projectInfo: () => Promise<{ width: number; height: number; duration: number }>;
	/** The project store itself, for probes that need the history or the clips. */
	store: () => Promise<unknown>;
	/**
	 * Keep a copy of the open project, engine-owned clips included, and put it
	 * back. A script that inserts, renders and moves on restores the snapshot
	 * rather than undoing, so a render leaves nothing on the undo stacks.
	 */
	snapshot: () => Promise<void>;
	restore: () => Promise<void>;
	/**
	 * Put a still plate on the timeline from 0 to `seconds` as footage, and
	 * return its clip id. Particle kinds attach to the clip under them, so a
	 * preview of one needs this on an otherwise empty project.
	 */
	addHostImage: (seconds: number) => Promise<string | null>;
	/** The face box the motion layer would avoid at `time`, or null. */
	faceBoxAt: (time: number) => Promise<unknown>;
	/** The motion-tracking bridge, to read what a `follow` attached. */
	trackingBridge: () => Promise<unknown>;
	/**
	 * The browser AI model manager module (lib/browser-ai/model-manager.ts),
	 * to read its snapshot (what this tab holds, what other tabs hold, calls
	 * waiting on another tab's copy) and to lease or unload a family in tests.
	 */
	browserAiManager: () => Promise<typeof import("@/lib/browser-ai/model-manager")>;
	/** A guest's local files, their vision rows and the looks-like model, to measure a search by hand. */
	localLooks: () => Promise<{
		sources: typeof import("@/packages/actioneditor-editor/services/local-sources");
		vision: typeof import("@/packages/actioneditor-editor/services/local-vision");
		clip: typeof import("@/packages/actioneditor-editor/services/browser-clip/client");
	}>;
	/** Stage 2's link to the shared AI worker: its state, and a way to end the worker. */
	browserAiSharedWorker: () => Promise<typeof import("@/packages/actioneditor-editor/services/browser-ai/shared-ai-link")>;
	/**
	 * The work list every tab of this browser shares (services/browser-work.ts),
	 * with the work gate, the shared-models task registry and runShared, to put
	 * fake work in it from a probe with several tabs.
	 */
	browserWork: () => Promise<{
		list: typeof import("@/packages/actioneditor-editor/services/browser-work");
		gate: typeof import("@/lib/browser-ai/work-gate");
		host: typeof import("@/lib/browser-ai/shared-models/host");
		run: typeof import("@/lib/browser-ai/shared-models/run");
	}>;
	/** The LLM session helpers and the engine singleton, to lease a model and complete with it. */
	browserLlm: () => Promise<{
		session: typeof import("@/lib/browser-ai/llm-session");
		engine: import("@/lib/llm/engine").BrowserLLMEngine;
	}>;
	/**
	 * The clients of the models one copy per browser serves (lib/browser-ai/
	 * shared-models/), to run their real entry points from a probe with two tabs.
	 */
	browserAiClients: () => Promise<{
		speakers: typeof import("@/packages/actioneditor-editor/services/browser-speakers/client");
		visionIndex: typeof import("@/packages/actioneditor-editor/services/browser-vision-index/client");
		ocr: typeof import("@/app/(workspace)/document/lib/ocr/run-local-ocr");
		chatterbox: typeof import("@/lib/tts/chatterbox-client");
		i2v: typeof import("@/packages/actioneditor-editor/services/browser-i2v/client");
		talkingPortrait: typeof import("@/packages/actioneditor-editor/services/browser-talking-portrait/client");
		gpu: typeof import("@/packages/actioneditor-editor/services/browser-ai/gpu-arbitration");
		lookInspect: typeof import("@/packages/actioneditor-editor/editor/look-inspect-client");
	}>;
}

declare global {
	interface Window {
		__openreelDev?: OpenReelDevHooks;
	}
}

function blobToBase64(blob: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.onerror = () => reject(reader.error ?? new Error("read failed"));
		reader.onload = () => {
			const dataUrl = String(reader.result ?? "");
			resolve(dataUrl.slice(dataUrl.indexOf(",") + 1));
		};
		reader.readAsDataURL(blob);
	});
}

/** Install `window.__openreelDev`; a no-op in production or on the server. */
export async function installEditorDevHooks(): Promise<void> {
	if (process.env.NODE_ENV === "production" || typeof window === "undefined") return;
	if (window.__openreelDev) return;
	// Resolved on every call, not once: a hot reload of a store module under
	// `vite dev` makes a new store instance for the UI, and hooks holding the
	// old one would then edit a project the editor no longer shows.
	const modules = async () => {
		const [{ defaultMcpRelayHandlers }, { useProjectStore }, { useEngineStore }] = await Promise.all([
			import("../services/mcp-relay-handlers"),
			import("../stores/project-store"),
			import("../stores/engine-store"),
		]);
		return { defaultMcpRelayHandlers, useProjectStore, useEngineStore };
	};
	let kept: unknown = null;
	const projectWithEngineClips = async () => {
		const { useProjectStore, useEngineStore } = await modules();
		const { project } = useProjectStore.getState();
		const engines = useEngineStore.getState();
		const title = engines.getTitleEngine();
		const graphics = engines.getGraphicsEngine();
		return {
			...project,
			textClips: title?.getAllTextClips() ?? [],
			shapeClips: graphics?.getAllShapeClips() ?? [],
			svgClips: graphics?.getAllSVGClips() ?? [],
			stickerClips: graphics?.getAllStickerClips() ?? [],
			lottieClips: graphics?.getAllLottieClips() ?? [],
			pluginClips: graphics?.getAllPluginClips() ?? [],
		};
	};
	window.__openreelDev = {
		snapshot: async () => {
			kept = structuredClone(await projectWithEngineClips());
		},
		restore: async () => {
			if (!kept) throw new Error("snapshot() first");
			const { useProjectStore } = await modules();
			useProjectStore.getState().loadProject(structuredClone(kept) as never);
		},
		runTool: async (name, args = {}, onProgress) => {
			const { defaultMcpRelayHandlers } = await modules();
			const handler = defaultMcpRelayHandlers[name];
			if (!handler) throw new Error(`No browser handler for ${name}`);
			return handler(args, (p) => onProgress?.(p));
		},
		browserAiSharedWorker: () => import("@/packages/actioneditor-editor/services/browser-ai/shared-ai-link"),
		browserWork: async () => {
			const [list, gate, host, run] = await Promise.all([
				import("@/packages/actioneditor-editor/services/browser-work"),
				import("@/lib/browser-ai/work-gate"),
				import("@/lib/browser-ai/shared-models/host"),
				import("@/lib/browser-ai/shared-models/run"),
			]);
			return { list, gate, host, run };
		},
		browserLlm: async () => {
			const [session, { BrowserLLMEngine }] = await Promise.all([
				import("@/lib/browser-ai/llm-session"),
				import("@/lib/llm/engine"),
			]);
			return { session, engine: BrowserLLMEngine.getInstance() };
		},
		browserAiClients: async () => {
			const [speakers, visionIndex, ocr, chatterbox, i2v, talkingPortrait, gpu, lookInspect] = await Promise.all([
				import("@/packages/actioneditor-editor/services/browser-speakers/client"),
				import("@/packages/actioneditor-editor/services/browser-vision-index/client"),
				import("@/app/(workspace)/document/lib/ocr/run-local-ocr"),
				import("@/lib/tts/chatterbox-client"),
				import("@/packages/actioneditor-editor/services/browser-i2v/client"),
				import("@/packages/actioneditor-editor/services/browser-talking-portrait/client"),
				import("@/packages/actioneditor-editor/services/browser-ai/gpu-arbitration"),
				import("@/packages/actioneditor-editor/editor/look-inspect-client"),
			]);
			return { speakers, visionIndex, ocr, chatterbox, i2v, talkingPortrait, gpu, lookInspect };
		},
		localLooks: async () => {
			const [sources, vision, clip] = await Promise.all([
				import("@/packages/actioneditor-editor/services/local-sources"),
				import("@/packages/actioneditor-editor/services/local-vision"),
				import("@/packages/actioneditor-editor/services/browser-clip/client"),
			]);
			return { sources, vision, clip };
		},
		browserAiManager: async () => {
			const [manager, { registerDefaultFamilies }] = await Promise.all([
				import("@/lib/browser-ai/model-manager"),
				import("@/lib/browser-ai/families"),
			]);
			await registerDefaultFamilies();
			return manager;
		},
		runDirectorTool: async (name, args = {}) => {
			const { runDirectorMcpTool } = await import("@/lib/ai-director/run-mcp-tool");
			return runDirectorMcpTool(name, args);
		},
		renderGif: async (opts) => {
			const { getExportEngine } = await import("@actioneditor/core");
			const { useProjectStore } = await modules();
			const engine = getExportEngine();
			await engine.initialize();
			const project = useProjectStore.getState().project;
			const generator = engine.exportGif(project, {
				startTime: opts.startTime,
				endTime: opts.endTime,
				width: opts.width,
				height: opts.height,
				frameRate: opts.frameRate ?? 12,
			});
			for (;;) {
				const step = await generator.next();
				if (step.done) {
					const result = step.value;
					if (!result.success || !result.blob) {
						throw new Error(result.error?.message || "GIF export failed");
					}
					return blobToBase64(result.blob);
				}
			}
		},
		store: async () => (await modules()).useProjectStore,
		addHostImage: async (seconds) => {
			const { useProjectStore } = await modules();
			const { addTimelineClip, bumpTimelineDuration, ensureTrack, setTimelineClipTiming } = await import(
				"./motion/editor-clips"
			);
			const { width, height } = useProjectStore.getState().project.settings;
			const canvas = document.createElement("canvas");
			canvas.width = width;
			canvas.height = height;
			const ctx = canvas.getContext("2d");
			if (!ctx) return null;
			const fill = ctx.createLinearGradient(0, 0, 0, height);
			fill.addColorStop(0, "#1e293b");
			fill.addColorStop(1, "#0f172a");
			ctx.fillStyle = fill;
			ctx.fillRect(0, 0, width, height);
			const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
			if (!blob) return null;
			const before = new Set(useProjectStore.getState().project.mediaLibrary.items.map((m) => m.id));
			const imported = await useProjectStore
				.getState()
				.importMedia(new File([blob], "host-plate.png", { type: "image/png" }));
			if (!imported.success) return null;
			const media = useProjectStore.getState().project.mediaLibrary.items.find((m) => !before.has(m.id));
			if (!media) return null;
			const trackId = await ensureTrack("image", 0, seconds);
			if (!trackId) return null;
			const clipId = await addTimelineClip(trackId, media.id, 0);
			if (!clipId) return null;
			setTimelineClipTiming(clipId, 0, seconds);
			bumpTimelineDuration(seconds);
			return clipId;
		},
		faceBoxAt: async (time) => {
			const { faceBoxAt } = await import("./motion/face-box");
			return faceBoxAt(time);
		},
		trackingBridge: async () => {
			const { getMotionTrackingBridge } = await import("../bridges/motion-tracking-bridge");
			return getMotionTrackingBridge();
		},
		projectInfo: async () => {
			const { useProjectStore } = await modules();
			const project = useProjectStore.getState().project;
			return {
				width: project.settings.width,
				height: project.settings.height,
				duration: project.timeline?.duration ?? 0,
			};
		},
	};
}
