export type AiContentLayout = "alternate" | "shared_scene";
export type AiContentMode = "t2v" | "i2v" | "collage";
export type AiContentTileLayout =
	| "none"
	| "side_by_side"
	| "grid2x2"
	| "wrap"
	| "shared_left_right";

export type AiContentAvatarInput = {
	avatarId: string;
	imageUrl?: string | null;
	script?: string;
	voiceId?: string;
};

export type AiContentObjectInput = {
	objectId: string;
	imageUrl?: string | null;
};

export type AiContentStillPlan = {
	mode: AiContentMode;
	stills: string[];
	missing: Array<{ kind: "avatar" | "object"; id: string }>;
	tileLayout: AiContentTileLayout;
};

function urlOrEmpty(raw: string | null | undefined): string {
	return typeof raw === "string" ? raw.trim() : "";
}

function tileLayoutFor(count: number, sharedLeftRight: boolean): AiContentTileLayout {
	if (count <= 1) return "none";
	if (sharedLeftRight && count >= 2) return "shared_left_right";
	if (count === 2) return "side_by_side";
	if (count <= 4) return "grid2x2";
	return "wrap";
}

/**
 * Count chosen stills and decide T2V / I2V / collage.
 * Alternate hops pass `hopAvatarId` so only that avatar + every object is counted.
 */
export function planAiContentStills(opts: {
	avatars: AiContentAvatarInput[];
	objects: AiContentObjectInput[];
	layout?: AiContentLayout;
	hopAvatarId?: string | null;
}): AiContentStillPlan {
	const avatars = Array.isArray(opts.avatars) ? opts.avatars : [];
	const objects = Array.isArray(opts.objects) ? opts.objects : [];
	const hopId = opts.hopAvatarId?.trim() || null;
	const consideredAvatars = hopId
		? avatars.filter((a) => a.avatarId === hopId)
		: avatars;

	const missing: AiContentStillPlan["missing"] = [];
	const stills: string[] = [];

	for (const a of consideredAvatars) {
		const url = urlOrEmpty(a.imageUrl);
		if (!url) missing.push({ kind: "avatar", id: a.avatarId });
		else stills.push(url);
	}
	for (const o of objects) {
		const url = urlOrEmpty(o.imageUrl);
		if (!url) missing.push({ kind: "object", id: o.objectId });
		else stills.push(url);
	}

	if (missing.length > 0 && (consideredAvatars.length > 0 || objects.length > 0)) {
		return { mode: stills.length >= 2 ? "collage" : stills.length === 1 ? "i2v" : "t2v", stills, missing, tileLayout: "none" };
	}

	if (stills.length === 0) {
		return { mode: "t2v", stills, missing, tileLayout: "none" };
	}
	if (stills.length === 1) {
		return { mode: "i2v", stills, missing, tileLayout: "none" };
	}

	const sharedLeftRight =
		opts.layout === "shared_scene" && !hopId && consideredAvatars.length >= 2;
	return {
		mode: "collage",
		stills,
		missing,
		tileLayout: tileLayoutFor(stills.length, sharedLeftRight),
	};
}

/**
 * First hop / regenerate of scene 1: the still dropdown is the source of truth.
 * A leftover scene start_frame (from the last take) must not win.
 * Later hops keep the last-frame chain — do not send the avatar still.
 */
export function hopStartStill(opts: {
	chosenStill?: string | null;
	sceneStartFrameUrl?: string | null;
	mode: "first" | "regenerate" | "expand";
	sortOrder?: number;
}): { startImageUrl?: string; startFrameUrl?: string } {
	const chosen = urlOrEmpty(opts.chosenStill);
	const leftover = urlOrEmpty(opts.sceneStartFrameUrl);
	const usesChosen =
		opts.mode === "first" ||
		(opts.mode === "regenerate" && (opts.sortOrder ?? 0) === 0);
	if (!usesChosen) return {};
	const url = chosen || leftover;
	if (!url) return {};
	return { startImageUrl: url, startFrameUrl: url };
}

export function selectedStillMap(
	entries: Array<{ id: string; imageUrl?: string | null }>,
): Record<string, string> {
	return Object.fromEntries(
		entries
			.filter(
				(e) => typeof e.imageUrl === "string" && e.imageUrl.trim().length > 0,
			)
			.map((e) => [e.id, (e.imageUrl as string).trim()]),
	);
}

export function assertChosenStills(plan: AiContentStillPlan): void {
	if (plan.missing.length === 0) return;
	const first = plan.missing[0];
	throw new Error(
		`Each selected ${first.kind} needs a chosen starting still (missing imageUrl for ${first.id})`,
	);
}

export function collageGrid(count: number, tileLayout: AiContentTileLayout): { cols: number; rows: number } {
	if (count <= 1) return { cols: 1, rows: 1 };
	if (tileLayout === "shared_left_right" || tileLayout === "side_by_side") {
		if (count === 2) return { cols: 2, rows: 1 };
		return { cols: 2, rows: Math.ceil(count / 2) };
	}
	if (tileLayout === "grid2x2") return { cols: 2, rows: 2 };
	const cols = Math.ceil(Math.sqrt(count));
	return { cols, rows: Math.ceil(count / cols) };
}
