import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useTranslations } from "use-intl";
import { ConnectOwnButtons } from "@/app/(auth)/connect/own/[token]/connect-own-buttons";
import { describeConnectLink, importAfterConnect, readConnectLinkToken } from "@/lib/posting/connect-link";
import { socialPlatformName } from "@/lib/posting/connect-quota";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getTranslations } from "@/src/web/intl-server";
import { headFromMetadata } from "@/src/web/metadata";

/**
 * /connect/own/<token>[?done=1]: the page behind a connect link for a
 * person's OWN posting service (lib/posting/connect-link.ts). Whoever holds
 * the link connects social accounts straight into that person's Upload-Post
 * profile or HighLevel location: no sign-in and no plan check here, the signed
 * token is the permission. The buttons go through
 * /api/posting/connect-link/<token> (GET opens the service's sign-in, POST
 * adds the channel or page a HighLevel sign-in ended on), and the visitor
 * comes back with ?done=1, which brings the new accounts in. A forged link, or one whose connection is
 * gone, shows "this link no longer works".
 */
const getConnectOwn = createServerFn({ method: "GET" })
	.validator((data: { token: string; done: boolean }) => data)
	.handler(async ({ data }) => {
		const title = (await getTranslations("publicPages.connectOwn"))("tabTitle");
		const target = readConnectLinkToken(data.token);
		const supabase = getServiceSupabase();
		const info = target ? await describeConnectLink(supabase, target) : null;
		if (!target || !info) return { title, link: null };
		let imported: number | null = null;
		let importFailed = false;
		if (data.done) {
			try {
				imported = await importAfterConnect(supabase, target);
			} catch (err) {
				importFailed = true;
				console.warn("[connect/own] import after connect failed:", err instanceof Error ? err.message : err);
			}
		}
		return {
			title,
			link: {
				serviceLabel: info.serviceLabel,
				name: info.name,
				platforms: info.platforms ? info.platforms.map((id) => ({ id, label: socialPlatformName(id) })) : null,
				done: data.done,
				imported,
				importFailed,
			},
		};
	});

export const Route = createFileRoute("/connect/own/$token")({
	validateSearch: (search: Record<string, unknown>): { done?: string } => (search.done ? { done: "1" } : {}),
	loaderDeps: ({ search }) => ({ done: Boolean(search.done) }),
	loader: ({ params, deps }) => getConnectOwn({ data: { token: params.token, done: deps.done } }),
	head: ({ loaderData }) => headFromMetadata({ title: loaderData?.title, robots: { index: false, follow: false } }),
	component: ConnectOwnPage,
});

function ConnectOwnPage() {
	const t = useTranslations("publicPages.connectOwn");
	const { token } = Route.useParams();
	const { link } = Route.useLoaderData();
	if (!link) {
		return (
			<div className="min-h-screen bg-gray-2 text-gray-12 px-4 py-16">
				<div className="max-w-md mx-auto text-center">
					<h1 className="text-6 font-bold mb-2">{t("goneTitle")}</h1>
					<p className="text-gray-11">{t("goneBody")}</p>
				</div>
			</div>
		);
	}
	return (
		<main className="min-h-screen bg-gray-2 text-gray-12 px-4 py-16">
			<div className="max-w-md mx-auto text-center">
				<h1 className="text-6 font-bold mb-2">{t("title")}</h1>
				<p className="text-gray-11 mb-6">{t("body", { name: link.name, service: link.serviceLabel })}</p>
				{link.done ? (
					<p className="text-2 text-gray-12 mb-6">
						{link.importFailed || link.imported === null ? t("doneUnknown") : t("done", { count: link.imported })}
					</p>
				) : null}
				<ConnectOwnButtons
					href={`/api/posting/connect-link/${encodeURIComponent(token)}`}
					platforms={link.platforms}
					connected={link.done}
					labels={{
						connect: t("connect"),
						connectAnother: t("connectAnother"),
						connectPlatform: t.raw("connectPlatform"),
						waiting: t("waiting"),
						attaching: t("attaching"),
						attachFailed: t("attachFailed"),
						pickTitle: t("pickTitle"),
					}}
				/>
			</div>
		</main>
	);
}
