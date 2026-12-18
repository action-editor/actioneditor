/**
 * Where a box path lives on this machine. A box bakes its models and venvs
 * under /opt; the desktop app runs the same job code
 * with EC_OPT_ROOT set to a folder of its
 * own, so /opt/vision-index/yunet.onnx is <root>/vision-index/yunet.onnx
 * there. Unset (every box), a path is what it says.
 *
 * Read at the moment of use, never at import: the desktop sets the variable
 * after its bundle has loaded this module.
 */
import { join } from "node:path";

export function optRoot() {
	const root = String(process.env.EC_OPT_ROOT ?? "").trim();
	return root || null;
}

/** "/opt/x/y" under EC_OPT_ROOT when it is set; any other path as given. */
export function optPath(path) {
	const root = optRoot();
	const p = String(path);
	if (!root || !p.startsWith("/opt/")) return p;
	return join(root, ...p.slice("/opt/".length).split("/"));
}

/** The environment for the face and matte scripts: their models where optPath puts them. */
export function optScriptEnv() {
	if (!optRoot()) return process.env;
	return {
		...process.env,
		FACE_YUNET_ONNX: process.env.FACE_YUNET_ONNX || optPath("/opt/vision-index/yunet.onnx"),
		FACE_AURAFACE_ONNX: process.env.FACE_AURAFACE_ONNX || optPath("/opt/vision-index/auraface.onnx"),
		FACE_CLIP_ONNX: process.env.FACE_CLIP_ONNX || optPath("/opt/vision-index/clip-vit-b32-vision-q8.onnx"),
		SUBJECT_SEGMENTER: process.env.SUBJECT_SEGMENTER || optPath("/opt/vision-index/selfie_multiclass_256x256.tflite"),
	};
}
