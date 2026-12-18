/**
 * Register the family adapters with the manager. Imported lazily by
 * BrowserAiBoot so the model code is not in the first bundle; each adapter in
 * turn imports its library only inside `load`.
 */

import { hasFamily, registerFamily } from "../model-manager";

let registered = false;

export async function registerDefaultFamilies(): Promise<void> {
	if (registered) return;
	registered = true;
	const { llmFamily } = await import("./llm");
	if (!hasFamily("llm")) registerFamily(llmFamily);
	const { kokoroFamily, whisperFamily } = await import("./speech");
	if (!hasFamily("kokoro")) registerFamily(kokoroFamily);
	if (!hasFamily("whisper")) registerFamily(whisperFamily);
	const { chatterboxFamily } = await import("./chatterbox");
	if (!hasFamily("chatterbox")) registerFamily(chatterboxFamily);
	const { translateFamily } = await import("./translate");
	if (!hasFamily("translate")) registerFamily(translateFamily);
	const { visionIndexFamilies } = await import("./vision-index");
	for (const spec of visionIndexFamilies) {
		if (!hasFamily(spec.family)) registerFamily(spec);
	}
	const { clipFamily } = await import("./clip");
	if (!hasFamily("clip")) registerFamily(clipFamily);
	const { textEmbedFamily } = await import("./text-embed");
	if (!hasFamily("text-embed")) registerFamily(textEmbedFamily);
	const { vlmFamily } = await import("./vlm");
	if (!hasFamily("vlm")) registerFamily(vlmFamily);
	const { nudenetFamily } = await import("./nudenet");
	if (!hasFamily("nudenet")) registerFamily(nudenetFamily);
	const { speakersFamily } = await import("./speakers");
	if (!hasFamily("speakers")) registerFamily(speakersFamily);
	// txt2img / img2img / i2v / talking-portrait register themselves in tracking
	// mode through the gpu-arbitration wrapper when their clients first load.
}
