"use client";

/**
 * Export and Import for one Account Data group (Following, affiliate links), in
 * that group's own panel. Shown in the Claude artifact, whose browser storage
 * nothing else can reach: the file is the same Account Data zip, with only this
 * group ticked, and Import reads any Account Data file.
 */

import { Download, FileUp } from "lucide-react";
import { useState } from "react";
import { useTranslations } from "use-intl";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import type { AccountDataCategoryId } from "../services/account-data/catalog";
import { AccountDataDialog, type AccountDataMode } from "./AccountDataDialog";

export function GroupDataButtons({ group }: { group: AccountDataCategoryId }) {
	const t = useTranslations("exportMenu.accountData");
	const [mode, setMode] = useState<AccountDataMode | null>(null);
	if (!isClaudeArtifact()) return null;
	const button =
		"inline-flex items-center gap-1.5 h-7 px-2.5 rounded-md border border-border text-11px font-medium text-text-secondary hover:text-text-primary hover:bg-background-tertiary";
	return (
		<div className="flex items-center gap-2" data-group-data={group}>
			<button type="button" className={button} onClick={() => setMode("export")}>
				<Download size={12} aria-hidden="true" />
				{t("groupExport")}
			</button>
			<button type="button" className={button} onClick={() => setMode("import")}>
				<FileUp size={12} aria-hidden="true" />
				{t("groupImport")}
			</button>
			<AccountDataDialog
				mode={mode ?? "export"}
				preset={group}
				open={mode !== null}
				onOpenChange={(open) => {
					if (!open) setMode(null);
				}}
			/>
		</div>
	);
}
