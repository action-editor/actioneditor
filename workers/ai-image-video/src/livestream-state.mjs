/**
 * livestream-state.mjs — off | playlist | live on this container.
 *
 * Independent of gpuMode (chrome | comfy | llm | idle). Playlist copy ingest is CPU
 * and may run beside Chrome XOR Comfy. Live compositor holds Chrome + GPU.
 */

import { existsSync } from "node:fs";

/** @typedef {"off" | "playlist" | "live"} LivestreamMode */

/** @type {LivestreamMode} */
let mode = "off";
let speakRendering = 0;
let liveUserId = null;

export function getLivestreamMode() {
	return mode;
}

/** @param {LivestreamMode} next */
export function setLivestreamMode(next) {
	mode = next;
	if (next === "off") liveUserId = null;
}

export function getLiveUserId() {
	return liveUserId;
}

export function setLiveUserId(userId) {
	liveUserId = userId || null;
}

export function beginSpeakRender() {
	speakRendering += 1;
}

export function endSpeakRender() {
	speakRendering = Math.max(0, speakRendering - 1);
}

export function speakRenderInFlight() {
	return speakRendering > 0;
}

/** True when mediaMTX was baked (INCLUDE_STREAM=1) or explicitly enabled. */
export function livestreamBinariesPresent() {
	return existsSync("/opt/mediamtx/mediamtx");
}
