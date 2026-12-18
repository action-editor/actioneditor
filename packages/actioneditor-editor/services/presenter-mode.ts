/**
 * Which presenter editor_add_presenter builds. Only an avatar can stand in a
 * 3D scene, so asking for one there (placement "in-scene", or the objectClipId
 * of a character already placed) means avatar unless a mode is named. The
 * talking-object default used to drop the placement and bake a flat overlay.
 */
export function presenterModeFor(args: Record<string, unknown>): "avatar" | "talking-object" {
	const named = typeof args.mode === "string" ? args.mode.trim() : "";
	if (named === "avatar") return "avatar";
	if (named) return "talking-object";
	const inScene =
		args.placement === "in-scene" || (typeof args.objectClipId === "string" && args.objectClipId.trim() !== "");
	return inScene ? "avatar" : "talking-object";
}
