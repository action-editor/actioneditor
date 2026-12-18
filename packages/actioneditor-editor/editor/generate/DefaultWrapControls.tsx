"use client";

import { useTranslations } from "use-intl";
import { useEffect, useMemo, useState } from "react";
import {
	extractMergeKeys,
	publicMergeKeys,
	type ShotstackEdit,
} from "@/lib/bulk-generate/combine";
import {
	emptySlotsForPipelineRatios,
	setMasterGroupId,
	videoGroups,
} from "@/lib/bulk-generate/template-groups";
import {
	type BulkGenerateConfig,
	normalizeBulkGenerate,
} from "@/lib/bulk-generate/types";
import { groupBindsNeededKeys } from "@/lib/pipeline/agent/ready-to-generate";
import { parseShotstackTemplateList } from "@/lib/template/list";
import { getEditorHost } from "@/packages/editor-host";
import { buildEditorApiContext } from "./controls";

export const DefaultWrapControls: React.FC<{
	config: BulkGenerateConfig;
	onChange: (next: BulkGenerateConfig) => void;
	boundKeysByTemplateId?: Record<string, string[]>;
	embedded?: boolean;
	/** Kept so callers that passed the old accordion default still type-check. */
	defaultExpanded?: boolean;
}> = ({ config, onChange, boundKeysByTemplateId, embedded }) => {
	const t = useTranslations("pipelineGenerate.defaultWrap");
	const [fetchedKeys, setFetchedKeys] = useState<Record<string, string[]>>({});
	const [templateNames, setTemplateNames] = useState<Record<string, string>>(
		{},
	);
	const normalized = normalizeBulkGenerate(config);
	const videos = videoGroups(normalized.groups ?? []);
	const master = videos.find((g) => g.id === normalized.masterGroupId) ?? null;
	const slots = useMemo(() => {
		if (!master) return [];
		const map = {
			...emptySlotsForPipelineRatios(normalized),
			...master.templatesByRatio,
		};
		return Object.entries(map).filter(([ratio]) => !!ratio.trim());
	}, [master, normalized]);
	const masterIds = slots
		.map(([, id]) => id?.trim())
		.filter(Boolean)
		.sort()
		.join(",");

	useEffect(() => {
		if (!getEditorHost().libraries.account || !masterIds) {
			if (!masterIds) {
				setFetchedKeys({});
				setTemplateNames({});
			}
			return;
		}
		const ctx = buildEditorApiContext();
		let cancelled = false;
		void (async () => {
			const names: Record<string, string> = {};
			const q = ctx.templatesApiQuery ? `?${ctx.templatesApiQuery}` : "";
			const listRes = await fetch(`${ctx.templatesApiBase}${q}`, {
				credentials: "include",
			});
			if (listRes.ok) {
				const body = await listRes.json().catch(() => null);
				for (const tpl of parseShotstackTemplateList(body)) {
					if (tpl.kind === "instance") continue;
					names[tpl.id] = tpl.name;
				}
			}
			const nextKeys: Record<string, string[]> = {
				...(boundKeysByTemplateId ?? {}),
			};
			for (const id of masterIds.split(",")) {
				if (!boundKeysByTemplateId) {
					const res = await fetch(`${ctx.templatesApiBase}/${id}${q}`, {
						credentials: "include",
					});
					if (!res.ok) continue;
					const body = (await res.json().catch(() => null)) as {
						edit?: ShotstackEdit;
						name?: string;
					} | null;
					if (body?.edit) {
						nextKeys[id] = publicMergeKeys(extractMergeKeys(body.edit));
					}
					if (body?.name?.trim() && !names[id]) names[id] = body.name.trim();
				}
			}
			if (!cancelled) {
				if (!boundKeysByTemplateId) setFetchedKeys(nextKeys);
				setTemplateNames(names);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [boundKeysByTemplateId, masterIds]);

	const keys = boundKeysByTemplateId ?? fetchedKeys;
	const missingClipSrc =
		!!master &&
		Object.keys(keys).length > 0 &&
		!groupBindsNeededKeys(master, undefined, keys);

	const optionLabel = (groupId: string) => {
		const group = videos.find((g) => g.id === groupId);
		if (!group) return t("untitled");
		const ratios = Object.entries(group.templatesByRatio ?? {})
			.filter(([, id]) => !!id?.trim())
			.map(([ratio, id]) => {
				const name = templateNames[id]?.trim();
				return name ? `${ratio} ${name}` : ratio;
			});
		return ratios.length ? `${group.name} · ${ratios.join(", ")}` : group.name;
	};

	return (
		<div
			data-tour="default-wrap"
			className={
				embedded
					? "space-y-2"
					: "rounded-lg border border-border bg-background-tertiary p-2.5 space-y-2"
			}
		>
			<label className="block space-y-0.5">
				<span className="text-11px font-medium text-text-secondary">{t("label")}</span>
				<select
					value={normalized.masterGroupId ?? ""}
					onChange={(e) =>
						onChange(setMasterGroupId(normalized, e.target.value || null))
					}
					className="mt-0.5 w-full rounded border border-border bg-background-secondary px-1.5 py-1 text-10px text-text-primary outline-none focus:border-primary"
					aria-label={t("groupAria")}
				>
					<option value="">{t("none")}</option>
					{videos.map((g) => (
						<option key={g.id} value={g.id}>
							{optionLabel(g.id)}
						</option>
					))}
				</select>
			</label>
			<p
				className={`${embedded ? "text-10px" : "text-8px"} text-text-muted leading-relaxed`}
			>
				{t("help")}
			</p>
			{master ? (
				<div className="space-y-0.5">
					<p className="text-11px font-medium text-text-secondary">
						{master.name.trim()
							? t("templatesIn", { name: master.name.trim() })
							: t("templatesInThisGroup")}
					</p>
					<ul className="rounded border border-border bg-background-secondary px-1.5 py-1 space-y-0.5">
						{slots.map(([ratio, raw]) => {
							const id = raw?.trim() ?? "";
							const name = id
								? templateNames[id]?.trim() || t("untitledTemplate")
								: t("notAssigned");
							return (
								<li
									key={ratio}
									className="flex items-baseline justify-between gap-2 text-10px"
								>
									<span className="font-mono font-semibold text-text-primary">
										{ratio}
									</span>
									<span
										className={`min-w-0 truncate ${
											id ? "text-text-secondary" : "text-text-muted"
										}`}
										title={id ? name : undefined}
									>
										{name}
									</span>
								</li>
							);
						})}
					</ul>
					{missingClipSrc ? (
						<p className="text-8px text-amber-11 leading-relaxed">
							{t("noClipSrc")}
						</p>
					) : null}
				</div>
			) : null}
		</div>
	);
};
