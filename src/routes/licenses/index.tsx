import { readRepoFile } from "@/lib/build/repo-files";
import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useTranslations } from "use-intl";
import { headFromMetadata } from "@/src/web/metadata";
import { getTranslations } from "@/src/web/intl-server";

type Asset = {
	id: string;
	name: string;
	version?: string;
	license: string;
	source: string;
	owner?: string;
	attribution?: string;
};

/**
 * /licenses: the license of our own code, and the third-party assets it uses.
 *
 * The files are read on the server each time the page is asked for, from
 * the ones built into it (lib/build/repo-files.ts).
 */
const getLicensesPage = createServerFn({ method: "GET" }).handler(async () => {
	const t = await getTranslations("publicPages.licenses");
	const license = readRepoFile("LICENSE");
	const assets = (
		JSON.parse(readRepoFile("third-party/assets.json")) as { assets: Asset[] }
	).assets.filter((a) => a.owner !== "project");
	const npmCount = readRepoFile("THIRD-PARTY-LICENSES.txt").match(
		/^PART 3\. NPM PACKAGES \((\d+)\)$/m,
	)?.[1];

	return {
		tabTitle: t("tabTitle"),
		license,
		// What the list shows of each asset.
		assets: assets.map((a) => ({
			id: a.id,
			name: a.name,
			version: a.version ?? null,
			license: a.license,
			attribution: a.attribution ?? null,
		})),
		npmCount: npmCount ?? null,
	};
});

export const Route = createFileRoute("/licenses/")({
	loader: () => getLicensesPage(),
	// The files change only with a deployment.
	staleTime: Number.POSITIVE_INFINITY,
	/** The tab title follows the language; the description stays English for crawlers. */
	head: ({ loaderData }) =>
		headFromMetadata({
			title: loaderData?.tabTitle,
			description: "The license of Action Editor's own code, and the third-party software, models and media it uses.",
		}),
	component: LicensesPage,
});

function LicensesPage() {
	const t = useTranslations("publicPages.licenses");
	const { license, assets, npmCount } = Route.useLoaderData();
	return (
		<main className="dark min-h-screen bg-gray-1 text-gray-12 antialiased">
			<div className="max-w-3xl mx-auto px-5 py-16">
				<p className="text-2 text-sky-11 mb-3">
					{/* A plain link: the root is a different page on each host, decided on the server. */}
					<a href="/">Action Editor</a>
				</p>
				<h1 className="text-7 font-extrabold tracking-tight mb-8">{t("title")}</h1>
				<div className="space-y-8 text-gray-11 leading-relaxed">
					<section className="space-y-3">
						<h2 className="text-5 font-bold text-gray-12">{t("ourCode")}</h2>
						<pre className="whitespace-pre-wrap text-1 bg-gray-2 rounded p-4">{license}</pre>
					</section>
					<section className="space-y-3">
						<h2 className="text-5 font-bold text-gray-12">{t("thirdParty")}</h2>
						<p>
							{t.rich("fullText", {
								count: npmCount ?? "npm",
								file: (chunks) => (
									<a className="text-sky-11" href="/licenses/third-party">
										{chunks}
									</a>
								),
							})}
						</p>
						<ul className="list-disc pl-5 space-y-1 text-2">
							{assets.map((a) => (
								<li key={a.id}>
									{a.name}
									{a.version ? ` ${a.version}` : ""} — {a.license}
									{a.attribution ? <span className="block text-1 text-gray-11">{a.attribution}</span> : null}
								</li>
							))}
						</ul>
					</section>
				</div>
			</div>
		</main>
	);
}
