import { createFileRoute, Outlet } from "@tanstack/react-router";
import { Suspense } from "react";
import { GhlChrome } from "@/app/(embeds)/ext/ghl-chrome";
import { GhlLoading } from "@/src/screens/ext";

/**
 * The HighLevel pages (/ext/…): the tab bar, and the page in a column that
 * scrolls under it. It reads nothing on the server, so the server routes in
 * this folder (/ext/signed-in) answer without it.
 */
export const Route = createFileRoute("/ext")({
	component: GhlLayout,
});

function GhlLayout() {
	return (
		<div
			style={{
				height: "100dvh",
				display: "flex",
				flexDirection: "column",
				overflow: "hidden",
			}}
		>
			<Suspense fallback={null}>
				<GhlChrome />
			</Suspense>
			<div
				style={{
					flex: 1,
					minHeight: 0,
					overflow: "auto",
					display: "flex",
					flexDirection: "column",
				}}
			>
				<Suspense fallback={<GhlLoading />}>
					<Outlet />
				</Suspense>
			</div>
		</div>
	);
}
