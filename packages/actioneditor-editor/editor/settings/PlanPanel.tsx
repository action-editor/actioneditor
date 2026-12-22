import React from "react";
import { useTranslations } from "use-intl";
import { CreditPackOffers } from "@/components/credit-pack-offers";
import { SearchStoragePanel } from "@/components/search-storage-panel";
import { TeamSeatsPanel } from "@/components/team-seats-panel";
import { UpgradePlanGrid } from "@/components/upgrade-plan-grid";
import { plansOnSale } from "@/lib/plan/tiers";
import { useUIStore } from "../../stores/ui-store";

export const PlanPanel: React.FC = () => {
	const entitled = useUIStore((s) => s.entitled);
	const entitledVia = useUIStore((s) => s.entitledVia);
	const currentProductId = useUIStore((s) => s.currentProductId);
	const t = useTranslations("plans.panel");

	return (
		<div className="space-y-4 pb-4">
			<div>
				<h3 className="text-2 font-medium text-text-primary">{t("title")}</h3>
				<p className="text-1 text-text-muted mt-1">
					{entitledVia === "project_member"
						? t(plansOnSale() ? "sharedAccess" : "sharedAccessNoneOnSale")
						: !plansOnSale()
							? t("noneOnSale")
							: entitled
								? t("entitled")
								: t("free")}
				</p>
			</div>
			<UpgradePlanGrid currentProductId={currentProductId} tone="editor" />
			<CreditPackOffers />
			<SearchStoragePanel />
			<TeamSeatsPanel tone="editor" />
		</div>
	);
};
