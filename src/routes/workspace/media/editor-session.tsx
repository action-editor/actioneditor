import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { EditorSessionBoot } from "@/src/browser-only";
import { requireExperienceContext } from "@/lib/experience/context";
import { searchText } from "@/src/search";

/**
 * /workspace/media/editor-session — a background editor realm.
 *
 * The host editor mounts one hidden iframe of this page per background session
 * (see EditorSessionFrames). Each iframe is its own JS realm, which is the unit
 * of isolation that matters: `useProjectStore` and the `@actioneditor/core` engines
 * are module singletons, so a second live template needs a second realm.
 *
 * Deliberately *not* the full editor route. This surface mirrors `/worker` — it
 * boots the relay and the engines and nothing else — because a background session
 * needs the same authoring capability the headless worker already has, not a
 * Timeline, Inspector and PipelineSidebar it will never paint. That keeps the
 * per-realm memory cost (which is what caps how many sessions can be live) to
 * the project and the engines.
 *
 * Auth is the same gate as the editor page, and the `ae_session` cookie rides
 * along on every same-origin fetch, so the realm reaches exactly the files its
 * own user can reach.
 */
const getEditorSessionRealm = createServerFn({ method: "GET" }).handler(async () => {
	const { internalUserId } = await requireExperienceContext();
	return { internalUserId };
});

export const Route = createFileRoute("/workspace/media/editor-session")({
	validateSearch: (search: Record<string, unknown>) => ({
		sessionId: searchText(search.sessionId),
		templateId: searchText(search.templateId),
	}),
	loader: () => getEditorSessionRealm(),
	component: EditorSessionRealmPage,
});

function EditorSessionRealmPage() {
	const { internalUserId } = Route.useLoaderData();
	const { sessionId, templateId } = Route.useSearch();
	return <EditorSessionBoot userId={internalUserId} sessionId={sessionId ?? ""} templateId={templateId ?? null} />;
}
