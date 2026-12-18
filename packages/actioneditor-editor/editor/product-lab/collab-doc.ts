/**
 * Yjs for Product Lab text. Dynamic-imported so the editor shell does not pay
 * for yjs until this modal opens.
 */

export async function loadYjs() {
	const Y = await import("yjs");
	return { Y };
}
