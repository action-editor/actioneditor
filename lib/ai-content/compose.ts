import { parseGeneratedSaveTo } from "@/lib/storage/generated-save-to";
import { dispatchBrowserJob } from "@/lib/mcp/relay";
import { McpToolError, type SupabaseService } from "@/lib/mcp/types";
import { LANDS_ON_CLIP_ARG } from "@/lib/mcp/workflow";
import {
	assertComposePrompt,
	composePromptWithRefs,
	composeUrlFromResult,
	parseComposeImageUrls,
	runningComposeHandle,
	probeComposeImageSize,
	snapComposeSize,
	splitGeneratePrompt,
	keepSceneComposeFields,
	classifyComposePoseRisk,
	composePoseDeferMessage,
	isComposePoseDeferral,
	shouldDeferComposeForPose,
	shouldSkipComposeBodyLock,
} from "../image/compose";
import { readComposeImage } from "../image/compose-read";
import { shapeFromDimensions } from "../image/gen";
import { seedFrom } from "../image/seed";
import { recordGeneratePrompt } from "../image/generate-history";

export type ComposeStillJob =
	| { status: "running"; jobId: string; url: null }
	| { status: "done"; jobId?: string; url: string | null };

export function composeHttpStatus(err: unknown): number {
	if (err instanceof McpToolError) return err.status;
	return 400;
}

/** Queue a klein compose on the cloud worker. */
export async function startComposeStill(opts: {
	supabase: SupabaseService;
	userId: string;
	prompt: unknown;
	images: unknown;
	width?: unknown;
	height?: unknown;
	/** Same-pose look/recolor. Draws at Picture 1's native size. */
	holdPhysique?: boolean;
	/** Generate Image → From images. Keep pose, body, and room. */
	keepScene?: boolean;
	/** Chosen frame. The edit stays the photo’s pixels; this is the shape added after. */
	targetWidth?: unknown;
	targetHeight?: unknown;
	/** Save a PNG with the background removed. */
	removeBackground?: boolean;
	/** Use Picture 1's pixel size instead of a chosen ratio. */
	matchSource?: boolean;
	/** Empty photo that is the canvas. Source photos are `images`. */
	backgroundImage?: unknown;
	/** The panel's "Save to" pick; the job files the result there (lib/storage/generated-save-to.ts). */
	saveTo?: unknown;
	/** The seed to draw with; blank for a new random one. */
	seed?: unknown;
	/** Made for a clip of the open edit, which gets it by itself (lib/mcp/workflow.ts LANDS_ON_CLIP_ARG). */
	landsOnClip?: boolean;
}): Promise<ComposeStillJob> {
	const seed = seedFrom(opts.seed);
	const saveTo = parseGeneratedSaveTo(opts.saveTo);
	const backgroundUrls = parseComposeImageUrls(
		opts.backgroundImage ? [opts.backgroundImage] : [],
	);
	const backgroundImage = backgroundUrls[0] ?? "";
	const images = parseComposeImageUrls(opts.images).filter(
		(url) => url !== backgroundImage,
	);
	if (images.length < 1) {
		throw new Error(
			backgroundImage
				? "Add at least one photo to pull onto the background."
				: "Pick at least one reference image.",
		);
	}
	const userPrompt = assertComposePrompt(String(opts.prompt ?? ""));
	const keepScene = opts.keepScene === true;
	const poseRisk = classifyComposePoseRisk(userPrompt);
	if (shouldDeferComposeForPose(poseRisk) && !keepScene) {
		throw new Error(composePoseDeferMessage(poseRisk));
	}
	const skipBodyLock = keepScene || shouldSkipComposeBodyLock(userPrompt);
	const prompt = composePromptWithRefs(userPrompt, images.length, {
		skipBodyLock,
		keepScene,
	});
	let width = opts.width;
	let height = opts.height;
	if (opts.holdPhysique && !keepScene) {
		const probed = await probeComposeImageSize(images[0] ?? "", readComposeImage);
		if (!probed) throw new Error("Could not read Picture 1 size.");
		width = probed.width;
		height = probed.height;
	}
	const size = keepScene ? null : snapComposeSize(width, height);
	await recordGeneratePrompt({
		supabase: opts.supabase,
		userId: opts.userId,
		prompt: userPrompt,
		shape: shapeFromDimensions(size?.width ?? 0, size?.height ?? 0),
		count: 1,
	});
	const split = splitGeneratePrompt(userPrompt);
	const explicitW = Number(opts.targetWidth) || Number(opts.width) || 0;
	const explicitH = Number(opts.targetHeight) || Number(opts.height) || 0;
	const reframeBackground = Boolean(backgroundImage) && explicitW > 0 && explicitH > 0;
	const sceneFields = keepScene
		? await keepSceneComposeFields({
				read: readComposeImage,
				prompt: userPrompt,
				imageUrl: (backgroundImage || images[0]) ?? "",
				targetWidth: reframeBackground
					? explicitW
					: backgroundImage
						? undefined
						: Number(opts.targetWidth) || Number(opts.width) || undefined,
				targetHeight: reframeBackground
					? explicitH
					: backgroundImage
						? undefined
						: Number(opts.targetHeight) || Number(opts.height) || undefined,
			})
		: null;
	if (sceneFields && backgroundImage && !reframeBackground) {
		delete sceneFields.extendFrame;
	}
	const result = await dispatchBrowserJob({
		userId: opts.userId,
		tool: "editor_compose_image",
		args: {
			prompt: sceneFields?.prompt ?? (keepScene ? split.edit : prompt),
			...(sceneFields ?? {}),
			...(keepScene
				? {}
				: {}),
			images,
			...(backgroundImage
				? { backgroundImage, reframePlate: reframeBackground }
				: {}),
			...(size ? { width: size.width, height: size.height } : {}),
			requireFace: false,
			...(seed ? { seed } : {}),
			preferContainer: true,
			skipComposeBodyLock: skipBodyLock,
			composePoseRisk: poseRisk,
			...(keepScene ? { keepScene: true, holdPhysique: true } : {}),
			...(opts.holdPhysique ? { holdPhysique: true } : {}),
			...(opts.removeBackground ? { removeBackground: true } : {}),
			...(saveTo ? { saveTo } : {}),
			...(opts.landsOnClip ? { [LANDS_ON_CLIP_ARG]: true } : {}),
		},
		handoff: true,
	});
	const running = runningComposeHandle(result);
	if (running) return { status: "running", jobId: running.jobId, url: null };
	if (isComposePoseDeferral(result)) {
		throw new Error(composePoseDeferMessage(poseRisk));
	}
	return { status: "done", url: composeUrlFromResult(result) };
}
