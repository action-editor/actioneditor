/**
 * Links from an install's /setup page back to its own project in HighLevel
 * AI Studio. A project's pages there need both its HighLevel location and
 * its project id in the address (without the location HighLevel shows a
 * blank page). The build knows the project id (AI Studio writes
 * VITE_PROJECT_ID into the project's .env); the location only the owner
 * knows, so they paste their project's address once and the page keeps it
 * in their browser.
 */

export type AiStudioProject = { location: string; project: string };

const ID = /^[A-Za-z0-9]{6,64}$/;

/** The location and project in an AI Studio address, e.g. https://app.gohighlevel.com/v2/location/<loc>/vibe/projects/<id>?… */
export function parseAiStudioProjectUrl(text: string): AiStudioProject | null {
	const m = /\/v2\/location\/([A-Za-z0-9]+)\/vibe\/projects\/(\d+)/.exec(text.trim());
	if (!m || !ID.test(m[1] as string) || !ID.test(m[2] as string)) return null;
	return { location: m[1] as string, project: m[2] as string };
}

/** The project's page in AI Studio: its secrets (`more=secrets`) or another tab of More. */
export function aiStudioProjectUrl({ location, project }: AiStudioProject, more = "secrets"): string {
	return `https://app.gohighlevel.com/v2/location/${encodeURIComponent(location)}/vibe/projects/${encodeURIComponent(project)}?view=more&more=${encodeURIComponent(more)}`;
}

/** A new setup token: 32 random bytes as hex, made in the browser. The page sends it only to this site's own setup routes. */
export function newSetupToken(random: (bytes: Uint8Array) => Uint8Array = (b) => crypto.getRandomValues(b)): string {
	return [...random(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, "0")).join("");
}
