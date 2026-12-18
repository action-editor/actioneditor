/**
 * Entry point of the SaladCloud vision image. Pins the environment the
 * shared worker modules read (workers/ai-image-video/src/config.mjs is evaluated on
 * import), then starts the server.
 */

process.env.WORKER_IMAGE_FAMILY ||= "vision";
process.env.WORKER_NO_CHROME = "1";
process.env.FLEET_ENABLE_COMFY = "0";
process.env.WORKER_GPU ||= "1";
process.env.VISION_ONNX_CUDA ||= "1";
if (!process.env.WORKER_INSTANCE_ID) {
	process.env.WORKER_INSTANCE_ID = process.env.SALAD_MACHINE_ID
		? `salad-vision-${process.env.SALAD_MACHINE_ID}`
		: "salad-vision-local";
}
// config.mjs prefers SALAD_MACHINE_ID for the instance id; the family prefix
// is what the app's provider and family rules read, so it must win here.
process.env.SALAD_MACHINE_ID = "";

await import("./server.mjs");
