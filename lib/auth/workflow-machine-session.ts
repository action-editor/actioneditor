/**
 * What the page of a HighLevel workflow machine may not ask for: a place to put a
 * file that is not the one its job's save stamp names.
 *
 * A workflow machine (an agency's or a location's own Space or rented box, machine id
 * `wf-…`, lib/fleet/workflow-stamp.ts) runs only workflow jobs, and every file such a
 * job makes goes where its signed save stamp says (lib/storage/workflow-save.ts). So
 * an upload its page asks for with no stamp is wrong whatever made it: a page loaded
 * before stamps existed, a handler nobody taught about them. It is refused here, by
 * address, before any route answers, so the file never reaches this site's shared
 * HighLevel location, its storage, or a destination of the person's.
 *
 * The page is known by its session: a worker box's cookie (`from: "box"`) beside the
 * signed note `/worker/authorize` set for the same account, naming the machine
 * (lib/auth/box-session.ts). Any other session is not this rule's business: a
 * person's own sign-in, a box of this site's, a person's own Space or GPU machine.
 *
 * Two ways to ask, one rule:
 *
 *   - {@link workflowMachineVerdict}: by address, for every request
 *     (`updateSession` in lib/supabase/middleware.ts). {@link UNSTAMPED_UPLOAD_ROUTES}
 *     is the list: the upload routes that know no stamp. A new route a page can
 *     save a file through belongs on it.
 *   - {@link workflowMachineOfCookies} / {@link workflowMachineOfRequest}: inside a
 *     route that takes a stamp (the presigned and confirm routes, HighLevel's upload
 *     relay), which refuses only a request that carries none
 *     (`refuseUnstampedWorkflowUpload` in lib/storage/workflow-save.ts).
 *
 * Nothing here has side effects, so the proxy can load it on any runtime.
 */

import { BOX_PAGE_COOKIE, readBoxPageNote } from "@/lib/auth/box-session";
import { personRulePath } from "@/lib/auth/person-session";
import { isWorkflowMachineId } from "@/lib/fleet/workflow-stamp";
import { readSessionCookiePayload, SESSION_COOKIE } from "@/lib/ghl/sso";

/** The body of the 403 an unstamped upload from a workflow machine's page gets. */
export const WORKFLOW_MACHINE_REFUSAL = {
	error: "This machine runs HighLevel workflow steps only: a file it saves needs the step's save target. Reload the machine's page.",
	code: "workflow_machine",
} as const;

/**
 * The workflow machine these two cookies say the page is on, or null: no session, a
 * person's own, a box that is not a workflow machine, or a note for another account.
 */
export function workflowMachineOfCookies(
	sessionCookie: string | null | undefined,
	boxPageCookie: string | null | undefined,
	now: number = Date.now(),
): string | null {
	const session = readSessionCookiePayload(sessionCookie, now);
	if (!session || session.from !== "box") return null;
	const page = readBoxPageNote(boxPageCookie, now);
	if (!page || page.userId !== session.userId) return null;
	return isWorkflowMachineId(page.instanceId) ? page.instanceId : null;
}

function cookieOf(header: string | null, name: string): string | null {
	if (!header) return null;
	for (const part of header.split(";")) {
		const at = part.indexOf("=");
		if (at > 0 && part.slice(0, at).trim() === name) return part.slice(at + 1).trim();
	}
	return null;
}

/** {@link workflowMachineOfCookies} for a request, read from its Cookie header. */
export function workflowMachineOfRequest(request: { headers: { get(name: string): string | null } }, now: number = Date.now()): string | null {
	const header = request.headers.get("cookie");
	return workflowMachineOfCookies(cookieOf(header, SESSION_COOKIE), cookieOf(header, BOX_PAGE_COOKIE), now);
}

type Rule = {
	/** The route, or the start of a family of routes. */
	path: string;
	/** The last part of the address under `path`, for a route with an id in the middle (`<path>/<id>/thumbnail`). */
	leaf?: string;
};

/**
 * Routes a page saves a file through that take no save stamp: each offers, or writes to,
 * the account's own stores (the shared HighLevel location first), the person's own
 * destinations or this site's storage. Writes only; a read is never refused.
 *
 * Not here, because they take a stamp and refuse only a request without one:
 * `/api/editor/shotstack/presigned-upload`, `/api/editor/shotstack/confirm-upload`, their
 * `/api/ghl/shotstack/` twins and `/api/ghl/media/upload`. Not here either:
 * `/api/compute/huggingface/studio`, whose inputs a workflow's AI media job stages for
 * the minutes it runs (it checks the job's machine stamp itself).
 */
export const UNSTAMPED_UPLOAD_ROUTES: readonly Rule[] = [
	// Where an export or an asset goes, and the uploads through our own server.
	{ path: "/api/editor/shared-ghl-upload-target" },
	{ path: "/api/editor/shotstack/resolve-upload-target" },
	{ path: "/api/editor/shotstack/browser-render" },
	{ path: "/api/editor/record-direct-upload" },
	{ path: "/api/editor/upload-to-shared-ghl" },
	{ path: "/api/editor/shotstack-templates/upload-image" },
	{ path: "/api/editor/shotstack-templates/upload-video" },
	{ path: "/api/editor/shotstack-templates", leaf: "thumbnail" },
	// The same, as HighLevel's pages call them.
	{ path: "/api/ghl/shotstack/resolve-upload-target" },
	{ path: "/api/ghl/shotstack/browser-render" },
	{ path: "/api/ghl/shotstack-templates/upload-image" },
	{ path: "/api/ghl/shotstack-templates/upload-video" },
	{ path: "/api/ghl/shotstack-templates", leaf: "thumbnail" },
	{ path: "/api/ghl/media/upload-target" },
	// A generated still filed into a My Files folder, a model, a copy of a template's files.
	{ path: "/api/ai-content/file-generated" },
	{ path: "/api/storage/model-upload" },
	{ path: "/api/templates/migrate-asset-url" },
	{ path: "/api/objects/bake" },
	// Staging in this site's own storage.
	{ path: "/api/pipeline-import" },
	{ path: "/api/upload-link" },
];

const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);

/** Whether this address and method is an upload that takes no save stamp. */
export function isUnstampedUploadRoute(pathname: string, method: string): boolean {
	if (SAFE_METHODS.has(method.toUpperCase())) return false;
	const path = personRulePath(pathname);
	for (const rule of UNSTAMPED_UPLOAD_ROUTES) {
		if (rule.leaf) {
			if (path.startsWith(`${rule.path}/`) && path.endsWith(`/${rule.leaf}`)) return true;
			continue;
		}
		if (path === rule.path || path.startsWith(`${rule.path}/`)) return true;
	}
	return false;
}

/** What the verdict reads of a request. An AppRequest (src/web/http.ts) fits. */
export type WorkflowMachineGuardedRequest = {
	method: string;
	nextUrl: { pathname: string };
	cookies: { get(name: string): { value: string } | undefined };
};

/**
 * Whether to refuse this request: a workflow machine's page asking for an upload that
 * takes no save stamp. Refused requests get a 403 with {@link WORKFLOW_MACHINE_REFUSAL}.
 */
export function workflowMachineVerdict(request: WorkflowMachineGuardedRequest, now: number = Date.now()): { refuse: boolean } {
	if (!isUnstampedUploadRoute(request.nextUrl.pathname, request.method)) return { refuse: false };
	return {
		refuse: workflowMachineOfCookies(request.cookies.get(SESSION_COOKIE)?.value, request.cookies.get(BOX_PAGE_COOKIE)?.value, now) !== null,
	};
}
