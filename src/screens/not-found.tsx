import { useTranslations } from "use-intl";

/**
 * The app-wide 404: an unmatched address, or a route that answered not-found.
 * Inline colours, so it is dark even without the stylesheet. The way out is
 * the front door, which proxy.ts sends to the right place for each host; a
 * plain link, so that request reaches the server.
 */
export function NotFoundPage() {
	const t = useTranslations("statusText.notFound");
	return (
		<div
			className="dark flex flex-col items-center justify-center px-4 py-12 text-center"
			style={{ backgroundColor: "#0b0b0f", color: "#f5f5f4", minHeight: "100dvh" }}
		>
			<div className="w-full max-w-md">
				{/* biome-ignore lint/performance/noImgElement: the static file */}
				<img
					src="/action-editor-logo-dark.png"
					alt="Action Editor"
					width={1006}
					height={184}
					className="mx-auto mb-8 block h-auto w-full max-w-ui-260"
				/>
				<h1 className="mb-3 text-5 font-semibold leading-snug">{t("title")}</h1>
				<p className="mb-6 text-15px leading-relaxed" style={{ color: "#a8a29e" }}>
					{t("body")}
				</p>
				<a
					href="/"
					className="inline-block min-w-ui-120 rounded-xl bg-indigo-9 px-5 py-3 font-semibold text-white transition-colors hover:bg-indigo-10"
				>
					{t("home")}
				</a>
			</div>
		</div>
	);
}
