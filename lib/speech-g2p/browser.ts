/**
 * Browser entry, bundled by scripts/build-speech-g2p.mjs into
 * public/generated/speech-g2p/speech-g2p.js and imported by the speech
 * worker (public/cfs-web/kokoro-engine.js). Data files sit next to it.
 */
import { createPhonemizer, type G2PIo } from "./index";

export { voiceLanguage, type G2PLanguage } from "./index";

async function gunzipIfNeeded(buf: ArrayBuffer): Promise<ArrayBuffer> {
	const head = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
	// A host may already have decoded it (Content-Encoding: gzip).
	if (head[0] !== 0x1f || head[1] !== 0x8b) return buf;
	const stream = new Blob([buf]).stream().pipeThrough(new DecompressionStream("gzip"));
	return new Response(stream).arrayBuffer();
}

export function createBrowserPhonemizer(dataRoot: string) {
	const root = dataRoot.endsWith("/") ? dataRoot : `${dataRoot}/`;
	const get = async (path: string) => {
		const res = await fetch(root + path);
		if (!res.ok) throw new Error(`Speech dictionary ${path}: HTTP ${res.status}`);
		return res;
	};
	const io: G2PIo = {
		text: async (path) => (await get(path)).text(),
		gzipBytes: async (path) => gunzipIfNeeded(await (await get(path)).arrayBuffer()),
	};
	return createPhonemizer(io);
}
