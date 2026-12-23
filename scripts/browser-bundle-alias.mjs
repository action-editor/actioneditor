/**
 * How esbuild finds two import names when it bundles the app's browser code
 * outside Vite. Three things do that, and all three read this list:
 *
 *   scripts/check-client-bundle.mjs      every "use client" file, for Node-only imports
 *   test/browser/harness.ts              the bundle each browser test loads
 *   scripts/browser-tests-affected.mjs   whether a commit can reach those bundles
 *
 * One list, so they cannot drift apart. They once did: the entry for
 * `@huggingface/hub` was added to the first only, every bundle in the other
 * two then failed on `fs`, and with it every browser test.
 */
import path from "node:path";

/** The `alias` option for an esbuild browser bundle of the repository at `root`. */
export function browserBundleAlias(root) {
	return {
		// `@/…` is the repository's root, as in vite.config.mts.
		"@": root,
		// Its package.json names the browser build in a `browser` map beside an
		// `exports` map, which esbuild then does not apply (Vite, which builds the
		// site, does): without this a bundle that reaches
		// lib/storage/direct-upload.ts reads the package's Node build.
		"@huggingface/hub": path.join(root, "node_modules/@huggingface/hub/dist/browser/index.mjs"),
	};
}
