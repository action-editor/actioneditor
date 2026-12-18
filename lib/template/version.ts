/**
 * Which version of a template a save was based on.
 *
 * A hidden editor realm holds its own copy of a template and writes it when it
 * parks. Nothing used to check that copy against the row, so a realm that loaded
 * a template and parked a minute later wrote over whatever had been saved in
 * between. A save that names the `updated_at` it loaded is refused once the row
 * has moved on.
 */

/** The PATCH route's error for a save based on an older version of the row. */
export const TEMPLATE_CHANGED = "TEMPLATE_CHANGED";

export class TemplateChangedError extends Error {
	/** `updated_at` of the save the row holds now, when the refusal said. */
	readonly currentUpdatedAt: string | null;
	constructor(templateId: string, currentUpdatedAt?: string | null) {
		super(
			currentUpdatedAt
				? `Template ${templateId} was saved again at ${currentUpdatedAt}, after this copy was loaded`
				: `Template ${templateId} changed after this copy was loaded`,
		);
		this.name = "TemplateChangedError";
		this.currentUpdatedAt = currentUpdatedAt ?? null;
	}
}

/**
 * What a refused save is told, beside `error: TEMPLATE_CHANGED`: which save the
 * row holds (named by when it was made) and that it was kept. The version to
 * name to replace it on purpose is `current_updated_at`.
 */
export function templateChangedDetails(input: {
	name?: string | null;
	currentUpdatedAt: string | null;
	expectedUpdatedAt: string;
}): {
	message: string;
	current_updated_at: string | null;
	expected_updated_at: string;
} {
	const name = input.name?.trim() ? `“${input.name.trim()}”` : "This template";
	const current = input.currentUpdatedAt;
	const kept = current
		? `The save made at ${current} is in the row and was kept; nothing was overwritten.`
		: "The newer save in the row was kept; nothing was overwritten.";
	return {
		message: `Not saved: ${name} was saved again after the version this save was based on (${input.expectedUpdatedAt}). ${kept}`,
		current_updated_at: current,
		expected_updated_at: input.expectedUpdatedAt,
	};
}

/** The newer save's `updated_at` from a TEMPLATE_CHANGED answer, when it carries one. */
export function currentVersionFromRefusal(body: unknown): string | null {
	const value =
		body && typeof body === "object"
			? (body as { current_updated_at?: unknown }).current_updated_at
			: null;
	return isValidTemplateVersion(value) ? value : null;
}

/**
 * Compared as instants, because the value comes back through JSON and a client,
 * and the same instant can be spelled more than one way.
 */
export function templateVersionIsStale(
	current: string | null | undefined,
	expected: string,
): boolean {
	if (!current) return false;
	return new Date(current).getTime() !== new Date(expected).getTime();
}

export function isValidTemplateVersion(value: unknown): value is string {
	return typeof value === "string" && !Number.isNaN(new Date(value).getTime());
}
