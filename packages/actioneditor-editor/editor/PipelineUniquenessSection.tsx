"use client";

import React from "react";
import { useTranslations } from "use-intl";
import type { PipelineAvatarUniqueness } from "@/lib/avatar/types";

const OPTIONS: PipelineAvatarUniqueness[] = ["strictest", "strict", "generative", "off"];

export function PipelineUniquenessSection({
	value,
	onChange,
}: {
	value: PipelineAvatarUniqueness;
	onChange: (next: PipelineAvatarUniqueness) => void;
}) {
	const t = useTranslations("pipelinePublish.uniqueness");
	return (
		<div data-tour="pipeline-uniqueness" className="space-y-2">
			<h4 className="text-11px font-semibold text-text-primary uppercase tracking-wider">
				{t("title")}
			</h4>
			<p className="text-10px text-text-muted leading-relaxed">{t("intro")}</p>
			<div className="rounded-lg border border-border bg-background-tertiary divide-y divide-border">
				{OPTIONS.map((id) => (
					<label
						key={id}
						className="flex items-start gap-2 px-3 py-2 cursor-pointer hover:bg-background/40"
					>
						<input
							type="radio"
							name="pipeline-uniqueness"
							checked={value === id}
							onChange={() => onChange(id)}
							className="mt-0.5"
						/>
						<span>
							<span className="text-11px font-medium text-text-primary">{t(`options.${id}.label`)}</span>
							<span className="block text-10px text-text-muted">{t(`options.${id}.hint`)}</span>
						</span>
					</label>
				))}
			</div>
		</div>
	);
}
