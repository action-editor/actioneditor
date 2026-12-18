/**
 * Shared drop geometry for the Generate-tab group tree.
 * HTML5 drag (mouse) and pointer capture (touch / pen) use the same bands.
 */

export const GROUP_DROP_ID_ATTR = "data-group-drop-id";
export const GROUP_DROP_FOLDER_ATTR = "data-group-drop-folder";
export const GROUP_DROP_ROOT_ID = "__root__";

export type GroupDropWhere = "before" | "after" | "into";

export type GroupDropHint = {
	id: string;
	where: GroupDropWhere;
};

/** Mid-band on a folder is nest; otherwise the nearer half is before / after. */
export function dropWhereAtY(
	clientY: number,
	rect: Pick<DOMRect, "top" | "height">,
	folder: boolean,
): GroupDropWhere {
	const height = rect.height || 1;
	const y = (clientY - rect.top) / height;
	if (folder && y > 0.28 && y < 0.72) return "into";
	return y < 0.5 ? "before" : "after";
}

export function dropTargetFromPoint(
	clientX: number,
	clientY: number,
	doc: Pick<Document, "elementFromPoint"> = document,
): GroupDropHint | null {
	const el = doc.elementFromPoint(clientX, clientY);
	if (!el || typeof (el as Element).closest !== "function") return null;
	const node = (el as Element).closest(`[${GROUP_DROP_ID_ATTR}]`);
	if (!node) return null;
	const id = node.getAttribute(GROUP_DROP_ID_ATTR);
	if (!id) return null;
	if (id === GROUP_DROP_ROOT_ID) return { id, where: "after" };
	const folder = node.getAttribute(GROUP_DROP_FOLDER_ATTR) === "true";
	return { id, where: dropWhereAtY(clientY, node.getBoundingClientRect(), folder) };
}
