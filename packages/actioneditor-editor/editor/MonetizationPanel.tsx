"use client";

import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import { DollarSign, X } from "lucide-react";
import { useTranslations } from "use-intl";
import { useEffect, useState } from "react";
import { useProductLabStore } from "../stores/product-lab-store";
import { AffiliateLinksPanel } from "./AffiliateLinksPanel";
import { ClippingPlatformsList } from "./ClippingPlatformsList";
import { ModalTabs } from "./ModalTabs";
import { ProductLabPanel } from "./ProductLabPanel";

type MonetizationTab = "clipping" | "affiliate" | "products";

export function MonetizationPanel({
	isOpen,
	onClose,
}: {
	isOpen: boolean;
	onClose: () => void;
}) {
	const t = useTranslations("monetization.panel");
	const [tab, setTab] = useState<MonetizationTab>("affiliate");
	// Product Lab keeps its work while the window is open: mounted on first visit, hidden on other tabs.
	const [productsMounted, setProductsMounted] = useState(false);
	const productLabRequested = useProductLabStore((s) => s.isOpen);

	// Something asked for Product Lab (the tour, a link): show the Products tab.
	useEffect(() => {
		if (isOpen && productLabRequested) {
			setTab("products");
			setProductsMounted(true);
		}
	}, [isOpen, productLabRequested]);

	useEffect(() => {
		if (isOpen) return;
		setProductsMounted(false);
		setTab("affiliate");
		useProductLabStore.getState().close();
	}, [isOpen]);

	if (!isOpen) return null;

	const select = (next: MonetizationTab) => {
		setTab(next);
		if (next === "products") setProductsMounted(true);
	};
	const wide = tab === "products";

	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent
				data-tour="monetization-panel"
				className={
					wide
						? "max-w-5xl w-[min(72rem,96vw)] min-w-0 h-[min(860px,92vh)] p-0 gap-0 top-[4vh] translate-y-0 bg-background-secondary border-border rounded-2xl overflow-hidden flex flex-col"
						: "max-w-3xl p-0 gap-0 top-[6vh] translate-y-0 bg-background-secondary border-border rounded-2xl overflow-hidden"
				}
				hideCloseButton
			>
				<div className="flex items-center justify-between px-5 pt-4 pb-2 shrink-0">
					<div className="flex items-center gap-2">
						<DollarSign className="w-4 h-4 text-primary" />
						<DialogTitle className="text-2 font-bold text-text-primary tracking-tight">
							{t("title")}
						</DialogTitle>
					</div>
					<button
						type="button"
						data-tour="campaigns-close"
						onClick={onClose}
						className="p-1.5 rounded-lg hover:bg-background-elevated text-text-muted hover:text-text-primary"
						aria-label={t("close")}
					>
						<X size={14} />
					</button>
				</div>
				<div className="px-5 pb-3 shrink-0">
					<ModalTabs
						label={t("title")}
						tourPrefix="monetization-tab"
						value={tab}
						onChange={select}
						tabs={[
							{ id: "affiliate", label: t("tabs.affiliate") },
							{ id: "products", label: t("tabs.products") },
							{ id: "clipping", label: t("tabs.clipping") },
						]}
					/>
				</div>
				{tab === "affiliate" ? (
					<div className="max-h-[74vh] overflow-y-auto">
						<AffiliateLinksPanel />
					</div>
				) : null}
				<div className={tab === "products" ? "flex-1 min-h-0 min-w-0 overflow-hidden" : "hidden"}>
					{productsMounted ? <ProductLabPanel inShell isOpen onClose={() => select("affiliate")} /> : null}
				</div>
				{tab === "clipping" ? (
					<div className="max-h-[74vh] overflow-y-auto">
						<ClippingPlatformsList />
					</div>
				) : null}
			</DialogContent>
		</Dialog>
	);
}
