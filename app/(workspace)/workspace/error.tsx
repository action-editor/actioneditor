"use client";

import { reloadOnceForStaleDeploy } from "@/lib/util/stale-deploy-reload";
import { useTranslations } from "use-intl";
import { useEffect } from "react";
import { describeError } from "./describe-error";
import { STANDALONE_DARK } from "@/lib/theme/standalone-page";

/**
 * Error boundary for the experience routes: the editor and the workspace
 * pages. A render error below the experience layout lands here instead of
 * the router's default one.
 *
 * It names no cause it cannot know. Signing in is not one: a missing session
 * never reaches this page (the layout sends it to /login). The colors are inline,
 * so the page is readable even when the stylesheet did not load, and the
 * cause is printed small for a phone screenshot: the message for an error in
 * the browser, the digest that matches the server log for one on the server.
 */
export default function ExperienceError({ error, retry }: { error: unknown; retry: () => void }) {
	const t = useTranslations("appPages.workspaceError");
	useEffect(() => {
		console.error("[experience] render error:", error);
		// A tab from before a deploy: a reload fetches the new build.
		reloadOnceForStaleDeploy(error);
	}, [error]);

	return (
		<div
			className="dark flex flex-col items-center justify-center px-4 py-12 text-center"
			style={{ backgroundColor: STANDALONE_DARK.page, color: STANDALONE_DARK.text, minHeight: "100dvh" }}
		>
			<div className="w-full max-w-md">
				<h1 className="mb-3 text-5 font-semibold leading-snug">{t("title")}</h1>
				<p className="mb-6 text-15px leading-relaxed" style={{ color: STANDALONE_DARK.muted }}>
					{t("body")}
				</p>
				<div className="mb-6 flex flex-wrap justify-center gap-3">
					<button
						type="button"
						onClick={() => window.location.reload()}
						className="min-w-ui-120 rounded-xl bg-indigo-9 px-5 py-3 font-semibold text-white transition-colors hover:bg-indigo-10"
					>
						{t("reload")}
					</button>
					<button
						type="button"
						onClick={() => retry()}
						className="min-w-ui-120 rounded-xl border border-gray-6 px-5 py-3 font-semibold text-gray-12 transition-colors hover:bg-gray-a2"
					>
						{t("tryAgain")}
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
