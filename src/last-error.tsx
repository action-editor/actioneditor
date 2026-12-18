"use client";

import { reloadOnceForStaleDeploy } from "@/lib/util/stale-deploy-reload";
import { type CSSProperties, useEffect } from "react";
import { STANDALONE_DARK, STANDALONE_FONT, STANDALONE_MONO } from "@/lib/theme/standalone-page";

/**
 * What the last boundary shows (RootError in src/routes/__root.tsx): the root's
 * own data could not be read, or an error got past every other boundary, so
 * none of the app's CSS, fonts or providers reach it. Every style is inline,
 * and the page carries the dark background, so a failure never reads as a
 * blank white page or an unstyled one.
 *
 * The cause is printed small under the buttons so a phone screenshot is enough
 * to find it: the message for an error in the browser, and for one on the
 * server the digest that matches the server log.
 */
export function LastError({ error, retry }: { error: unknown; retry: () => void }) {
	useEffect(() => {
		console.error("[root-error]", error);
		// A tab from before a deploy: a reload fetches the new build.
		reloadOnceForStaleDeploy(error);
	}, [error]);

	return (
		<div style={styles.page}>
			<main style={styles.main}>
				{/* The white-lettered logo (the plain one's black lettering vanishes on this background). */}
				{/* biome-ignore lint/performance/noImgElement: an error page loads the static file, nothing that could fail again */}
				<img
					src="/action-editor-logo-dark.png"
					alt="Action Editor"
					width={1006}
					height={184}
					style={styles.logo}
				/>
				<h1 style={styles.heading}>Something went wrong on this device</h1>
				<p style={styles.text}>
					Reloading usually fixes it. If it doesn&apos;t, a screenshot of this screen tells us what broke.
				</p>
				<div style={styles.buttons}>
					<button type="button" onClick={() => window.location.reload()} style={styles.primary}>
						Reload
					</button>
					<button type="button" onClick={() => retry()} style={styles.secondary}>
						Try again
					</button>
				</div>
				<pre style={styles.cause}>{describeError(error)}</pre>
			</main>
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

const button: CSSProperties = {
	appearance: "none",
	minWidth: 120,
	padding: "12px 20px",
	borderRadius: 12,
	fontFamily: "inherit",
	fontSize: "calc(15px * var(--text-scale, 1))",
	fontWeight: 600,
	cursor: "pointer",
};

const styles: Record<string, CSSProperties> = {
	page: {
		margin: 0,
		minHeight: "100dvh",
		boxSizing: "border-box",
		display: "flex",
		alignItems: "center",
		justifyContent: "center",
		padding: "48px 16px",
		backgroundColor: STANDALONE_DARK.page,
		color: STANDALONE_DARK.text,
		fontFamily: STANDALONE_FONT,
	},
	main: { width: "100%", maxWidth: 448, textAlign: "center" },
	logo: { display: "block", width: "100%", maxWidth: 260, height: "auto", margin: "0 auto 32px" },
	heading: { margin: "0 0 12px", fontSize: "calc(22px * var(--text-scale, 1))", lineHeight: 1.3, fontWeight: 600 },
	text: { margin: "0 0 24px", fontSize: "calc(15px * var(--text-scale, 1))", lineHeight: 1.5, color: STANDALONE_DARK.muted },
	buttons: { display: "flex", flexWrap: "wrap", justifyContent: "center", gap: 12, marginBottom: 24 },
	primary: { ...button, border: `1px solid ${STANDALONE_DARK.accent}`, backgroundColor: STANDALONE_DARK.accent, color: STANDALONE_DARK.onAccent },
	secondary: { ...button, border: `1px solid ${STANDALONE_DARK.borderStrong}`, backgroundColor: "transparent", color: STANDALONE_DARK.text },
	cause: {
		margin: 0,
		padding: "10px 12px",
		borderRadius: 8,
		border: `1px solid ${STANDALONE_DARK.border}`,
		backgroundColor: STANDALONE_DARK.surface,
		color: STANDALONE_DARK.muted,
		fontFamily: STANDALONE_MONO,
		fontSize: "calc(11px * var(--text-scale, 1))",
		lineHeight: 1.5,
		textAlign: "left",
		whiteSpace: "pre-wrap",
		overflowWrap: "anywhere",
	},
};
