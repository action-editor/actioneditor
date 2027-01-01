/**
 * Which template rows the project in this realm's store may be written to.
 *
 * The editor's stores are module singletons, and switching tabs loads the next
 * template into the same store before the host learns the new template id: the
 * load hydrates media, keys motion graphics and fetches the row's metadata first,
 * which with a long source (or an export running in the same tab) takes a minute.
 * An autosave tick in that window saved the newly loaded project under the
 * previous tab's id — the :90 row was overwritten with the :60's edit on
 * 2026-11-06.
 *
 * So a project loaded from a template is bound to that template here, in the
 * same synchronous step as the store load, and a save checks its target against
 * the binding. A save that writes the project somewhere new (Save as, an agent's
 * save onto another row) binds that row too, so it stays writable. A project
 * that was never bound (a blank canvas, a generated project) is not checked
 * here; the editor on screen gives it a row of its own (editor-host.tsx).
 */

const bindings = new Map<string, Set<string>>();
/** The row each project was most recently loaded from or saved to. */
const latest = new Map<string, string>();

/** The project with this id came from, or was saved to, this template row. */
export function bindProjectToTemplate(
	projectId: string | null | undefined,
	templateId: string | null | undefined,
): void {
	const p = projectId?.trim();
	const t = templateId?.trim();
	if (!p || !t) return;
	let set = bindings.get(p);
	if (!set) {
		set = new Set();
		bindings.set(p, set);
	}
	set.add(t);
	latest.set(p, t);
}

/**
 * The template this project lives on: the row it was last loaded from or saved
 * to. Null for a project that has never been either (a blank canvas, a
 * generated project). An agent's save without a templateId goes here, where it
 * used to make a new row, and a new pipeline group, every time.
 */
export function boundTemplateFor(
	projectId: string | null | undefined,
): string | null {
	const p = projectId?.trim();
	return p ? (latest.get(p) ?? null) : null;
}

/**
 * The rows this project is bound to when `targetTemplateId` is not one of them,
 * or null when the save may go ahead (bound to the target, or never bound).
 */
export function saveTargetMismatch(
	projectId: string | null | undefined,
	targetTemplateId: string | null | undefined,
): string[] | null {
	const p = projectId?.trim();
	const t = targetTemplateId?.trim();
	if (!p || !t) return null;
	const set = bindings.get(p);
	if (!set || set.size === 0 || set.has(t)) return null;
	return [...set];
}

/** Whether this project came from this template, or was saved to it. */
export function belongsToTemplate(projectId: string | null | undefined, templateId: string): boolean {
	return !!bindings.get(projectId?.trim() ?? "")?.has(templateId);
}

export class SaveTargetMismatchError extends Error {
	constructor(
		readonly projectId: string,
		readonly targetTemplateId: string,
		readonly boundTemplateIds: string[],
	) {
		super(
			`Refused to save: the open project belongs to template ${boundTemplateIds.join(", ")}, not ${targetTemplateId}`,
		);
		this.name = "SaveTargetMismatchError";
	}
}

/**
 * Throw (after a console.warn) when saving this project to `targetTemplateId`
 * would write one template's edit over another's row.
 */
export function assertSaveTarget(
	projectId: string | null | undefined,
	targetTemplateId: string | null | undefined,
	where: string,
): void {
	const bound = saveTargetMismatch(projectId, targetTemplateId);
	if (!bound) return;
	console.warn(
		`[${where}] refused a save of project ${projectId} onto template ${targetTemplateId}; it was loaded from ${bound.join(", ")}`,
	);
	throw new SaveTargetMismatchError(
		String(projectId),
		String(targetTemplateId),
		bound,
	);
}

/** Tests only. */
export function resetProjectTemplateBindings(): void {
	bindings.clear();
	latest.clear();
}
