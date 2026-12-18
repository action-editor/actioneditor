"use client";

import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@actioneditor/ui";
import { useTranslations } from "use-intl";
import { UpgradePlanGrid } from "@/components/upgrade-plan-grid";
import { plansOnSale } from "@/lib/plan/tiers";

export interface UpgradeModalProps {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	currentProductId?: string | null;
	title?: string;
	description?: string;
}

export function UpgradeModal({
	open,
	onOpenChange,
	currentProductId = null,
	title,
	description,
}: UpgradeModalProps) {
	const t = useTranslations("plans.upgradeModal");
	// Nothing on sale (lib/plan/tiers.ts UPGRADE_TIERS): the account's plan, where work runs instead, and billing for an old plan.
	const onSale = plansOnSale();
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="sm:max-w-3xl max-h-[85vh] bg-background flex flex-col overflow-y-auto">
				<DialogHeader>
					<DialogTitle>{onSale ? (title ?? t("title")) : t("noneTitle")}</DialogTitle>
					<DialogDescription>{onSale ? (description ?? t("description")) : t("noneDescription")}</DialogDescription>
				</DialogHeader>
				<UpgradePlanGrid currentProductId={currentProductId} tone="editor" />
			</DialogContent>
		</Dialog>
	);
}
