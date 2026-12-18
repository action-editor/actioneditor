import { createFileRoute, Outlet } from "@tanstack/react-router";

/**
 * Layout for the headless-worker surface. Kept minimal and non-indexed: this
 * route is only ever loaded by the SaladCloud controller's headless Chrome, not
 * by real users.
 *
 * It reads nothing on the server, so /worker/authorize answers without it.
 */
export const Route = createFileRoute("/worker")({
	head: () => ({
		meta: [{ title: "Worker" }, { name: "robots", content: "noindex, nofollow" }],
	}),
	component: WorkerLayout,
});

function WorkerLayout() {
	return (
		<div data-worker-root>
			<Outlet />
		</div>
	);
}
