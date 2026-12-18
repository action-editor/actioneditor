import { createFileRoute } from "@tanstack/react-router";
import { RecorderPage } from "@/src/browser-only";

/**
 * /recorder: the recording pop-out the editor's record panel opens. One
 * browser-side page; /recorder/authorize beside it is a server route.
 */
export const Route = createFileRoute("/recorder/")({
	component: RecorderRoute,
});

function RecorderRoute() {
	return <RecorderPage />;
}
