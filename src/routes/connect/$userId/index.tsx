import { createFileRoute } from "@tanstack/react-router";
import { useMemo } from "react";
import { ConnectSocialsPage } from "@/src/browser-only";

/** /connect/<token>: the shareable page for connecting social accounts (the segment is a signed connect token). */
export const Route = createFileRoute("/connect/$userId/")({
	component: ConnectRoute,
});

function ConnectRoute() {
	const { userId } = Route.useParams();
	// The page takes its parameters as a promise, and reads it again whenever
	// it is given a new one: one promise per token.
	const params = useMemo(() => Promise.resolve({ userId }), [userId]);
	return <ConnectSocialsPage params={params} />;
}
