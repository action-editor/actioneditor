import type { PluginDirectoryPageData } from "@/lib/site/plugin-directory-page";

/**
 * The public `/plugins` page's body, the same for Next and Start
 * (lib/site/plugin-directory-page.ts loads it). "Install" opens the desktop
 * app through an `actioneditor:` link (lib/desktop/plugin-link.ts); the app
 * downloads the file, checks its sha256 and adds it switched off.
 */
export function PluginDirectoryView({ data }: { data: PluginDirectoryPageData }) {
	const { text } = data;
	return (
		<main className="min-h-screen bg-gray-2 text-gray-12">
			<div className="mx-auto max-w-3xl px-6 py-12">
				<h1 className="text-3xl font-semibold">{text.title}</h1>
				<p className="mt-3 text-gray-11">{text.intro}</p>
				{!data.reviewedByUs && (
					<p role="note" className="mt-4 rounded-md border border-amber-6 bg-amber-3 px-4 py-3 text-amber-12">
						{text.warning}
					</p>
				)}
				{data.failed ? (
					<p className="mt-8 text-gray-11">{text.failed}</p>
				) : data.plugins.length === 0 ? (
					<p className="mt-8 text-gray-11">{text.empty}</p>
				) : (
					<ul className="mt-8 space-y-6">
						{data.plugins.map((p) => (
							<li key={p.id} className="rounded-lg border border-gray-6 bg-gray-1 p-5">
								<h2 className="text-xl font-semibold">{p.name}</h2>
								<p className="text-sm text-gray-11">{text[`byline:${p.id}`]}</p>
								{p.description && <p className="mt-2">{p.description}</p>}
								<h3 className="mt-4 text-sm font-semibold">{text.asks}</h3>
								{p.asks.length === 0 ? (
									<p className="text-sm text-gray-11">{text.asksNothing}</p>
								) : (
									<ul className="mt-1 list-disc pl-5 text-sm text-gray-11">
										{p.asks.map((sentence) => (
											<li key={sentence}>{sentence}</li>
										))}
									</ul>
								)}
								<div className="mt-4 flex flex-wrap gap-3">
									<a href={p.installLink} className="rounded-md bg-accent-9 px-4 py-2 text-sm font-medium text-white hover:bg-accent-10">
										{text.install}
									</a>
									<a href={p.download} className="rounded-md border border-gray-7 px-4 py-2 text-sm font-medium hover:bg-gray-3">
										{text.download} ({p.sizeKb} KB)
									</a>
								</div>
								<p className="mt-3 break-all font-mono text-xs text-gray-10">
									{text.hash} {p.sha256}
								</p>
							</li>
						))}
					</ul>
				)}
				<p className="mt-10 flex flex-wrap gap-6 text-sm">
					<a href="/plugins/docs" className="underline">
						{text.writeOne}
					</a>
					<a href="/developers" className="underline">
						{text.developers}
					</a>
					{data.submissionsOpen && (
						<a href="/plugins/submit" className="underline">
							{text.submitLink}
						</a>
					)}
				</p>
			</div>
		</main>
	);
}
