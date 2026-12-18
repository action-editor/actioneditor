/**
 * Detect when a From-images / compose prompt asks for a pose or camera the
 * source still probably cannot keep.
 *
 * Qwen edit holds body when stance and crop stay close (clothes, room). It
 * averages an extreme build when the prompt invents a new skeleton or a new
 * shot — sitting, lying down, overhead, full-body pullback. Standing → lying
 * is the worst of those: the still is a standing plate, and denoise-1 cannot
 * invent a recumbent skeleton without rewriting volume. Pose the avatar mesh
 * (`editor_add_object3d` action `lie`), render a frame, then compose clothes
 * with "keep the pose".
 *
 * The Wan hop detector in workers/ai-image-video/src/pose-change.mjs is the opposite
 * direction (get up / walk off furniture). This one is for still compose.
 */

export type ComposeRequestedPosture = "upright" | "seated" | "recumbent" | "unknown";

export type ComposePoseTransition =
	| "stand_to_lie"
	| "stand_to_sit"
	| "to_stand"
	| "reframe"
	| null;

export type ComposePoseRisk = {
	/** True when a single-ref denoise-1 edit is likely to rewrite the body. */
	risky: boolean;
	/**
	 * Sit / lie / stand-up that is not "keep the pose". Silhouette lock fights
	 * this; drop it. Reframe stays locked — the crop is the problem, not the lock.
	 */
	poseChange: boolean;
	/** Named skeleton/camera rewrite. Picture 1 is assumed upright (avatar stills). */
	transition: ComposePoseTransition;
	posture: ComposeRequestedPosture;
	/** New camera / crop, even if the stance words stay "standing". */
	reframe: boolean;
	reasons: string[];
};

const RECUMBENT_RE =
	/\b(?:lying|lies\s+down|lie\s+down|laying|lays?\s+down|laid\s+down|on\s+(?:her|his|their)\s+back|on\s+(?:her|his|their)\s+side|supine|reclining|recumbent|prone|go(?:es|ing)?\s+to\s+bed|into\s+bed)\b/i;

const BED_RE =
	/\b(?:in\s+bed|on\s+(?:a\s+|the\s+)?bed|onto\s+(?:a\s+|the\s+)?bed|against\s+(?:the\s+)?(?:pillows|headboard))\b/i;

const SEATED_RE =
	/\b(?:sits?(?:\s+down)?|sitting(?!\s+room)|seated|sit\s+back|sitting\s+back)\b/i;

const SUPPORT_POSE_RE =
	/\b(?:on\s+a\s+(?:sofa|couch|chair|bench))\b/i;

const REFRAME_RE =
	/\b(?:full\s+body|full-body|pull(?:s|ed|ing)?\s+(?:the\s+)?camera\s+back|from\s+behind|back\s+to\s+(?:the\s+)?camera|overhead|top-?down|wide\s+shot|shoes?\s+(?:are\s+)?visible|entire\s+(?:legs?|body))\b/i;

const STAND_UP_RE =
	/\b(?:stands?\s+(?:back\s+)?up|stood\s+up|standing\s+up|gets?\s+up|getting\s+up|got\s+up|sits?\s+up|sitting\s+up|to\s+(?:her|his|their)\s+feet|out\s+of\s+bed|off\s+the\s+(?:bed|couch|sofa|floor|ground)|out\s+of\s+the\s+(?:chair|seat))\b/i;

const UPRIGHT_KEEP_RE =
	/\b(?:keep(?:s|ing)?\s+(?:the\s+)?(?:pose|stance|standing)|same\s+pose|still\s+stands?|do\s+not\s+change\s+(?:the\s+)?pose)\b/i;

export function classifyComposePoseRisk(prompt: unknown): ComposePoseRisk {
	const text = String(prompt ?? "").trim();
	const reasons: string[] = [];
	const sitting = SEATED_RE.test(text);
	const recumbent = RECUMBENT_RE.test(text) || (BED_RE.test(text) && !sitting);
	const standingFurniture = /\bstand(?:s|ing)?\b/i.test(text);
	const seated =
		!recumbent &&
		(sitting || (SUPPORT_POSE_RE.test(text) && !standingFurniture));
	const keepPose = UPRIGHT_KEEP_RE.test(text);
	const standUp = STAND_UP_RE.test(text);
	const reframe =
		REFRAME_RE.test(text) &&
		!/\bdo not pull(?:s|ed|ing)?\s+(?:the\s+)?camera\s+back\b/i.test(text);

	let posture: ComposeRequestedPosture = "unknown";
	if (recumbent) {
		posture = "recumbent";
	} else if (seated) {
		posture = "seated";
	} else if (standUp || keepPose) {
		posture = "upright";
	}

	// "keep the pose, still lying in bed" is clothes/scene on a still that is
	// already recumbent — not a skeleton rewrite. Stand-up and a new crop are
	// always a rewrite even when they also said keep.
	const poseChange = standUp || ((recumbent || seated) && !keepPose);
	if (poseChange && recumbent) {
		reasons.push("prompt asks them to lie down or recline");
	} else if (poseChange && seated) {
		reasons.push("prompt asks them to sit");
	} else if (standUp) {
		reasons.push("prompt asks them to stand up from a seated or lying still");
	}
	if (reframe) {
		reasons.push("prompt asks for a new camera or crop");
	}

	let transition: ComposePoseTransition = null;
	if (standUp) transition = "to_stand";
	else if (recumbent && !keepPose) transition = "stand_to_lie";
	else if (seated && !keepPose) transition = "stand_to_sit";
	else if (reframe) transition = "reframe";

	return {
		risky: poseChange || reframe,
		poseChange,
		transition,
		posture,
		reframe,
		reasons,
	};
}

/** Silhouette copy fights a new pose; leave volume to the prompt + refs. */
export function shouldSkipComposeBodyLock(prompt: unknown): boolean {
	return classifyComposePoseRisk(prompt).poseChange;
}

/**
 * Sit / lie / stand-up rewrites an extreme build. Do not spend a Comfy job
 * inventing a skeleton — pose the mesh, then compose clothes. Reframe still
 * runs (lock stays); pass forceCompose to try Qwen anyway.
 */
export function shouldDeferComposeForPose(promptOrRisk: unknown): boolean {
	const risk =
		promptOrRisk &&
		typeof promptOrRisk === "object" &&
		"transition" in (promptOrRisk as object)
			? (promptOrRisk as ComposePoseRisk)
			: classifyComposePoseRisk(promptOrRisk);
	return (
		risk.transition === "stand_to_lie" ||
		risk.transition === "stand_to_sit" ||
		risk.transition === "to_stand"
	);
}

export function composeMeshActionForRisk(risk: ComposePoseRisk): "lie" | "sit" | "stand" | null {
	if (risk.transition === "stand_to_lie") return "lie";
	if (risk.transition === "stand_to_sit") return "sit";
	if (risk.transition === "to_stand") return "stand";
	return null;
}

export function composePoseDeferMessage(risk: ComposePoseRisk): string {
	const action = composeMeshActionForRisk(risk);
	if (risk.transition === "stand_to_lie") {
		return "A standing still cannot be laid down by image edit — Qwen rewrites the body. Pose the avatar mesh with editor_add_object3d action lie, render a frame, then compose clothes with “keep the pose”. Pass forceCompose to try Qwen anyway.";
	}
	if (action) {
		return `Image edit cannot change the skeleton (${risk.reasons.join("; ") || "new pose"}). Pose the avatar mesh with editor_add_object3d action ${action}, render a frame, then compose clothes with “keep the pose”. Pass forceCompose to try Qwen anyway.`;
	}
	return "This compose would rewrite the body. Pose the avatar mesh first.";
}

export function isComposePoseDeferral(result: unknown): boolean {
	return Boolean(
		result &&
			typeof result === "object" &&
			(result as { skipped?: unknown }).skipped === "pose-change",
	);
}
