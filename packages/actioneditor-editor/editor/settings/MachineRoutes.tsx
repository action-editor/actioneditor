import React from "react";
import { ArrowDown, ArrowUp } from "lucide-react";
import { useTranslations } from "use-intl";
import {
	type LinkedSpace,
	linkedSpaces,
	SPACES_CHANGED,
	setWorkOrder,
	setWorkPlaceOn,
	workOff,
	workOrder,
} from "@/lib/node-link/browser-spaces";
import { movePlace, PEER_WORK, type PeerWork, placeSpaceId, type WorkPlace } from "@/lib/node-link/router";
import { getEditorHost } from "@/packages/editor-host";

/**
 * "Where work runs" for the work the editor can send to the person's own
 * machines: one row per kind of
 * job, each an order of places, tried just in time. When a job comes up the
 * first place that can take it does; if it fails, the next one does. A place
 * can be turned off. Kept in this browser, guests included
 * (lib/node-link/browser-spaces.ts), because the Spaces are linked to this
 * browser's key.
 */
export const MachineRoutes: React.FC = () => {
	const t = useTranslations("aiModels.whereWorkRuns.machines");
	const cloud = getEditorHost().compute.cloud;
	const [, setTick] = React.useState(0);
	const [spaces, setSpaces] = React.useState<LinkedSpace[]>([]);
	React.useEffect(() => {
		const load = () => {
			setSpaces(linkedSpaces());
			setTick((n) => n + 1);
		};
		load();
		window.addEventListener(SPACES_CHANGED, load);
		return () => window.removeEventListener(SPACES_CHANGED, load);
	}, []);

	const name = (place: WorkPlace): string => {
		if (place === "device") return t("places.device");
		if (place === "cloud") return t("places.cloud");
		const id = placeSpaceId(place);
		const space = spaces.find((s) => s.nodeId === id);
		return t(space?.kind === "desktop" ? "places.desktop" : "places.space", { name: space?.name || id || "" });
	};
	const note = (place: WorkPlace): string | null => (place === "cloud" && !cloud ? t("notes.cloudNeedsAccount") : null);

	return (
		<div className="flex flex-col gap-3" data-testid="machine-routes">
			<p className="text-10px text-text-muted">{t("intro")}</p>
			{spaces.length === 0 ? <p className="text-10px text-text-muted">{t("noSpaces")}</p> : null}
			{PEER_WORK.map((work: PeerWork) => {
				const order = workOrder(work);
				const off = workOff(work);
				const label = t(`rows.${work}.label`);
				let n = 0;
				return (
					<fieldset key={work} className="rounded-lg border border-border/70 p-2.5" data-testid={`machine-row-${work}`}>
						<legend className="px-1 text-1 text-text-primary">{label}</legend>
						<div className="text-10px text-text-muted mb-2">{t(`rows.${work}.help`)}</div>
						<ol className="flex flex-col gap-1">
							{order.map((place, i) => {
								const used = !off.includes(place);
								if (used) n += 1;
								const why = note(place);
								const placeName = name(place);
								return (
									<li key={place} className="flex items-center gap-2">
										<input
											type="checkbox"
											checked={used}
											onChange={() => setWorkPlaceOn(work, place, !used)}
											aria-label={t("usePlace", { place: placeName, task: label })}
										/>
										<span className={`text-11px ${used ? "text-text-primary" : "text-text-muted"}`}>
											{used ? `${n}. ` : ""}
											{placeName}
										</span>
										{why && <span className="text-10px text-text-muted">{why}</span>}
										<span className="ml-auto flex gap-0.5">
											<button
												type="button"
												className="rounded p-0.5 text-text-muted hover:text-text-primary disabled:opacity-30"
												disabled={i === 0}
												onClick={() => setWorkOrder(work, movePlace(order, place, -1))}
												aria-label={t("moveUp", { place: placeName, task: label })}
											>
												<ArrowUp size={12} aria-hidden="true" />
											</button>
											<button
												type="button"
												className="rounded p-0.5 text-text-muted hover:text-text-primary disabled:opacity-30"
												disabled={i === order.length - 1}
												onClick={() => setWorkOrder(work, movePlace(order, place, 1))}
												aria-label={t("moveDown", { place: placeName, task: label })}
											>
												<ArrowDown size={12} aria-hidden="true" />
											</button>
										</span>
									</li>
								);
							})}
						</ol>
					</fieldset>
				);
			})}
			<p className="text-10px text-text-muted">{t("skipped")}</p>
		</div>
	);
};
