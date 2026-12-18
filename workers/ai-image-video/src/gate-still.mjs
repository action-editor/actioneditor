/**
 * The nudity check + first-face similarity before any Storage PUT.
 * The nudity model (Marqo NSFW, nudenet.mjs) finds no faces, so `hasFace`
 * comes from YuNet (vision-index.mjs). A box without the face models, or a
 * detector run that failed, does not reject for no-face, as a box without the
 * nudity model never did.
 * Discarded nudes never get a URL. `opts.strict` is the account's cloud
 * nudity setting (Settings → AI Models): the default policy is the most
 * permissive the cloud runs; strict also drops what the default keeps as nsfw.
 */

import { detectNudenetJpeg, nudenetReady } from "./nudenet.mjs";
import { decideSimilarity, faceStack, scoreImagePair } from "./similarity.mjs";
import { decodeImageBytes } from "./still-image.mjs";
import { detectFacesRun } from "./vision-index.mjs";

/** Whether YuNet finds a face: true / false, or null when it cannot say (no face models, a failed run). */
export async function stillHasFace(bytes, deps = {}) {
	if (!(deps.ready ?? faceStack)()) return null;
	try {
		const frame = await (deps.decode ?? decodeImageBytes)(bytes);
		const run = await (deps.detect ?? detectFacesRun)(frame, frame.width, frame.height);
		return run.ok === true ? run.boxes.length > 0 : null;
	} catch {
		return null;
	}
}

export async function gateGeneratedStill(bytes, opts = {}) {
	const checked = nudenetReady()
		? await detectNudenetJpeg(bytes, undefined, { strict: opts.strict === true })
		: {
				pass: true,
				nsfw: false,
				hasFace: false,
				skipped: "nudenet-missing",
			};
	const requireFace = opts.requireFace !== false;
	const face = checked.pass ? await (opts.hasFace ?? stillHasFace)(bytes) : null;
	const nude = { ...checked, hasFace: face === true };
	if (!nude.pass) {
		return {
			keep: false,
			reason: "nudity",
			nsfw: true,
			face: null,
			body: null,
			hasFace: nude.hasFace === true,
			issues: Array.isArray(nude.issues) ? nude.issues : [],
		};
	}
	if (requireFace && face === false) {
		return {
			keep: false,
			reason: "no-face",
			nsfw: nude.nsfw === true,
			face: null,
			body: null,
			hasFace: false,
		};
	}
	if (!opts.referenceBytes) {
		return {
			keep: true,
			reason: "ok",
			nsfw: nude.nsfw === true,
			face: null,
			body: null,
			hasFace: nude.hasFace === true,
			useAsReference: nude.hasFace === true || !requireFace,
		};
	}
	const scores = await scoreImagePair(bytes, opts.referenceBytes);
	const dec = decideSimilarity({
		face: scores.face,
		body: scores.body,
		minFace: opts.minFace,
		minBody: opts.minBody,
		requireFace,
	});
	return {
		keep: dec.keep,
		reason: dec.reason,
		nsfw: nude.nsfw === true,
		face: dec.face,
		body: dec.body,
		hasFace: nude.hasFace === true,
		useAsReference: false,
	};
}

/**
 * @param {{ bytes: Buffer|Uint8Array, url?: string }[]} images
 */
export async function gateGeneratedBatch(images, opts = {}) {
	let ref = opts.referenceBytes ?? null;
	const kept = [];
	const discarded = [];
	for (const img of images) {
		const g = await gateGeneratedStill(img.bytes, {
			...opts,
			referenceBytes: ref,
		});
		if (!g.keep) {
			const row = { reason: g.reason, face: g.face, body: g.body };
			if (Array.isArray(g.issues) && g.issues.length) row.issues = g.issues;
			if (g.reason !== "nudity" && img.url) row.url = img.url;
			discarded.push(row);
			continue;
		}
		if (!ref && g.useAsReference) ref = img.bytes;
		kept.push({
			bytes: img.bytes,
			url: img.url,
			nsfw: g.nsfw,
			face: g.face,
			body: g.body,
			hasFace: g.hasFace,
		});
	}
	return { kept, discarded };
}
