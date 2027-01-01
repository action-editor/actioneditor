import { defineConfig, devices } from "@playwright/test";

/**
 * Browser tests for code that cannot be meaningfully verified in Node.
 *
 * The Node suite (`pnpm test:unit`) stubs canvas, so it can only assert the
 * *structure* of rendering — which operations ran, in what order, against which
 * buffer. It cannot assert pixels, and mask bugs are pixel bugs: an inversion
 * that composites the wrong way still calls all the right methods.
 *
 * These tests run against a real Chromium with real Canvas2D, OffscreenCanvas,
 * Path2D and `ctx.filter`, and assert on actual pixel values.
 *
 * Two projects with distinct jobs, so nothing runs twice for no reason:
 *   - `cpu`    — mask pixel semantics, photo compositing (layer adjustments,
 *                blend modes, retouch write-back), the render audit (9:16
 *                preview size, clip blend modes over a mid-tone plate,
 *                particles in the exported frame), every track type surviving
 *                the still, GIF and MP4 exports and sizes nobody authored at,
 *                graphic type conversion
 *                (whether a converted clip still draws), and background-removal
 *                segmentation via MediaPipe's CPU delegate. Needs no GPU, so it
 *                works as the regression floor on CI runners.
 *   - `webgpu` — GPU preconditions (adapter, compute pass, hardware encode),
 *                and the Director evals on Qwen3.5-4B (`director-4b`, behind
 *                `DIRECTOR_EVAL=1`; it downloads the model). Launched with the
 *                same Chrome flags as the Salad worker, and self-skips when no
 *                adapter exists, so it is meaningful on a GPU box and inert
 *                elsewhere.
 */
export default defineConfig({
	testDir: "test/browser",
	testMatch: /.*\.spec\.ts$/,
	fullyParallel: true,
	forbidOnly: !!process.env.CI,
	retries: process.env.CI ? 1 : 0,
	// Locally, at most 2 workers. Each one opens its own Chromium and rebuilds
	// the spec bundles in its beforeAll, and the default (half the cores) ran a
	// 16 GB Mac out of memory and swap until the watchdog restarted it.
	// `--workers=N` on the command line still overrides this.
	workers: process.env.CI ? undefined : 2,
	reporter: process.env.CI
		? [["github"], ["list"], ["html", { open: "never" }]]
		: [["list"]],
	timeout: 30_000,
	expect: { timeout: 5_000 },

	projects: [
		{
			name: "cpu",
			testMatch: /(a11y|aac-sound|ai-accounts|keys-panel|ai-recipe-jobs|ai-scene-timeline|all-tracks-export|copy-join|delete-and-undo|director-turns|editor-goes-along|editor-modal-in-dialog|export-dialog|export-promises|generate-image-run|generate-image-seed|local-scene|video-prompts|gpu-panel-text|graphic-convert|guest-editor|inspector-graphic|local-cross-file-links|mask-render|merge-table-import|missing-asset-recovery|model-download|motion-graphics|new-project|object-models|onboarding|page-tools|row-preview|graphic-layout|pin-to-track|photo-composite|presenter-framing|preview-export|plugin-clip-kinds|post-from-review|provider-panel|reframe-tool|render-audit|ripple-range|segmentation|slide-card|set-tour|source-preview-vision|speech-off-the-page|still|storage-connections|timeline-keyboard|unsaved-copy|upcoming-review|video-effects|worker-generate)\.spec\.ts$/,
			use: { ...devices["Desktop Chrome"] },
			// Loading MediaPipe's WASM runtime and the .tflite on a cold cache is
			// slower than a Canvas2D assertion, and the threshold sweep segments
			// three times in one test.
			timeout: 90_000,
		},
		{
			name: "webgpu",
			testMatch: /(webgpu-capability|director-4b)\.spec\.ts$/,
			use: {
				...devices["Desktop Chrome"],
				launchOptions: {
					// Mirrors workers/ai-image-video/src/config.mjs chromeArgs() so local runs
					// exercise the same flags the GPU worker uses.
					args: [
						"--use-angle=vulkan",
						"--use-gl=angle",
						"--enable-unsafe-webgpu",
						"--enable-features=Vulkan,VulkanFromANGLE,DefaultANGLEVulkan",
						"--ignore-gpu-blocklist",
						"--enable-gpu-rasterization",
						"--enable-dawn-features=vulkan_enable_f16_on_nvidia",
					],
				},
			},
		},
	],
});
