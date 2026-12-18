"use client";

import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import { LayoutTemplate } from "lucide-react";
import { useTranslations } from "use-intl";
import React, { useMemo, useState } from "react";
import { KIND_DEFS } from "@/lib/template/components/catalog";
import type { ComponentRole } from "@/lib/template/components/types";
import { canvasRatioFromProject, insertTemplateComponent } from "./insert-template-component";

type ChipId = "all" | "title" | "content" | "fitted" | "footage" | "slideshow";

const CHIPS: Array<{ id: ChipId; label: string }> = [
	{ id: "all", label: "All" },
	{ id: "title", label: "Title" },
	{ id: "content", label: "Content" },
	{ id: "fitted", label: "Fitted" },
	{ id: "footage", label: "Footage" },
	{ id: "slideshow", label: "Slideshow" },
];

function matchesChip(role: ComponentRole, slug: string, chip: ChipId): boolean {
	if (chip === "all") return true;
	if (chip === "fitted") return slug.startsWith("fitted_media");
	if (chip === "slideshow") return role === "expander";
	if (chip === "footage") return role === "footage" && !slug.startsWith("fitted_");
	if (chip === "title") return role === "title" || role === "section" || role === "outro";
	if (chip === "content") return role === "content";
	return true;
}

export function TemplateComponentsModal({
	open,
	onClose,
	atTime,
}: {
	open: boolean;
	onClose: () => void;
	atTime?: number;
}) {
	const t = useTranslations("editorDialogs.templateComponentsModal");
	const kindText = (slug: string, field: "name" | "description", fallback: string) =>
		t.has(`kinds.${slug}.${field}` as never) ? t(`kinds.${slug}.${field}` as never) : fallback;
	const [chip, setChip] = useState<ChipId>("all");
	const [busy, setBusy] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const ratio = canvasRatioFromProject();

	const kinds = useMemo(
		() => KIND_DEFS.filter((k) => matchesChip(k.role, k.slug, chip)),
		[chip],
	);

	if (!open) return null;

	const pick = async (slug: string) => {
		setBusy(slug);
		setError(null);
		try {
			const result = await insertTemplateComponent({ kind: slug, atTime });
			if (!result.ok) {
				setError(t("insertFailed", { name: kindText(slug, "name", slug) }));
				return;
			}
			onClose();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("insertFailedGeneric"));
		} finally {
			setBusy(null);
		}
	};

	return (
		<Dialog open onOpenChange={(next) => !next && onClose()}>
			<DialogContent className="max-w-3xl p-0 gap-0 bg-background-secondary border-border rounded-2xl overflow-hidden">
				<div className="px-5 pt-5 pb-3 border-b border-border">
					<DialogTitle className="text-2 font-bold text-text-primary tracking-tight flex items-center gap-2">
						<LayoutTemplate size={16} className="text-violet-11" />
						{t("title")}
					</DialogTitle>
					<p className="text-11px text-text-muted mt-1">
						{t("subtitle", { ratio })}
					</p>
					<div className="flex flex-wrap gap-1.5 mt-3">
						{CHIPS.map((c) => (
							<button
								key={c.id}
								type="button"
								onClick={() => setChip(c.id)}
								className={`px-2 py-0.5 rounded-full text-10px font-semibold uppercase tracking-wide ${
									chip === c.id
										? "bg-violet-9/20 text-violet-11 border border-violet-8/40"
										: "bg-background-tertiary text-text-muted border border-border hover:text-text-primary"
								}`}
							>
								{t(`chips.${c.id}`)}
							</button>
						))}
					</div>
				</div>
				{error && (
					<p className="px-5 pt-3 text-11px text-red-11">{error}</p>
				)}
				<div className="grid grid-cols-2 sm:grid-cols-3 gap-2 p-4 max-h-[60vh] overflow-y-auto">
					{kinds.map((k) => (
						<button
							key={k.slug}
							type="button"
							disabled={busy !== null}
							data-tour={`template-component-${k.slug}`}
							onClick={() => void pick(k.slug)}
							className="text-left rounded-xl border border-border bg-background-tertiary hover:border-violet-8/50 hover:bg-violet-10/5 p-3 transition-colors disabled:opacity-60"
						>
							<div className="text-12px font-semibold text-text-primary">
								{busy === k.slug ? t("inserting") : kindText(k.slug, "name", k.name)}
							</div>
							<div className="text-10px text-text-muted mt-1 line-clamp-2">
								{kindText(k.slug, "description", k.description)}
							</div>
							<div className="text-9px uppercase tracking-wider text-text-muted/80 mt-2">
								{t.has(`roles.${k.role}` as never) ? t(`roles.${k.role}` as never) : k.role}
							</div>
						</button>
					))}
				</div>
			</DialogContent>
		</Dialog>
	);
}
