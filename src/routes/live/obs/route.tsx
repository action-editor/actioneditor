import { createFileRoute, Outlet } from "@tanstack/react-router";

/**
 * The pages OBS loads as a browser source (/live/obs/…): a black frame the
 * size of the window. It reads nothing on the server, so /live/obs/authorize
 * answers without it.
 */
export const Route = createFileRoute("/live/obs")({
	component: ObsLiveLayout,
});

function ObsLiveLayout() {
	return (
		<div
			style={{
				margin: 0,
				padding: 0,
				width: "100vw",
				height: "100vh",
				background: "#000",
				overflow: "hidden",
			}}
		>
			<Outlet />
		</div>
	);
}
