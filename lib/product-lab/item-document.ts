/**
 * One stack item of an offer as a document for the built-in document editor: pages or a workbook,
 * laid out for the offer's product type (lib/document/from-plan.ts). The Product Lab panel calls
 * this in the tab and the server calls it for an agent's build (server-doc.ts), so both make the
 * same file. Pure: no I/O.
 */
import { documentKindForAsset, planToDocument, planToWorkbook } from "@/lib/document/from-plan";
import type { DocumentModel } from "@/lib/document/model/types";
import type { WorkbookModel } from "@/lib/document/sheet/types";
import type { ProductLabPlan, ProductLabStackItem } from "./types";

export type ItemDocument =
	| { ext: "pdf"; doc: DocumentModel; wb?: undefined }
	| { ext: "xlsx"; wb: WorkbookModel; doc?: undefined };

export function documentForItem(opts: {
	item: Pick<ProductLabStackItem, "kind" | "title" | "brief" | "role">;
	plan: ProductLabPlan | null;
	/** The offer's stack: a calendar day names the files it uses by their titles. */
	items?: ReadonlyArray<Pick<ProductLabStackItem, "id" | "title">>;
}): ItemDocument {
	const { item, plan } = opts;
	const sections = plan?.outline?.length ? plan.outline : [{ title: item.title, body: item.brief }];
	const kind = documentKindForAsset(item.kind, item.title, { productType: plan?.productType, role: item.role });
	if (!kind.sheet) {
		return { ext: "pdf", doc: planToDocument({ title: item.title, sections, kind: kind.pages ?? "checklist" }) };
	}
	const titleById = new Map((opts.items ?? []).map((i) => [i.id, i.title]));
	const wb = planToWorkbook({
		title: item.title,
		kind: kind.sheet,
		weeks: kind.sheet === "membership" || kind.sheet === "planner" ? sections : undefined,
		habits: sections.map((s) => s.title),
		calendar:
			kind.sheet === "calendar" && plan?.productType === "calendar"
				? {
						startWeekday: plan.calendar?.startWeekday ?? 0,
						days: (plan.outline ?? []).map((s, i) => ({
							day: s.day ?? i + 1,
							date: s.date,
							title: s.title,
							body: s.body,
							uses: [
								s.links?.pipelineName,
								...(s.links?.templateGroups ?? []).map((g) => g.name),
								...(s.links?.itemIds ?? []).map((id) => titleById.get(id)).filter(Boolean),
							]
								.filter(Boolean)
								.join(" · "),
						})),
					}
				: undefined,
	});
	return { ext: "xlsx", wb };
}
