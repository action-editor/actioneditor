/**
 * The pipelines Product Lab can link an offer (or a calendar day) to: the
 * account's pipelines from the server, plus pipelines kept in this browser
 * (a guest's only ones). Template groups are created where the pipeline lives.
 */
import { useCallback, useEffect, useState } from "react";
import { LOCAL_PIPELINES_CHANGED_EVENT, isLocalPipelineId } from "@/lib/editor/session";
import { addVideoGroups, videoGroupsOf } from "@/lib/product-lab/pipeline-groups";
import type { ProductLabTemplateGroupLink } from "@/lib/product-lab";
import { listLocalPipelines, patchLocalPipeline, readLocalPipeline } from "../../services/local-pipelines";

export type OfferPipeline = {
	id: string;
	name: string;
	/** owner | editor | viewer; a pipeline in this browser is always owner. */
	role: string;
	local: boolean;
	groups: ProductLabTemplateGroupLink[];
};

export function canEditPipeline(p: OfferPipeline | null | undefined): boolean {
	return !!p && (p.role === "owner" || p.role === "editor");
}

export function useOfferPipelines(opts: { enabled: boolean; guest: boolean }) {
	const { enabled, guest } = opts;
	const [pipelines, setPipelines] = useState<OfferPipeline[]>([]);

	const reload = useCallback(async () => {
		const local: OfferPipeline[] = (await listLocalPipelines().catch(() => [])).map((row) => ({
			id: row.id,
			name: row.name,
			role: "owner",
			local: true,
			groups: videoGroupsOf(row.generation_settings),
		}));
		let remote: OfferPipeline[] = [];
		if (!guest) {
			try {
				const res = await fetch("/api/product-lab/pipelines", { credentials: "include" });
				const json = await res.json();
				if (res.ok) {
					remote = ((json.pipelines ?? []) as Omit<OfferPipeline, "local">[]).map((p) => ({ ...p, local: false }));
				}
			} catch {
				/* account pipelines stay out */
			}
		}
		setPipelines([...remote, ...local]);
	}, [guest]);

	useEffect(() => {
		if (!enabled) return;
		void reload();
		const onChange = () => void reload();
		window.addEventListener(LOCAL_PIPELINES_CHANGED_EVENT, onChange);
		return () => window.removeEventListener(LOCAL_PIPELINES_CHANGED_EVENT, onChange);
	}, [enabled, reload]);

	/** Add video template groups by name; returns the ones made. */
	const createGroups = useCallback(
		async (pipelineId: string, names: string[]): Promise<ProductLabTemplateGroupLink[]> => {
			if (isLocalPipelineId(pipelineId)) {
				const row = await readLocalPipeline(pipelineId);
				if (!row) throw new Error("That pipeline is no longer in this browser.");
				const added = addVideoGroups(row.generation_settings, names);
				if ("error" in added) throw new Error(added.error);
				await patchLocalPipeline(pipelineId, { generationSettings: { bulkGenerate: added.bulkGenerate } });
				setPipelines((prev) =>
					prev.map((p) =>
						p.id === pipelineId ? { ...p, groups: videoGroupsOf({ bulkGenerate: added.bulkGenerate }) } : p,
					),
				);
				return added.created;
			}
			const res = await fetch("/api/product-lab/pipelines", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ pipelineId, names }),
			});
			const json = await res.json();
			if (!res.ok) throw new Error(json.error ?? "Could not add template groups");
			setPipelines((prev) => prev.map((p) => (p.id === pipelineId ? { ...p, groups: json.groups ?? p.groups } : p)));
			return (json.created ?? []) as ProductLabTemplateGroupLink[];
		},
		[],
	);

	return { pipelines, reload, createGroups };
}
