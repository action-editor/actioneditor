"use client";

import { reloadOnceForStaleDeploy } from "@/lib/util/stale-deploy-reload";
import { useEffect } from "react";
import { STANDALONE_DARK } from "@/lib/theme/standalone-page";

/**
 * The app-wide boundary: a render error in any route without a nearer
 * error.tsx lands here instead of the router's default one. The colors are inline,
 * so the page is dark even when the stylesheet never loaded, and the cause is
 * printed small for a phone screenshot: the message for an error in the
 * browser, the digest that matches the server log for one on the server.
 * Errors in the root layout itself go to src/router.tsx.
 */
export default function AppError({ error, retry }: { error: unknown; retry: () => void }) {
	useEffect(() => {
		console.error("[app] render error:", error);
		// A tab from before a deploy: a reload fetches the new build.
		reloadOnceForStaleDeploy(error);
	}, [error]);

	return (
		<div
			className="dark flex flex-col items-center justify-center px-4 py-12 text-center"
			style={{ backgroundColor: STANDALONE_DARK.page, color: STANDALONE_DARK.text, minHeight: "100dvh" }}
		>
			<div className="w-full max-w-md">
				{/* The white-lettered logo (the plain one's black lettering vanishes on this background). */}
				{/* biome-ignore lint/performance/noImgElement: an error page loads the static file as it is */}
				<img
					src="/action-editor-logo-dark.png"
					alt="Action Editor"
					width={1006}
					height={184}
					className="mx-auto mb-8 block h-auto w-full max-w-ui-260"
				/>
				<h1 className="mb-3 text-5 font-semibold leading-snug">Something went wrong on this device</h1>
				<p className="mb-6 text-15px leading-relaxed" style={{ color: STANDALONE_DARK.muted }}>
					Reloading usually fixes it. If it doesn&apos;t, a screenshot of this screen tells us what broke.
				</p>
				<div className="mb-6 flex flex-wrap justify-center gap-3">
					<button
						type="button"
						onClick={() => window.location.reload()}
						className="min-w-ui-120 rounded-xl bg-indigo-9 px-5 py-3 font-semibold text-white transition-colors hover:bg-indigo-10"
					>
						Reload
					</button>
					<button
						type="button"
						onClick={() => retry()}
						className="min-w-ui-120 rounded-xl border border-gray-6 px-5 py-3 font-semibold text-gray-12 transition-colors hover:bg-gray-a2"
					>
						Try again
					</button>
				</div>
				<pre
					className="m-0 whitespace-pre-wrap rounded-lg border border-gray-6 bg-gray-2/60 px-3 py-2.5 text-left font-mono text-11px leading-relaxed [overflow-wrap:anywhere]"
					style={{ color: STANDALONE_DARK.muted }}
				>
					{describeError(error)}
				</pre>
			</div>
		</div>
	);
}

/** What was thrown, and the digest that finds a server error in the logs. Never throws itself. */
function describeError(thrown: unknown): string {
	try {
		const error = (thrown ?? {}) as { name?: unknown; message?: unknown; digest?: unknown };
		const message = typeof error.message === "string" ? error.message.trim() : "";
		const name = typeof error.name === "string" && error.name !== "Error" ? error.name : "";
		const text = message ? (name ? `${name}: ${message}` : message) : String(thrown);
		const digest = typeof error.digest === "string" && error.digest ? `\ndigest: ${error.digest}` : "";
		return `${text.slice(0, 600)}${digest}`;
	} catch {
		return "Unknown error";
	}
}
