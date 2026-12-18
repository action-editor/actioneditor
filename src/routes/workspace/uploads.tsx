import { createFileRoute } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { useTranslations } from "use-intl";
import { UploadsClient } from "@/src/browser-only";
import { UpgradePicker } from "@/components/upgrade-picker";
import { requireExperienceContext } from "@/lib/experience/context";
import { groupRecentUploads, listRecentUploads } from "@/lib/storage/recent-uploads";
import { getOwnerStorageStats } from "@/lib/storage/quota";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getLocale } from "@/src/web/intl-server";

/**
 * /app/uploads: upload a file to My Files (HighLevel, or a folder the person
 * chose in their own storage), the account's recent uploads by kind, and how
 * much storage it uses. Never this install's Supabase.
 *
 * Numbers and times are written out on the server in the reader's language,
 * as the page always did, so the HTML it sends and the page in the browser
 * agree whatever the browser's time zone is.
 */
const getUploads = createServerFn({ method: "GET" }).handler(async () => {
	const { internalUserId } = await requireExperienceContext();
	const locale = await getLocale();
	const supabase = getServiceSupabase();

	const [recent, ownerStats] = await Promise.all([
		listRecentUploads(supabase, internalUserId),
		getOwnerStorageStats(supabase, internalUserId).catch(() => null),
	]);

	return {
		folders: groupRecentUploads(recent),
		storage: ownerStats
			? {
					usedMb: (ownerStats.usedBytes / 1024 / 1024).toLocaleString(locale, {
						minimumFractionDigits: 1,
						maximumFractionDigits: 1,
					}),
					maxMb: Math.round(ownerStats.maxBytes / 1024 / 1024).toLocaleString(locale),
					// A plan with no storage: offer the plans.
					none: ownerStats.maxBytes <= 0,
				}
			: null,
	};
});

export const Route = createFileRoute("/workspace/uploads")({
	loader: () => getUploads(),
	component: UploadsPage,
});

function UploadsPage() {
	const { folders, storage } = Route.useLoaderData();
	const t = useTranslations("workspace.uploadsPage");

	return (
		<div className="flex flex-col gap-8">
			<div>
				<h2 className="text-6 font-bold text-gray-12">{t("title")}</h2>
				<p className="text-3 text-gray-11 mt-1 max-w-2xl">
					{t("intro")}
				</p>
				{storage ? (
					<div className="flex flex-wrap items-center gap-3 mt-2">
						<p className="text-2 text-gray-11">
							{t.rich("storage", {
								used: storage.usedMb,
								max: storage.maxMb,
								usedTag: (chunks) => <span className="font-mono text-gray-12">{chunks}</span>,
								maxTag: (chunks) => <span className="font-mono">{chunks}</span>,
							})}
						</p>
						{storage.none ? <UpgradePicker triggerLabel={t("upgradeForStorage")} title={t("choosePlan")} /> : null}
					</div>
				) : null}
			</div>

			<UploadsClient folders={folders} />
		</div>
	);
}
