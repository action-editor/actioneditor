import type { Plugin } from "vite";

/**
 * Keeps the bundler from shipping a second copy of onnxruntime-web's wasm.
 *
 * `onnxruntime-web/webgpu` names its wasm as
 * `new URL("ort-wasm-simd-threaded.asyncify.wasm", import.meta.url)`, which a
 * bundler reads as "emit this file": 23 MB in the browser build. Nothing loads
 * that copy. Every caller points ORT at the pair vendored under
 * public/lib/ort-asyncify (packages/actioneditor-editor/services/browser-ai/
 * ort-asyncify.ts), which scripts/sync-extension-assets.mjs keeps at the
 * installed version.
 *
 * The address is rewritten so it no longer reads as a file to emit. It is
 * ORT's fallback for a caller that set no `wasmPaths`; such a caller now fails
 * on a missing file beside its own script, where before it failed on the
 * same file under a hashed name it never asked for.
 */
export function vendoredWasm(): Plugin {
	const ORT_DIST = /[\\/]onnxruntime-web[\\/]dist[\\/][^\\/]+\.m?js$/;
	const WASM_URL = /new URL\((["'`])([^"'`]+\.wasm)\1\s*,\s*import\.meta\.url\)/g;
	return {
		name: "vendored-wasm",
		enforce: "pre",
		transform(code, id) {
			if (!ORT_DIST.test(id.split("?")[0])) return undefined;
			if (!code.includes("import.meta.url")) return undefined;
			const out = code.replace(WASM_URL, (_whole, quote: string, file: string) => `new URL(${quote}${file}${quote},self.location.href)`);
			return out === code ? undefined : { code: out, map: null };
		},
	};
}
