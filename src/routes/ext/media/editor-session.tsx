import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { GhlGate } from "@/app/(embeds)/ext/ghl-gate";
import { EditorSessionBoot } from "@/src/browser-only";
import { requireGhlEditorSession } from "@/lib/ghl/editor-session";
import { GhlLoading, ghlContext, ghlSearch } from "@/src/screens/ext";
import { searchText } from "@/src/search";

/**
 * /ext/media/editor-session — the GHL mirror of the background editor realm.
 *
 * A session has to be rehydrated on the surface it was authored on. The editor
 * context is derived from the URL (`buildFullEditorContext` branches on an `/ext`
 * path and reads the GHL location/company out of the query), so a session started
 * in the GHL app and reopened under `/app/...` would browse the wrong
 * media library and upload to the wrong backend — the files it edits would simply
 * not be there. Hence this route rather than a query flag: the path *is* the
 * surface.
 *
 * Everything else is identical to the app route, boot component included; only
 * the auth gate differs.
 */
const getGhlEditorSession = createServerFn({ method: "GET" })
	.validator((data: { locationId: string; companyId: string }) => data)
	.handler(async ({ data }) => {
		const session = await requireGhlEditorSession(data);
		if (!session.ok) return { ok: false as const, reason: session.reason };
		return { ok: true as const, internalUserId: session.internalUserId };
	});

export const Route = createFileRoute("/ext/media/editor-session")({
	validateSearch: (search: Record<string, unknown>) => ({
		...ghlSearch(search),
		sessionId: searchText(search.sessionId),
		templateId: searchText(search.templateId),
	}),
	loaderDeps: ({ search }) => ghlContext(search),
	loader: ({ deps }) => getGhlEditorSession({ data: deps }),
	pendingComponent: GhlLoading,
	component: GhlEditorSessionRealmPage,
});

function GhlEditorSessionRealmPage() {
	const session = Route.useLoaderData();
	const { locationId, companyId } = Route.useLoaderDeps();
	const { sessionId, templateId } = Route.useSearch();
	if (!session.ok) return <GhlGate reason={session.reason} locationId={locationId} companyId={companyId} />;
	return (
		<EditorSessionBoot userId={session.internalUserId} sessionId={sessionId ?? ""} templateId={templateId ?? null} />
	);
}
