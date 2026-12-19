"use client";

import { publicSiteOrigin } from "@/lib/site/public-site";
import {
	ArrowDown,
	CheckCircle,
	ChevronDown,
	DollarSign,
	Filter,
	Globe,
	Info,
	Minus,
	Network,
	Plus,
	Scissors,
	Send,
	Target,
	Trash2,
	Users,
	Video,
	XCircle,
	Calculator,
} from "lucide-react";
import { useTranslations } from "use-intl";
import { Fragment, type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import type { SectionPageView } from "@/lib/pages/sections";
import type {
	UgcCoworkingSpace,
	UgcEvent,
	UgcInfluencer,
	UgcPlanData,
	UgcPlanRow,
} from "@/lib/social/ugc-plan";

// ---------------------------------------------------------------------------
// Save status
// ---------------------------------------------------------------------------

type SaveState = "idle" | "saving" | "saved" | "error";
interface SaveStatus {
	state: SaveState;
	message?: string;
}

function useSaveStatus() {
	const [status, setStatus] = useState<SaveStatus>({ state: "idle" });
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	const setSaving = useCallback(() => {
		if (timerRef.current) clearTimeout(timerRef.current);
		setStatus({ state: "saving" });
	}, []);
	const setSaved = useCallback(() => {
		if (timerRef.current) clearTimeout(timerRef.current);
		setStatus({ state: "saved" });
		timerRef.current = setTimeout(() => setStatus({ state: "idle" }), 1800);
	}, []);
	const setError = useCallback((message: string) => {
		if (timerRef.current) clearTimeout(timerRef.current);
		setStatus({ state: "error", message });
	}, []);

	useEffect(() => {
		return () => {
			if (timerRef.current) clearTimeout(timerRef.current);
		};
	}, []);

	return { status, setSaving, setSaved, setError };
}

function makeTrackedFetch(
	hooks: { setSaving: () => void; setSaved: () => void; setError: (m: string) => void },
	text: { failedHttp: (status: number) => string; networkError: string },
) {
	return async function trackedFetch(
		input: string,
		init?: RequestInit,
	): Promise<Response | null> {
		hooks.setSaving();
		try {
			const res = await fetch(input, init);
			if (!res.ok) {
				const body = (await res.clone().json().catch(() => ({}))) as { error?: string };
				hooks.setError(body.error ?? text.failedHttp(res.status));
				return res;
			}
			hooks.setSaved();
			return res;
		} catch (err) {
			hooks.setError(err instanceof Error ? err.message : text.networkError);
			return null;
		}
	};
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

const jsonHeaders = { "Content-Type": "application/json" } as const;

function formatNumber(n: number): string {
	if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
	if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
	return n.toFixed(0);
}

function craiMonthlyFee(users: number): number {
	if (users >= 2) return 97;
	return 39;
}

/** One line of a cost breakdown; repurposed lines stay out of the starting costs. */
interface CostItem {
	name: string;
	value: number;
	repurposed?: boolean;
}

// ---------------------------------------------------------------------------
// Defaults for new entities
// ---------------------------------------------------------------------------

function emptyInfluencer(): UgcInfluencer {
	return {
		name: "", city: "", country: "",
		ig: "", tt: "", yt: "", fb: "", li: "",
		pin: "", threads: "", upwork: "", fiverr: "",
		comments: "", ugcCost: 0, ugcCostType: "est", status: "pending",
	};
}

function emptyCoworking(): UgcCoworkingSpace {
	return {
		name: "", contact: "", email: "", phone: "", website: "", address: "",
		comments: "", qty: 0, shipping: 0, shippingType: "est",
		fee: 0, feeType: "est", status: "pending",
	};
}

function emptyEvent(): UgcEvent {
	return {
		name: "", email: "", phone: "", comments: "",
		qty: 0, shipping: 0, shippingType: "est",
		fee: 0, feeType: "est", status: "pending",
	};
}

// ---------------------------------------------------------------------------
// Main component
// ---------------------------------------------------------------------------

interface UgcClientProps {
	ugcId: string;
	initialPlan: UgcPlanRow | null;
	/** The site owner's order of the sections (lib/pages/entries.ts ugcPageView); today's layout when absent. */
	view?: SectionPageView | null;
}

export function UgcClient({ ugcId, initialPlan, view = null }: UgcClientProps) {
	const t = useTranslations("publicPages.ugcClient");
	const [plan, setPlan] = useState<UgcPlanRow | null>(initialPlan);
	const [planNotFound, setPlanNotFound] = useState(initialPlan === null);
	const [creating, setCreating] = useState(false);
	const [createError, setCreateError] = useState<string | null>(null);

	const refreshPlan = useCallback(async () => {
		try {
			const res = await fetch(`/api/ugc/${ugcId}`, { cache: "no-store" });
			if (res.status === 404) {
				setPlanNotFound(true);
				setPlan(null);
				return;
			}
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const data = (await res.json()) as UgcPlanRow;
			setPlan(data);
			setPlanNotFound(false);
		} catch (err) {
			console.error("[ugc] refreshPlan failed:", err);
		}
	}, [ugcId]);

	const createPlan = useCallback(async () => {
		setCreating(true);
		setCreateError(null);
		try {
			const res = await fetch(`/api/ugc/${ugcId}`, { method: "PUT" });
			if (!res.ok) {
				const body = (await res.json().catch(() => ({}))) as { error?: string };
				throw new Error(body.error ?? t("createFailedHttp", { status: res.status }));
			}
			await refreshPlan();
		} catch (err) {
			setCreateError(err instanceof Error ? err.message : t("createFailed"));
		} finally {
			setCreating(false);
		}
	}, [ugcId, refreshPlan, t]);

	if (planNotFound) {
		return (
			<NotFoundView
				ugcId={ugcId}
				creating={creating}
				createError={createError}
				onCreate={createPlan}
			/>
		);
	}

	if (!plan) {
		return (
			<div
				data-ugc-root
				className="min-h-screen bg-gray-2 flex items-center justify-center"
			>
				<p className="text-gray-11">{t("loading")}</p>
			</div>
		);
	}

	return (
		<UgcView ugcId={ugcId} plan={plan} setPlan={setPlan} view={view} />
	);
}

// ---------------------------------------------------------------------------
// Not found view
// ---------------------------------------------------------------------------

function NotFoundView({
	ugcId,
	creating,
	createError,
	onCreate,
}: {
	ugcId: string;
	creating: boolean;
	createError: string | null;
	onCreate: () => void;
}) {
	const t = useTranslations("publicPages.ugcClient");
	return (
		<div
			data-ugc-root
			className="min-h-screen bg-gray-2 flex items-center justify-center p-8"
		>
			<div className="max-w-lg w-full bg-gray-1 rounded-2xl shadow-sm border border-gray-6 p-8 text-center">
				<div className="mx-auto w-12 h-12 rounded-full bg-emerald-2 text-emerald-11 flex items-center justify-center mb-4">
					<Target className="w-6 h-6" />
				</div>
				<h1 className="text-5 font-bold text-gray-12 mb-1">{t("notFoundTitle", { ugcId })}</h1>
				<p className="text-2 text-gray-11 mb-6">
					{t("notFoundBody")}
				</p>
				{createError ? <p className="text-2 text-red-11 mb-4">{createError}</p> : null}
				<button
					type="button"
					onClick={onCreate}
					disabled={creating}
					className="bg-emerald-9 hover:bg-emerald-10 disabled:opacity-50 text-white font-semibold rounded-lg px-5 py-2.5"
				>
					{creating ? t("creating") : t("createPlan")}
				</button>
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// Main view
// ---------------------------------------------------------------------------

function UgcView({
	ugcId,
	plan,
	setPlan,
	view,
}: {
	ugcId: string;
	plan: UgcPlanRow;
	setPlan: React.Dispatch<React.SetStateAction<UgcPlanRow | null>>;
	view: SectionPageView | null;
}) {
	const t = useTranslations("publicPages.ugcClient");
	const fid = useId();
	const d = plan.data;

	// ---- Save status + tracked fetch ---
	const { status: saveStatus, setSaving, setSaved, setError } = useSaveStatus();
	const trackedFetch = useMemo(
		() =>
			makeTrackedFetch(
				{ setSaving, setSaved, setError },
				{
					failedHttp: (status) => t("saveFailedHttp", { status }),
					networkError: t("networkError"),
				},
			),
		[setSaving, setSaved, setError, t],
	);

	// ---- Debounced save ---
	const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
	const latestDataRef = useRef(d);
	latestDataRef.current = d;

	const saveData = useCallback(
		async (newData: UgcPlanData) => {
			const res = await trackedFetch(`/api/ugc/${ugcId}`, {
				method: "PATCH",
				headers: jsonHeaders,
				body: JSON.stringify({ data: newData }),
			});
			if (res?.ok) {
				const updated = (await res.json()) as UgcPlanRow;
				setPlan(updated);
			}
		},
		[ugcId, setPlan, trackedFetch],
	);

	const debouncedSave = useCallback(
		(newData: UgcPlanData) => {
			if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
			saveTimerRef.current = setTimeout(() => saveData(newData), 500);
		},
		[saveData],
	);

	// Helper to update a field on data and trigger debounced save
	const updateData = useCallback(
		(patch: Partial<UgcPlanData>) => {
			setPlan((prev) => {
				if (!prev) return prev;
				const newData = { ...prev.data, ...patch };
				debouncedSave(newData);
				return { ...prev, data: newData };
			});
		},
		[setPlan, debouncedSave],
	);

	const saveTitle = useCallback(
		async (title: string) => {
			const res = await trackedFetch(`/api/ugc/${ugcId}`, {
				method: "PATCH",
				headers: jsonHeaders,
				body: JSON.stringify({ title }),
			});
			if (res?.ok) {
				const updated = (await res.json()) as UgcPlanRow;
				setPlan(updated);
			}
		},
		[ugcId, setPlan, trackedFetch],
	);

	// Cleanup
	useEffect(() => {
		return () => {
			if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
		};
	}, []);

	// ---- Computed values ---
	const validInfluencersCount = d.influencers.filter((i) => i.status !== "rejected").length;
	const appsNeeded = d.appAcceptanceRate > 0
		? Math.max(d.targetInfluencers, validInfluencersCount) / (d.appAcceptanceRate / 100)
		: 0;

	const coworkingQty = d.coworking
		.filter((c) => c.status !== "rejected")
		.reduce((sum, c) => sum + c.qty, 0);
	const eventsQty = d.events
		.filter((e) => e.status !== "rejected")
		.reduce((sum, e) => sum + e.qty, 0);
	const totalAllocatedProducts =
		Math.max(d.targetInfluencers, validInfluencersCount) + coworkingQty + eventsQty;

	// Funnel metrics
	const totalClippingBudget = d.ugcClipping.budget + d.repurposedClipping.budget;
	const ugcViews = d.ugcClipping.cpm > 0
		? (d.ugcClipping.budget / d.ugcClipping.cpm) * 1000
		: 0;
	const repurposedViews = d.repurposedClipping.cpm > 0
		? (d.repurposedClipping.budget / d.repurposedClipping.cpm) * 1000
		: 0;
	const totalViews = ugcViews + repurposedViews;
	const clicks = totalViews * (d.funnel.ctr / 100);
	const lpViews = clicks * (d.funnel.lpConv / 100);
	const leads = d.funnelType === "leads" ? lpViews * (d.funnel.leadConv / 100) : lpViews;
	const salesBase = d.funnelType === "leads" ? leads : lpViews;
	const sales = salesBase * (d.funnel.saleConv / 100);
	const revenue = sales * d.productPrice;
	const totalInvestment = totalClippingBudget +
		(appsNeeded * d.adBudgetPerApp) +
		d.shippingPrice * Math.max(d.targetInfluencers, validInfluencersCount) +
		d.whopFee +
		craiMonthlyFee(d.craiUsers);
	const roi = totalInvestment > 0 ? ((revenue - totalInvestment) / totalInvestment) * 100 : 0;

	const funnelMetrics = { views: totalViews, clicks, lpViews, leads, sales, revenue, roi };

	// ---- Costs breakdown ---
	const computeCosts = () => {
		const actualItems: CostItem[] = [];
		const estimatedItems: CostItem[] = [];
		const startingItems: CostItem[] = [];

		// Shipping
		const shippingTotal = d.shippingPrice * Math.max(d.targetInfluencers, validInfluencersCount);
		if (shippingTotal > 0) {
			(d.shippingPriceType === "act" ? actualItems : estimatedItems).push({
				name: t("costCreatorShipping"), value: shippingTotal,
			});
		}

		// Ad Budget
		const adTotal = appsNeeded * d.adBudgetPerApp;
		if (adTotal > 0) {
			estimatedItems.push({ name: t("costAdBudget"), value: adTotal });
		}

		// Whop Fee
		if (d.whopFee > 0) {
			(d.whopFeeType === "act" ? actualItems : estimatedItems).push({
				name: t("costWhopFee"), value: d.whopFee,
			});
		}

		// Action Editor fee
		const craiFee = craiMonthlyFee(d.craiUsers);
		(d.craiFeeType === "act" ? actualItems : estimatedItems).push({
			name: t("costCrai"), value: craiFee,
		});

		// UGC Clipping
		if (d.ugcClipping.budget > 0) {
			const mgmtFee = d.ugcClipping.budget * (d.managementPercentage.ugc.val / 100);
			(d.managementPercentage.ugc.type === "act" ? actualItems : estimatedItems).push({
				name: t("costUgcBudget"), value: d.ugcClipping.budget,
			});
			if (mgmtFee > 0) {
				(d.managementPercentage.ugc.type === "act" ? actualItems : estimatedItems).push({
					name: t("costUgcMgmt"), value: mgmtFee,
				});
			}
		}

		// Repurposed Clipping
		if (d.repurposedClipping.budget > 0) {
			const mgmtFee = d.repurposedClipping.budget * (d.managementPercentage.repurposed.val / 100);
			(d.managementPercentage.repurposed.type === "act" ? actualItems : estimatedItems).push({
				name: t("costRepurposedBudget"), value: d.repurposedClipping.budget, repurposed: true,
			});
			if (mgmtFee > 0) {
				(d.managementPercentage.repurposed.type === "act" ? actualItems : estimatedItems).push({
					name: t("costRepurposedMgmt"), value: mgmtFee, repurposed: true,
				});
			}
		}

		// Influencer UGC Costs
		for (const inf of d.influencers) {
			if (inf.ugcCost > 0 && inf.status !== "rejected") {
				(inf.ugcCostType === "act" ? actualItems : estimatedItems).push({
					name: t("costUgcRate", { name: inf.name || t("unnamed") }), value: inf.ugcCost,
				});
			}
		}

		// Coworking
		for (const cw of d.coworking) {
			if (cw.status === "rejected") continue;
			const cwTotal = (cw.shipping + cw.fee) * cw.qty;
			if (cwTotal > 0) {
				const isAct = cw.shippingType === "act" && cw.feeType === "act";
				(isAct ? actualItems : estimatedItems).push({
					name: t("costCoworking", { name: cw.name || t("unnamed") }), value: cwTotal,
				});
			}
		}

		// Events
		for (const ev of d.events) {
			if (ev.status === "rejected") continue;
			const evTotal = (ev.shipping + ev.fee) * ev.qty;
			if (evTotal > 0) {
				const isAct = ev.shippingType === "act" && ev.feeType === "act";
				(isAct ? actualItems : estimatedItems).push({
					name: t("costEvent", { name: ev.name || t("unnamed") }), value: evTotal,
				});
			}
		}

		// Starting = actual + estimated, EXCLUDING repurposed campaign/management costs
		for (const item of [...actualItems, ...estimatedItems]) {
			if (!item.repurposed) {
				startingItems.push(item);
			}
		}

		const actual = actualItems.reduce((s, i) => s + i.value, 0);
		const estimated = estimatedItems.reduce((s, i) => s + i.value, 0);
		const starting = startingItems.reduce((s, i) => s + i.value, 0);
		const grandTotal = actual + estimated;

		return { actual, estimated, starting, grandTotal, actualItems, estimatedItems, startingItems };
	};
	const totals = computeCosts();

	// ---- State for forms ---
	const [showInfForm, setShowInfForm] = useState(false);
	const [newInf, setNewInf] = useState<UgcInfluencer>(emptyInfluencer());
	const [editingInfIndex, setEditingInfIndex] = useState(-1);
	const [infError, setInfError] = useState("");

	const [showCoworkingForm, setShowCoworkingForm] = useState(false);
	const [newCoworking, setNewCoworking] = useState<UgcCoworkingSpace>(emptyCoworking());
	const [editingCoworkingIndex, setEditingCoworkingIndex] = useState(-1);

	const [showEventForm, setShowEventForm] = useState(false);
	const [newEvent, setNewEvent] = useState<UgcEvent>(emptyEvent());
	const [editingEventIndex, setEditingEventIndex] = useState(-1);

	const [showActualCosts, setShowActualCosts] = useState(false);
	const [showEstimatedCosts, setShowEstimatedCosts] = useState(false);
	const [showStartingCosts, setShowStartingCosts] = useState(false);

	// ---- Influencer CRUD ---
	const saveInfluencer = () => {
		if (!newInf.name.trim()) {
			setInfError(t("creatorNameRequired"));
			return;
		}
		setInfError("");
		const updated = [...d.influencers];
		if (editingInfIndex > -1) {
			updated[editingInfIndex] = { ...newInf };
		} else {
			updated.push({ ...newInf });
		}
		updateData({ influencers: updated });
		setNewInf(emptyInfluencer());
		setEditingInfIndex(-1);
		setShowInfForm(false);
	};

	const editInfluencer = (index: number) => {
		setNewInf({ ...d.influencers[index] });
		setEditingInfIndex(index);
		setShowInfForm(true);
	};

	const resetInfForm = () => {
		setNewInf(emptyInfluencer());
		setEditingInfIndex(-1);
		setInfError("");
	};

	const setInfluencerStatus = (index: number, status: "approved" | "rejected") => {
		const updated = [...d.influencers];
		updated[index] = { ...updated[index], status: updated[index].status === status ? "pending" : status };
		updateData({ influencers: updated });
	};

	// ---- Coworking CRUD ---
	const saveCoworking = () => {
		if (!newCoworking.name.trim()) return;
		const updated = [...d.coworking];
		if (editingCoworkingIndex > -1) {
			updated[editingCoworkingIndex] = { ...newCoworking };
		} else {
			updated.push({ ...newCoworking });
		}
		updateData({ coworking: updated });
		setNewCoworking(emptyCoworking());
		setEditingCoworkingIndex(-1);
		setShowCoworkingForm(false);
	};

	const editCoworking = (index: number) => {
		setNewCoworking({ ...d.coworking[index] });
		setEditingCoworkingIndex(index);
		setShowCoworkingForm(true);
	};

	const resetCoworkingForm = () => {
		setNewCoworking(emptyCoworking());
		setEditingCoworkingIndex(-1);
	};

	const setCoworkingStatus = (index: number, status: "approved" | "rejected") => {
		const updated = [...d.coworking];
		updated[index] = { ...updated[index], status: updated[index].status === status ? "pending" : status };
		updateData({ coworking: updated });
	};

	// ---- Event CRUD ---
	const saveEvent = () => {
		if (!newEvent.name.trim()) return;
		const updated = [...d.events];
		if (editingEventIndex > -1) {
			updated[editingEventIndex] = { ...newEvent };
		} else {
			updated.push({ ...newEvent });
		}
		updateData({ events: updated });
		setNewEvent(emptyEvent());
		setEditingEventIndex(-1);
		setShowEventForm(false);
	};

	const editEvent = (index: number) => {
		setNewEvent({ ...d.events[index] });
		setEditingEventIndex(index);
		setShowEventForm(true);
	};

	const resetEventForm = () => {
		setNewEvent(emptyEvent());
		setEditingEventIndex(-1);
	};

	const setEventStatus = (index: number, status: "approved" | "rejected") => {
		const updated = [...d.events];
		updated[index] = { ...updated[index], status: updated[index].status === status ? "pending" : status };
		updateData({ events: updated });
	};

	// ---- Title ---
	const [localTitle, setLocalTitle] = useState(plan.title);
	useEffect(() => setLocalTitle(plan.title), [plan.title]);

	// Each section, by its type in lib/pages/sections.ts. The site's owner orders and hides them per column (/admin → Pages → Page kinds).
	const sectionViews: Record<string, () => ReactNode> = {
		"ugc-costs": () => (
			<section className="bg-gray-1 rounded-2xl shadow-sm border border-gray-6 p-8 md:p-10">
				<h2 className="text-15px font-bold text-gray-12 mb-8 pb-4 border-b border-gray-6 flex items-center">
					<DollarSign className="w-5 h-5 text-emerald-11 mr-2.5" /> {t("objectiveBudgeting")}
				</h2>

				<div className="space-y-8">
					{/* Campaign Goals */}
					<div className="border border-gray-6 rounded-2xl p-6 bg-gray-2/50 shadow-sm">
						<h3 className="text-14px font-bold text-gray-12 mb-5 flex items-center">
							<Target className="w-4 h-4 text-emerald-11 mr-2.5" /> {t("campaignGoals")}
						</h3>
						<div className="grid grid-cols-1 md:grid-cols-3 gap-6 mb-6">
							<div>
								<label htmlFor={`${fid}-product-name`} className="block text-13px font-bold text-gray-12 mb-1.5">{t("productName")}</label>
								<input id={`${fid}-product-name`}
									value={d.productName}
									onChange={(e) => updateData({ productName: e.target.value })}
									type="text"
									placeholder={t("productNamePlaceholder")}
									className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 focus:border-emerald-8 outline-none text-2 text-gray-12 transition-all"
								/>
							</div>
							<div>
								<label htmlFor={`${fid}-aov`} className="block text-13px font-bold text-gray-12 mb-1.5">{t("averageOrderValue")}</label>
								<div className="relative">
									<span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-10 font-medium">$</span>
									<input id={`${fid}-aov`}
										value={d.productPrice || ""}
										onChange={(e) => updateData({ productPrice: Number(e.target.value) || 0 })}
										type="number"
										placeholder="99.00"
										className="w-full pl-7 pr-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 focus:border-emerald-8 outline-none text-2 text-gray-12 transition-all"
									/>
								</div>
							</div>
							<div>
								<label htmlFor={`${fid}-margin`} className="block text-13px font-bold text-gray-12 mb-1.5">{t("profitMargin")}</label>
								<div className="relative">
									<input id={`${fid}-margin`}
										value={d.profitMargin || ""}
										onChange={(e) => updateData({ profitMargin: Number(e.target.value) || 0 })}
										type="number"
										placeholder="50"
										className="w-full pl-3 pr-7 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 focus:border-emerald-8 outline-none text-2 text-gray-12 transition-all"
									/>
									<span className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-10 font-medium">%</span>
								</div>
							</div>
						</div>
						<div className="grid grid-cols-1 md:grid-cols-2 gap-6 pt-6 border-t border-gray-6">
							<div>
								<label htmlFor={`${fid}-creators`} className="block text-13px font-bold text-gray-12 mb-1.5">{t("targetCreators")}</label>
								<div className="relative">
									<span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-10"><Users className="w-3.5 h-3.5" /></span>
									<input id={`${fid}-creators`}
										value={d.targetInfluencers || ""}
										onChange={(e) => updateData({ targetInfluencers: Number(e.target.value) || 0 })}
										type="number"
										placeholder="50"
										className="w-full pl-8 pr-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 focus:border-emerald-8 outline-none text-2 text-gray-12 transition-all"
									/>
								</div>
							</div>
							<div>
								<label htmlFor={`${fid}-acceptance`} className="block text-13px font-bold text-gray-12 mb-1.5">{t("acceptanceRate")}</label>
								<div className="relative">
									<input id={`${fid}-acceptance`}
										value={d.appAcceptanceRate || ""}
										onChange={(e) => updateData({ appAcceptanceRate: Number(e.target.value) || 0 })}
										type="number"
										placeholder="10"
										className="w-full pl-3 pr-7 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 focus:border-emerald-8 outline-none text-2 text-gray-12 transition-all"
									/>
									<span className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-10 font-medium">%</span>
								</div>
							</div>
						</div>
					</div>

					{/* Acquisition & Setup Costs */}
					<div className="border border-gray-6 rounded-2xl p-6 bg-gray-2/50 shadow-sm">
						<h3 className="text-14px font-bold text-gray-12 mb-5 flex items-center">
							<DollarSign className="w-4 h-4 text-emerald-11 mr-2.5" /> {t("acquisitionCosts")}
						</h3>
						<div className="grid grid-cols-1 md:grid-cols-2 gap-6 mb-6">
							<CostInput
								label={t("unitShippingCreator")}
								value={d.shippingPrice}
								onValueChange={(v) => updateData({ shippingPrice: v })}
								costType={d.shippingPriceType}
								onTypeChange={(t) => updateData({ shippingPriceType: t })}
							/>
							<div>
								<label htmlFor={`${fid}-budget-per-app`} className="block text-13px font-bold text-gray-12 mb-1.5">{t("budgetPerApplication")}</label>
								<div className="relative">
									<span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-10 font-medium">$</span>
									<input id={`${fid}-budget-per-app`}
										value={d.adBudgetPerApp || ""}
										onChange={(e) => updateData({ adBudgetPerApp: Number(e.target.value) || 0 })}
										type="number"
										className="w-full pl-7 pr-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 focus:border-emerald-8 outline-none text-2 text-gray-12 transition-all"
									/>
								</div>
							</div>
						</div>
						<div className="grid grid-cols-1 md:grid-cols-2 gap-6 pt-6 border-t border-gray-6">
							<CostInput
								label={t("costWhopFee")}
								value={d.whopFee}
								onValueChange={(v) => updateData({ whopFee: v })}
								costType={d.whopFeeType}
								onTypeChange={(t) => updateData({ whopFeeType: t })}
							/>
							<div className="flex flex-col">
								<label htmlFor={`${fid}-crai-users`} className="block text-13px font-bold text-gray-12 mb-1.5">{t("craiSoftwareFee")}</label>
								<div className="flex items-center space-x-2">
									<div className="relative flex-1">
										<select id={`${fid}-crai-users`}
											value={d.craiUsers}
											onChange={(e) => updateData({ craiUsers: Number(e.target.value) })}
											className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 appearance-none cursor-pointer pr-8 transition-all"
										>
											<option value={1}>{t("craiOneUser")}</option>
											<option value={5}>{t("craiFiveUsers")}</option>
										</select>
										<div className="pointer-events-none absolute inset-y-0 right-0 flex items-center px-3 text-gray-10">
											<ChevronDown className="w-3 h-3" />
										</div>
									</div>
									<select
										value={d.craiFeeType}
										onChange={(e) => updateData({ craiFeeType: e.target.value as "est" | "act" })}
										className="w-ui-85 py-2 px-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-13px font-medium text-gray-11 cursor-pointer transition-all hover:bg-gray-2"
									>
										<option value="est">{t("estimated")}</option>
										<option value="act">{t("actual")}</option>
									</select>
								</div>
							</div>
						</div>
					</div>

					{/* Info Box */}
					<div className="mt-8 p-5 bg-emerald-2/50 rounded-xl flex items-start gap-3 border border-emerald-5">
						<Info className="w-5 h-5 text-emerald-11 mt-0.5 shrink-0" />
						<div className="text-13px text-gray-12 leading-relaxed">
							{t.rich("infoBox", {
								target: Math.max(d.targetInfluencers, validInfluencersCount),
								rate: d.appAcceptanceRate,
								apps: appsNeeded.toFixed(0),
								perApp: d.adBudgetPerApp,
								adCost: (appsNeeded * d.adBudgetPerApp).toFixed(2),
								strong: (chunks) => <strong>{chunks}</strong>,
							})}
						</div>
					</div>
				</div>
			</section>
		),
		"ugc-creators": () => (
			<section className="bg-gray-1 rounded-2xl shadow-sm border border-gray-6 p-6">
				<div className="flex justify-between items-center mb-5 border-b border-gray-6 pb-3">
					<h2 className="text-15px font-bold text-gray-12 flex items-center">
						<Users className="w-5 h-5 text-emerald-11 mr-4" /> {t("potentialCreators")}
					</h2>
					<button
						onClick={() => { setShowInfForm(!showInfForm); if (showInfForm) resetInfForm(); }}
						className="px-4 py-2 bg-emerald-9 text-white rounded-lg hover:bg-emerald-10 transition-colors text-2 font-semibold flex items-center shadow-sm"
					>
						{showInfForm ? <Minus className="w-4 h-4 mr-2" /> : <Plus className="w-4 h-4 mr-2" />}
						{showInfForm ? t("closePanel") : t("addCreator")}
					</button>
				</div>

				{showInfForm && (
					<div className="bg-gray-2 p-5 rounded-xl border border-gray-6 mb-6 space-y-4">
						{infError && (
							<div className="bg-rose-2 border border-rose-6 text-rose-11 px-4 py-3 rounded-lg text-2 relative flex items-center">
								<span className="mr-2">⚠</span> {infError}
								<button onClick={() => setInfError("")} aria-label={t("close")} className="absolute right-3 top-3 text-rose-11 hover:text-rose-11">✕</button>
							</div>
						)}
						<div className="grid grid-cols-1 md:grid-cols-3 gap-4">
							<input value={newInf.name} onChange={(e) => setNewInf({ ...newInf, name: e.target.value })} placeholder={t("creatorNamePlaceholder")} className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg border-l-2 border-l-emerald-500 focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all" />
							<input value={newInf.city} onChange={(e) => setNewInf({ ...newInf, city: e.target.value })} placeholder={t("cityOptional")} className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all" />
							<input value={newInf.country} onChange={(e) => setNewInf({ ...newInf, country: e.target.value })} placeholder={t("countryOptional")} className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all" />
						</div>
						<div className="grid grid-cols-2 md:grid-cols-5 gap-4">
							{(["ig", "tt", "yt", "fb", "li", "pin", "threads", "upwork", "fiverr"] as const).map((key) => {
								const labels: Record<string, string> = {
									ig: "Instagram", tt: "TikTok", yt: "YouTube",
									fb: "Facebook", li: "LinkedIn", pin: "Pinterest",
									threads: "Threads", upwork: "Upwork", fiverr: "Fiverr",
								};
								return (
									<input
										key={key}
										value={newInf[key]}
										onChange={(e) => setNewInf({ ...newInf, [key]: e.target.value })}
										placeholder={t("socialUrl", { network: labels[key] })}
										className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all"
									/>
								);
							})}
						</div>
						<textarea
							value={newInf.comments}
							onChange={(e) => setNewInf({ ...newInf, comments: e.target.value })}
							placeholder={t("commentsPlaceholder")}
							className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all"
							rows={3}
						/>
						<div className="grid grid-cols-1 md:grid-cols-2 gap-5 mt-3 border-t border-gray-6 pt-4">
							<CostInput
								label={t("ugcContentRate")}
								value={newInf.ugcCost}
								onValueChange={(v) => setNewInf({ ...newInf, ugcCost: v })}
								costType={newInf.ugcCostType}
								onTypeChange={(t) => setNewInf({ ...newInf, ugcCostType: t })}
							/>
						</div>
						<div className="flex gap-3 pt-2 justify-end">
							{editingInfIndex > -1 && (
								<button onClick={() => { resetInfForm(); setShowInfForm(false); }} className="px-4 py-2 bg-gray-1 text-gray-11 border border-gray-6 rounded-lg hover:bg-gray-2 transition-colors text-2 font-medium">{t("cancel")}</button>
							)}
							<button onClick={saveInfluencer} className="px-5 py-2.5 bg-emerald-9 text-white rounded-lg hover:bg-emerald-10 transition-colors text-2 font-semibold flex items-center justify-center gap-2">
								<Send className="w-4 h-4" /> {editingInfIndex > -1 ? t("updateCreator") : t("submitCreator")}
							</button>
						</div>
					</div>
				)}

				{d.influencers.length === 0 && (
					<div className="text-center py-8 text-gray-10 text-2 italic">{t("noCreators")}</div>
				)}

				<div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
					{d.influencers.map((inf, index) => (
						<div key={index} className={`border rounded-xl p-5 bg-gray-1 group transition-all duration-200 ${inf.status === "rejected" ? "opacity-50 grayscale border-gray-6" : inf.status === "approved" ? "ring-1 ring-emerald-8 border-emerald-8" : "border-gray-6"}`}>
							<div className="flex justify-between items-start mb-3">
								<div>
									<h4 className="font-bold text-gray-12 text-15px">{inf.name || t("unnamed")}</h4>
									<p className="text-13px text-gray-11 mt-0.5">
										{inf.city}{inf.city && inf.country ? ", " : ""}{inf.country}
									</p>
									{inf.ugcCost > 0 && (
										<p className="text-13px font-semibold text-emerald-11 mt-2 flex items-center">
											<DollarSign className="w-3.5 h-3.5 mr-1" /> {t("rate", { cost: inf.ugcCost, type: inf.ugcCostType === "act" ? t("actual") : t("estimated") })}
										</p>
									)}
								</div>
								<div className="flex space-x-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity">
									<button onClick={() => editInfluencer(index)} className="text-gray-10 hover:text-gray-12 p-1.5 transition-colors" title={t("edit")}>
										<span className="text-2">✏️</span>
									</button>
									<button
										onClick={() => setInfluencerStatus(index, "approved")}
										className={`p-1.5 transition-colors ${inf.status === "approved" ? "text-emerald-11" : "text-gray-8 hover:text-emerald-11"}`}
									>
										<CheckCircle className="w-5 h-5" />
									</button>
									<button
										onClick={() => setInfluencerStatus(index, "rejected")}
										className={`p-1.5 transition-colors ${inf.status === "rejected" ? "text-rose-11" : "text-gray-8 hover:text-rose-11"}`}
									>
										<XCircle className="w-5 h-5" />
									</button>
								</div>
							</div>
							{inf.comments && (
								<div className="mt-3 mb-3 text-13px text-gray-11 bg-gray-2 p-3 rounded-lg border border-gray-5">{inf.comments}</div>
							)}
							<div className="flex flex-wrap gap-3 mt-4 border-t border-gray-5 pt-3">
								{inf.ig && <SocialLink href={inf.ig} label="IG" />}
								{inf.tt && <SocialLink href={inf.tt} label="TT" />}
								{inf.yt && <SocialLink href={inf.yt} label="YT" />}
								{inf.fb && <SocialLink href={inf.fb} label="FB" />}
								{inf.li && <SocialLink href={inf.li} label="LI" />}
								{inf.pin && <SocialLink href={inf.pin} label="Pin" />}
								{inf.threads && <SocialLink href={inf.threads} label="Th" />}
								{inf.upwork && <SocialLink href={inf.upwork} label="Up" />}
								{inf.fiverr && <SocialLink href={inf.fiverr} label="Fi" />}
							</div>
						</div>
					))}
				</div>
			</section>
		),
		"ugc-distribution": () => (
			<section className="bg-gray-1 rounded-2xl shadow-sm border border-gray-6 p-6">
				<h2 className="text-15px font-bold text-gray-12 mb-5 border-b border-gray-6 pb-3 flex items-center">
					<Network className="w-5 h-5 text-emerald-11 mr-2.5" /> {t("alternativeDistribution")}
				</h2>

				{/* Co-Working Spaces */}
				<div className="mb-10">
					<div className="flex justify-between items-center mb-4">
						<h3 className="font-semibold text-gray-12 text-14px">{t("coworkingHeading")}</h3>
						<button
							onClick={() => { setShowCoworkingForm(!showCoworkingForm); if (showCoworkingForm) resetCoworkingForm(); }}
							className="px-3 py-1.5 bg-emerald-9 text-white rounded-lg hover:bg-emerald-10 transition-colors text-1 font-semibold flex items-center shadow-sm"
						>
							{showCoworkingForm ? <Minus className="w-3 h-3 mr-1.5" /> : <Plus className="w-3 h-3 mr-1.5" />}
							{showCoworkingForm ? t("closePanel") : t("addSpace")}
						</button>
					</div>

					{showCoworkingForm && (
						<div className="bg-gray-2 p-5 rounded-xl border border-gray-6 mb-5">
							<div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
								<input value={newCoworking.name} onChange={(e) => setNewCoworking({ ...newCoworking, name: e.target.value })} placeholder={t("spaceNamePlaceholder")} className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg border-l-2 border-l-emerald-500 focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all" />
								<input value={newCoworking.contact} onChange={(e) => setNewCoworking({ ...newCoworking, contact: e.target.value })} placeholder={t("contactPerson")} className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all" />
								<input value={newCoworking.email} onChange={(e) => setNewCoworking({ ...newCoworking, email: e.target.value })} placeholder={t("email")} className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all" />
								<input value={newCoworking.phone} onChange={(e) => setNewCoworking({ ...newCoworking, phone: e.target.value })} placeholder={t("phoneNumber")} className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all" />
								<input value={newCoworking.website} onChange={(e) => setNewCoworking({ ...newCoworking, website: e.target.value })} placeholder={t("websiteUrl")} className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all" />
								<input value={newCoworking.address} onChange={(e) => setNewCoworking({ ...newCoworking, address: e.target.value })} placeholder={t("address")} className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all md:col-span-2" />
							</div>
							<textarea value={newCoworking.comments} onChange={(e) => setNewCoworking({ ...newCoworking, comments: e.target.value })} placeholder={t("commentsShortPlaceholder")} className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all mb-4" rows={3} />
							<div className="grid grid-cols-1 md:grid-cols-3 gap-5 mb-4 border-t border-gray-6 pt-4">
								<div>
									<label htmlFor={`${fid}-coworking-qty`} className="block text-13px font-bold text-gray-12 mb-1.5">{t("targetQuantity")}</label>
									<input id={`${fid}-coworking-qty`} value={newCoworking.qty || ""} onChange={(e) => setNewCoworking({ ...newCoworking, qty: Number(e.target.value) || 0 })} type="number" placeholder={t("egQuantity", { n: 50 })} className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg border-l-2 border-l-emerald-500 focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all" />
								</div>
								<CostInput label={t("unitShippingCost")} value={newCoworking.shipping} onValueChange={(v) => setNewCoworking({ ...newCoworking, shipping: v })} costType={newCoworking.shippingType} onTypeChange={(t) => setNewCoworking({ ...newCoworking, shippingType: t })} />
								<CostInput label={t("unitDistributionFee")} value={newCoworking.fee} onValueChange={(v) => setNewCoworking({ ...newCoworking, fee: v })} costType={newCoworking.feeType} onTypeChange={(t) => setNewCoworking({ ...newCoworking, feeType: t })} />
							</div>
							<div className="flex gap-3 justify-end">
								{editingCoworkingIndex > -1 && <button onClick={() => { resetCoworkingForm(); setShowCoworkingForm(false); }} className="px-4 py-2 bg-gray-1 text-gray-11 border border-gray-6 rounded-lg hover:bg-gray-2 transition-colors text-2 font-medium">{t("cancel")}</button>}
								<button onClick={saveCoworking} className="px-5 py-2.5 bg-emerald-9 text-white rounded-lg hover:bg-emerald-10 transition-colors text-2 font-semibold flex items-center gap-2">
									<Send className="w-4 h-4" /> {editingCoworkingIndex > -1 ? t("updateSpace") : t("submitSpace")}
								</button>
							</div>
						</div>
					)}

					{d.coworking.length === 0 && <div className="text-center py-4 text-gray-10 text-2 italic">{t("noCoworking")}</div>}
					<div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
						{d.coworking.map((cw, index) => (
							<div key={index} className={`border rounded-xl p-4 bg-gray-1 group ${cw.status === "rejected" ? "opacity-50 grayscale border-gray-6" : cw.status === "approved" ? "ring-1 ring-emerald-8 border-emerald-8" : "border-gray-6"}`}>
								<div className="flex justify-between items-start mb-2">
									<div>
										<h4 className="font-bold text-gray-12">{cw.name || t("unnamedSpace")}</h4>
										<p className="text-13px text-gray-11 mt-0.5">
											{cw.contact} {cw.contact && cw.website ? "•" : ""} {cw.website && <a href={cw.website} target="_blank" rel="noopener noreferrer" className="text-emerald-11 hover:underline">{t("website")}</a>}
										</p>
										<div className="mt-2">
											<span className="inline-block bg-emerald-2 text-emerald-11 px-2 py-0.5 rounded text-1 font-bold">{t("unitsTarget", { qty: cw.qty })}</span>
										</div>
									</div>
									<div className="flex space-x-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity">
										<button onClick={() => editCoworking(index)} className="text-gray-10 hover:text-gray-12 p-1.5"><span className="text-2">✏️</span></button>
										<button onClick={() => setCoworkingStatus(index, "approved")} className={`p-1.5 transition-colors ${cw.status === "approved" ? "text-emerald-11" : "text-gray-8 hover:text-emerald-11"}`}><CheckCircle className="w-5 h-5" /></button>
										<button onClick={() => setCoworkingStatus(index, "rejected")} className={`p-1.5 transition-colors ${cw.status === "rejected" ? "text-rose-11" : "text-gray-8 hover:text-rose-11"}`}><XCircle className="w-5 h-5" /></button>
									</div>
								</div>
								{cw.comments && <div className="mt-3 mb-2 text-13px text-gray-11 bg-gray-2 p-2.5 rounded border border-gray-5">{cw.comments}</div>}
								<div className="text-13px text-gray-11 border-t border-gray-5 pt-3 mt-3 flex justify-between items-center">
									<div>
										<span className="mr-3">{t("shipEach", { amount: cw.shipping })}</span>
										<span>{t("feeEach", { amount: cw.fee })}</span>
									</div>
									<span className="font-bold text-gray-12">{t("totalAmount", { amount: ((cw.shipping + cw.fee) * cw.qty).toFixed(2) })}</span>
								</div>
							</div>
						))}
					</div>
				</div>

				{/* Event Organizers */}
				<div>
					<div className="flex justify-between items-center mb-4">
						<h3 className="font-semibold text-gray-12 text-14px">{t("eventsHeading")}</h3>
						<button
							onClick={() => { setShowEventForm(!showEventForm); if (showEventForm) resetEventForm(); }}
							className="px-3 py-1.5 bg-emerald-9 text-white rounded-lg hover:bg-emerald-10 transition-colors text-1 font-semibold flex items-center shadow-sm"
						>
							{showEventForm ? <Minus className="w-3 h-3 mr-1.5" /> : <Plus className="w-3 h-3 mr-1.5" />}
							{showEventForm ? t("closePanel") : t("addOrganizer")}
						</button>
					</div>

					{showEventForm && (
						<div className="bg-gray-2 p-5 rounded-xl border border-gray-6 mb-5">
							<div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-4">
								<input value={newEvent.name} onChange={(e) => setNewEvent({ ...newEvent, name: e.target.value })} placeholder={t("organizerNamePlaceholder")} className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg border-l-2 border-l-emerald-500 focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all" />
								<input value={newEvent.email} onChange={(e) => setNewEvent({ ...newEvent, email: e.target.value })} placeholder={t("emailAddress")} className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all" />
								<input value={newEvent.phone} onChange={(e) => setNewEvent({ ...newEvent, phone: e.target.value })} placeholder={t("phoneNumber")} className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all" />
							</div>
							<textarea value={newEvent.comments} onChange={(e) => setNewEvent({ ...newEvent, comments: e.target.value })} placeholder={t("commentsShortPlaceholder")} className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all mb-4" rows={3} />
							<div className="grid grid-cols-1 md:grid-cols-3 gap-5 mb-4 border-t border-gray-6 pt-4">
								<div>
									<label htmlFor={`${fid}-event-qty`} className="block text-13px font-bold text-gray-12 mb-1.5">{t("targetQuantity")}</label>
									<input id={`${fid}-event-qty`} value={newEvent.qty || ""} onChange={(e) => setNewEvent({ ...newEvent, qty: Number(e.target.value) || 0 })} type="number" placeholder={t("egQuantity", { n: 100 })} className="w-full px-3 py-2 bg-gray-1 border border-gray-6 rounded-lg border-l-2 border-l-emerald-500 focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all" />
								</div>
								<CostInput label={t("unitShippingCost")} value={newEvent.shipping} onValueChange={(v) => setNewEvent({ ...newEvent, shipping: v })} costType={newEvent.shippingType} onTypeChange={(t) => setNewEvent({ ...newEvent, shippingType: t })} />
								<CostInput label={t("unitDistributionFee")} value={newEvent.fee} onValueChange={(v) => setNewEvent({ ...newEvent, fee: v })} costType={newEvent.feeType} onTypeChange={(t) => setNewEvent({ ...newEvent, feeType: t })} />
							</div>
							<div className="flex gap-3 justify-end">
								{editingEventIndex > -1 && <button onClick={() => { resetEventForm(); setShowEventForm(false); }} className="px-4 py-2 bg-gray-1 text-gray-11 border border-gray-6 rounded-lg hover:bg-gray-2 transition-colors text-2 font-medium">{t("cancel")}</button>}
								<button onClick={saveEvent} className="px-5 py-2.5 bg-emerald-9 text-white rounded-lg hover:bg-emerald-10 transition-colors text-2 font-semibold flex items-center gap-2">
									<Send className="w-4 h-4" /> {editingEventIndex > -1 ? t("updateOrganizer") : t("submitOrganizer")}
								</button>
							</div>
						</div>
					)}

					{d.events.length === 0 && <div className="text-center py-4 text-gray-10 text-2 italic">{t("noOrganizers")}</div>}
					<div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
						{d.events.map((ev, index) => (
							<div key={index} className={`border rounded-xl p-4 bg-gray-1 group ${ev.status === "rejected" ? "opacity-50 grayscale border-gray-6" : ev.status === "approved" ? "ring-1 ring-emerald-8 border-emerald-8" : "border-gray-6"}`}>
								<div className="flex justify-between items-start mb-2">
									<div>
										<h4 className="font-bold text-gray-12">{ev.name || t("unnamedOrganizer")}</h4>
										<p className="text-13px text-gray-11 mt-0.5">{ev.email} {ev.email && ev.phone ? "•" : ""} {ev.phone}</p>
										<div className="mt-2">
											<span className="inline-block bg-emerald-2 text-emerald-11 px-2 py-0.5 rounded text-1 font-bold">{t("unitsTarget", { qty: ev.qty })}</span>
										</div>
									</div>
									<div className="flex space-x-1 opacity-100 sm:opacity-0 sm:group-hover:opacity-100 transition-opacity">
										<button onClick={() => editEvent(index)} className="text-gray-10 hover:text-gray-12 p-1.5"><span className="text-2">✏️</span></button>
										<button onClick={() => setEventStatus(index, "approved")} className={`p-1.5 transition-colors ${ev.status === "approved" ? "text-emerald-11" : "text-gray-8 hover:text-emerald-11"}`}><CheckCircle className="w-5 h-5" /></button>
										<button onClick={() => setEventStatus(index, "rejected")} className={`p-1.5 transition-colors ${ev.status === "rejected" ? "text-rose-11" : "text-gray-8 hover:text-rose-11"}`}><XCircle className="w-5 h-5" /></button>
									</div>
								</div>
								{ev.comments && <div className="mt-3 mb-2 text-13px text-gray-11 bg-gray-2 p-2.5 rounded border border-gray-5">{ev.comments}</div>}
								<div className="text-13px text-gray-11 border-t border-gray-5 pt-3 mt-3 flex justify-between items-center">
									<div>
										<span className="mr-3">{t("shipEach", { amount: ev.shipping })}</span>
										<span>{t("feeEach", { amount: ev.fee })}</span>
									</div>
									<span className="font-bold text-gray-12">{t("totalAmount", { amount: ((ev.shipping + ev.fee) * ev.qty).toFixed(2) })}</span>
								</div>
							</div>
						))}
					</div>
				</div>
			</section>
		),
		"ugc-clipping": () => (
			<section className="bg-gray-1 rounded-2xl shadow-sm border border-gray-6 p-6">
				<h2 className="text-15px font-bold text-gray-12 mb-5 border-b border-gray-6 pb-3 flex items-center">
					<Video className="w-5 h-5 text-emerald-11 mr-2.5" /> {t("clippingCampaigns")}
				</h2>

				<div className="space-y-6">
					{/* UGC Creator Campaigns */}
					<div className="border border-gray-6 rounded-2xl p-6 bg-gray-2/50 shadow-sm">
						<h3 className="text-14px font-bold text-gray-12 mb-1 flex items-center">
							<Video className="w-4 h-4 text-emerald-11 mr-2.5" /> {t("ugcCreatorCampaigns")}
						</h3>
						<p className="text-12px text-gray-11 mb-5">{t("ugcCreatorCampaignsHint")}</p>
						<div className="grid grid-cols-1 md:grid-cols-3 gap-6">
							<div>
								<label htmlFor={`${fid}-ugc-budget`} className="block text-13px font-bold text-gray-12 mb-1.5">{t("campaignBudget")}</label>
								<div className="relative">
									<span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-10 font-medium">$</span>
									<input id={`${fid}-ugc-budget`} value={d.ugcClipping.budget || ""} onChange={(e) => updateData({ ugcClipping: { ...d.ugcClipping, budget: Number(e.target.value) || 0 } })} type="number" className="w-full pl-7 pr-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all" />
								</div>
							</div>
							<PercentInput
								label={t("managementFee")}
								value={d.managementPercentage.ugc.val}
								onValueChange={(v) => updateData({ managementPercentage: { ...d.managementPercentage, ugc: { ...d.managementPercentage.ugc, val: v } } })}
								costType={d.managementPercentage.ugc.type}
								onTypeChange={(t) => updateData({ managementPercentage: { ...d.managementPercentage, ugc: { ...d.managementPercentage.ugc, type: t } } })}
							/>
							<div>
								<label htmlFor={`${fid}-ugc-cpm`} className="block text-13px font-bold text-gray-12 mb-1.5">{t("estCpm")}</label>
								<div className="relative">
									<span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-10 font-medium">$</span>
									<input id={`${fid}-ugc-cpm`} value={d.ugcClipping.cpm || ""} onChange={(e) => updateData({ ugcClipping: { ...d.ugcClipping, cpm: Number(e.target.value) || 0 } })} type="number" step="0.1" className="w-full pl-7 pr-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all" />
								</div>
							</div>
						</div>
					</div>

					{/* Repurposed UGC Clipping */}
					<div className="border border-gray-6 rounded-2xl p-6 bg-gray-2/50 shadow-sm">
						<h3 className="text-14px font-bold text-gray-12 mb-1 flex items-center">
							<Scissors className="w-4 h-4 text-emerald-11 mr-2.5" /> {t("repurposedClipping")}
						</h3>
						<p className="text-12px text-gray-11 mb-5">{t("repurposedClippingHint")}</p>
						<div className="grid grid-cols-1 md:grid-cols-3 gap-6">
							<div>
								<label htmlFor={`${fid}-repurposed-budget`} className="block text-13px font-bold text-gray-12 mb-1.5">{t("campaignBudget")}</label>
								<div className="relative">
									<span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-10 font-medium">$</span>
									<input id={`${fid}-repurposed-budget`} value={d.repurposedClipping.budget || ""} onChange={(e) => updateData({ repurposedClipping: { ...d.repurposedClipping, budget: Number(e.target.value) || 0 } })} type="number" className="w-full pl-7 pr-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all" />
								</div>
							</div>
							<PercentInput
								label={t("managementFee")}
								value={d.managementPercentage.repurposed.val}
								onValueChange={(v) => updateData({ managementPercentage: { ...d.managementPercentage, repurposed: { ...d.managementPercentage.repurposed, val: v } } })}
								costType={d.managementPercentage.repurposed.type}
								onTypeChange={(t) => updateData({ managementPercentage: { ...d.managementPercentage, repurposed: { ...d.managementPercentage.repurposed, type: t } } })}
							/>
							<div>
								<label htmlFor={`${fid}-repurposed-cpm`} className="block text-13px font-bold text-gray-12 mb-1.5">{t("estCpm")}</label>
								<div className="relative">
									<span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-10 font-medium">$</span>
									<input id={`${fid}-repurposed-cpm`} value={d.repurposedClipping.cpm || ""} onChange={(e) => updateData({ repurposedClipping: { ...d.repurposedClipping, cpm: Number(e.target.value) || 0 } })} type="number" step="0.1" className="w-full pl-7 pr-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all" />
								</div>
							</div>
						</div>
					</div>
				</div>
			</section>
		),
		"ugc-allocation": () => (
			<section className="dark bg-gray-2 rounded-2xl shadow-sm border border-gray-6 p-6">
				<h2 className="text-15px font-bold text-emerald-11 mb-5 border-b border-gray-6 pb-3 flex items-center">
					<Target className="w-4 h-4 mr-2.5" /> {t("targetAllocation")}
				</h2>
				<div className="space-y-4 text-14px">
					<div className="flex justify-between items-center text-gray-11">
						<span>{t("contentCreators")}</span>
						<span className="font-bold text-gray-12">{Math.max(d.targetInfluencers, validInfluencersCount)}</span>
					</div>
					<div className="flex justify-between items-center text-gray-11">
						<span>{t("coworkingSpaces")}</span>
						<span className="font-bold text-gray-12">{coworkingQty}</span>
					</div>
					<div className="flex justify-between items-center text-gray-11">
						<span>{t("eventOrganizers")}</span>
						<span className="font-bold text-gray-12">{eventsQty}</span>
					</div>
					<div className="flex justify-between items-center border-t border-gray-6 pt-4 mt-2">
						<span className="font-medium text-gray-11">{t("totalProducts")}</span>
						<span className="font-bold text-5 text-gray-12">{totalAllocatedProducts}</span>
					</div>
				</div>
			</section>
		),
		"ugc-funnel": () => (
			<section className="bg-gray-1 rounded-2xl shadow-sm border border-gray-6 p-6">
				<h2 className="text-15px font-bold text-gray-12 mb-2 flex items-center">
					<Filter className="w-5 h-5 text-emerald-11 mr-2.5" /> {t("funnelRoi")}
				</h2>
				<p className="text-1 text-gray-11 mb-4">{t("funnelRoiHint")}</p>

				{/* Funnel Type Toggle */}
				<div className="flex gap-5 mb-6 pb-5 border-b border-gray-5">
					<label className="flex items-center gap-2 cursor-pointer text-13px font-bold text-gray-12 hover:text-emerald-11 transition-colors">
						<input type="radio" checked={d.funnelType === "leads"} onChange={() => updateData({ funnelType: "leads" })} className="accent-emerald-9 w-4 h-4" />
						{t("captureLeads")}
					</label>
					<label className="flex items-center gap-2 cursor-pointer text-13px font-bold text-gray-12 hover:text-emerald-11 transition-colors">
						<input type="radio" checked={d.funnelType === "sales"} onChange={() => updateData({ funnelType: "sales" })} className="accent-emerald-9 w-4 h-4" />
						{t("directToSales")}
					</label>
				</div>


				{/* Funnel Visualization */}
				<div className="flex flex-col items-center space-y-2">
					<FunnelStep label={t("estViewsMo")} value={formatNumber(funnelMetrics.views)} />
					<FunnelRateInput label="%" value={d.funnel.ctr} onChange={(v) => updateData({ funnel: { ...d.funnel, ctr: v } })} />
					<FunnelStep label={t("clicksMo")} value={formatNumber(funnelMetrics.clicks)} />
					<FunnelRateInput label="%" value={d.funnel.lpConv} onChange={(v) => updateData({ funnel: { ...d.funnel, lpConv: v } })} />
					<FunnelStep label={t("lpViewsMo")} value={formatNumber(funnelMetrics.lpViews)} />

					{d.funnelType === "leads" && (
						<>
							<FunnelRateInput label="%" value={d.funnel.leadConv} onChange={(v) => updateData({ funnel: { ...d.funnel, leadConv: v } })} />
							<FunnelStep label={t("leadsMo")} value={formatNumber(funnelMetrics.leads)} />
						</>
					)}

					<FunnelRateInput label="%" value={d.funnel.saleConv} onChange={(v) => updateData({ funnel: { ...d.funnel, saleConv: v } })} />

					<div className="w-full flex justify-between items-center p-3 border border-emerald-5 rounded-xl bg-emerald-2 shadow-sm">
						<span className="text-1 font-bold text-emerald-11 uppercase tracking-wider">{t("salesMo")}</span>
						<span className="text-4 font-bold text-emerald-11">{formatNumber(funnelMetrics.sales)}</span>
					</div>

					<div className="w-full grid grid-cols-2 gap-3 mt-4">
						<div className="flex flex-col justify-center items-center p-3 border border-emerald-9/30 rounded-xl bg-emerald-9 text-white shadow-sm">
							<span className="text-11px font-bold uppercase tracking-wider opacity-90 mb-1">{t("estRoi")}</span>
							<span className="text-5 font-bold">{funnelMetrics.roi.toFixed(0)}%</span>
						</div>
						<div className="flex flex-col justify-center items-center p-3 border border-emerald-9/30 rounded-xl bg-emerald-9 text-white shadow-sm">
							<span className="text-11px font-bold uppercase tracking-wider opacity-90 mb-1">{t("estSalesTotal")}</span>
							<span className="text-5 font-bold">${formatNumber(funnelMetrics.revenue)}</span>
						</div>
					</div>
				</div>
			</section>
		),
	};
	const layout = view?.layout ?? {
		main: ["ugc-costs", "ugc-creators", "ugc-distribution", "ugc-clipping"],
		side: ["ugc-allocation", "ugc-funnel"],
		full: [],
	};
	const draw = (types: string[]) => types.map((type) => <Fragment key={type}>{sectionViews[type]?.()}</Fragment>);

	return (
		<div data-ugc-root className="min-h-screen bg-gray-2 pb-12 font-sans text-gray-12">
			{/* Header */}
			<div className="max-w-[1400px] mx-auto px-4 pt-6 pb-2">
				<header className="bg-gray-1 rounded-2xl shadow-sm border border-gray-6 p-5 flex items-center justify-between">
					<div className="flex items-center gap-4 min-w-0 flex-1">
						<div className="w-11 h-11 rounded-full bg-emerald-9 flex items-center justify-center text-white font-bold text-15px shadow-sm shrink-0">
							UGC
						</div>
						<div className="min-w-0 flex-1">
							<div className="text-11px font-bold text-gray-10 uppercase tracking-wider mb-0.5">{t("headerLabel")}</div>
							<input
								type="text"
								placeholder={t("untitledPlan")}
								value={localTitle}
								onChange={(e) => setLocalTitle(e.target.value)}
								onBlur={() => {
									if (localTitle !== plan.title) saveTitle(localTitle);
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter") (e.target as HTMLInputElement).blur();
								}}
								className="w-full bg-transparent text-15px font-medium text-gray-11 leading-tight outline-none focus:ring-2 focus:ring-emerald-8 rounded px-1 -mx-1 placeholder:text-gray-8"
							/>
							<a
								href={`${publicSiteOrigin()}/ugc/${ugcId}`}
								target="_blank"
								rel="noopener noreferrer"
								className="text-11px text-gray-10 hover:text-emerald-11 mt-0.5 truncate block"
							>
								{publicSiteOrigin()}/ugc/{ugcId}
							</a>
						</div>
					</div>
					<div className="flex items-center gap-4 shrink-0">
						<SaveStatusPip status={saveStatus} />
					</div>
				</header>
			</div>

			<main className="max-w-[1400px] mx-auto px-4 py-4 grid grid-cols-1 lg:grid-cols-12 gap-6">
				{layout.main.length ? (
					<div className={`${layout.side.length ? "lg:col-span-8" : "lg:col-span-12"} space-y-6`}>{draw(layout.main)}</div>
				) : null}
				{layout.side.length ? (
					<div className={`${layout.main.length ? "lg:col-span-4" : "lg:col-span-12"} space-y-6`}>{draw(layout.side)}</div>
				) : null}
				{layout.full.length ? <div className="lg:col-span-12 space-y-6">{draw(layout.full)}</div> : null}
			</main>

			{/* Bottom Footer: Totals Dashboard */}
			<div className="bg-gray-1 border-t border-gray-6 py-8 mt-8">
				<div className="max-w-[1400px] mx-auto px-4 flex flex-col xl:flex-row justify-between items-center gap-6">
					<div className="flex items-center gap-4 w-full xl:w-auto justify-center xl:justify-start">
						<div className="bg-emerald-2 w-12 h-12 flex items-center justify-center rounded-xl shadow-sm border border-emerald-6/50">
							<Calculator className="w-5 h-5 text-emerald-11" />
						</div>
						<div>
							<h3 className="text-5 font-bold text-gray-12 tracking-tight">{t("distributionTotal")}</h3>
							<p className="text-13px text-gray-11 font-medium">{t("distributionTotalHint")}</p>
						</div>
					</div>

					<div className="flex flex-wrap items-center justify-center gap-4 md:gap-8 w-full xl:w-auto">
						{/* Actual Costs */}
						<CostPopover
							label={t("actualCosts")}
							icon={<CheckCircle className="w-3.5 h-3.5 text-emerald-11" />}
							total={totals.actual}
							items={totals.actualItems}
							isOpen={showActualCosts}
							onToggle={() => { setShowActualCosts(!showActualCosts); setShowEstimatedCosts(false); setShowStartingCosts(false); }}
							onClose={() => setShowActualCosts(false)}
						/>

						{/* Estimated Costs */}
						<CostPopover
							label={t("estimatedCosts")}
							icon={<span className="text-10px text-amber-11">~</span>}
							total={totals.estimated}
							items={totals.estimatedItems}
							isOpen={showEstimatedCosts}
							onToggle={() => { setShowEstimatedCosts(!showEstimatedCosts); setShowActualCosts(false); setShowStartingCosts(false); }}
							onClose={() => setShowEstimatedCosts(false)}
						/>

						{/* Starting Costs + Grand Total card */}
						<div className="border border-gray-6 rounded-xl p-4 flex flex-col items-center gap-2 min-w-ui-180 shadow-sm">
							<CostPopover
								label={t("startingCosts")}
								icon={<DollarSign className="w-3.5 h-3.5 text-emerald-11" />}
								total={totals.starting}
								items={totals.startingItems}
								isOpen={showStartingCosts}
								onToggle={() => { setShowStartingCosts(!showStartingCosts); setShowActualCosts(false); setShowEstimatedCosts(false); }}
								onClose={() => setShowStartingCosts(false)}
							/>
							<div className="border-t border-gray-6 pt-2 w-full text-center">
								<div className="text-11px font-bold text-emerald-11 uppercase tracking-widest mb-1">{t("grandTotal")}</div>
								<div className="text-6 font-black text-gray-12">${totals.grandTotal.toFixed(2)}</div>
							</div>
						</div>
					</div>
				</div>
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// Reusable sub-components
// ---------------------------------------------------------------------------

function SaveStatusPip({ status }: { status: SaveStatus }) {
	const t = useTranslations("publicPages.ugcClient");
	const styles: Record<SaveState, { dot: string; text: string; label: string }> = {
		idle: { dot: "bg-gray-5", text: "text-gray-10", label: t("autosaves") },
		saving: { dot: "bg-amber-9 animate-pulse", text: "text-amber-11", label: t("saving") },
		saved: { dot: "bg-emerald-9", text: "text-emerald-11", label: t("saved") },
		error: { dot: "bg-red-9", text: "text-red-11", label: status.message ?? t("saveFailed") },
	};
	const s = styles[status.state];
	return (
		<span
			className={`inline-flex items-center gap-2 text-1 font-medium ${s.text} max-w-ui-260 truncate`}
			title={status.state === "error" ? status.message : undefined}
		>
			<span className={`inline-block w-2 h-2 rounded-full ${s.dot}`} />
			{s.label}
		</span>
	);
}

function CostInput({
	label,
	value,
	onValueChange,
	costType,
	onTypeChange,
}: {
	label: string;
	value: number;
	onValueChange: (v: number) => void;
	costType: "est" | "act";
	onTypeChange: (t: "est" | "act") => void;
}) {
	const t = useTranslations("publicPages.ugcClient");
	const id = useId();
	return (
		<div>
			<label htmlFor={id} className="block text-13px font-bold text-gray-12 mb-1.5">{label}</label>
			<div className="flex items-center space-x-2">
				<div className="relative flex-1">
					<span className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-10 font-medium">$</span>
					<input id={id}
						value={value || ""}
						onChange={(e) => onValueChange(Number(e.target.value) || 0)}
						type="number"
						className="w-full pl-7 pr-3 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all"
					/>
				</div>
				<select
					value={costType}
					onChange={(e) => onTypeChange(e.target.value as "est" | "act")}
					className="w-ui-85 py-2 px-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-13px font-medium text-gray-11 cursor-pointer transition-all hover:bg-gray-2"
				>
					<option value="est">{t("estimated")}</option>
					<option value="act">{t("actual")}</option>
				</select>
			</div>
		</div>
	);
}

function PercentInput({
	label,
	value,
	onValueChange,
	costType,
	onTypeChange,
}: {
	label: string;
	value: number;
	onValueChange: (v: number) => void;
	costType: "est" | "act";
	onTypeChange: (t: "est" | "act") => void;
}) {
	const t = useTranslations("publicPages.ugcClient");
	const id = useId();
	return (
		<div>
			<label htmlFor={id} className="block text-13px font-bold text-gray-12 mb-1.5">{label}</label>
			<div className="flex items-center space-x-2">
				<div className="relative flex-1">
					<input id={id}
						value={value || ""}
						onChange={(e) => onValueChange(Number(e.target.value) || 0)}
						type="number"
						className="w-full pl-3 pr-7 py-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-2 text-gray-12 transition-all"
					/>
					<span className="absolute right-3 top-1/2 -translate-y-1/2 text-gray-10 font-medium">%</span>
				</div>
				<select
					value={costType}
					onChange={(e) => onTypeChange(e.target.value as "est" | "act")}
					className="w-ui-85 py-2 px-2 bg-gray-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-emerald-8 outline-none text-13px font-medium text-gray-11 cursor-pointer transition-all hover:bg-gray-2"
				>
					<option value="est">{t("estimated")}</option>
					<option value="act">{t("actual")}</option>
				</select>
			</div>
		</div>
	);
}

function FunnelStep({ label, value }: { label: string; value: string }) {
	return (
		<div className="w-full flex justify-between items-center p-3 border border-gray-6 rounded-xl bg-gray-1 shadow-sm">
			<span className="text-1 font-bold text-gray-11 uppercase tracking-wider">{label}</span>
			<span className="text-4 font-bold text-gray-12">{value}</span>
		</div>
	);
}

function FunnelRateInput({
	label,
	value,
	onChange,
}: {
	label: string;
	value: number;
	onChange: (v: number) => void;
}) {
	return (
		<div className="flex items-center space-x-2 text-1 font-semibold text-gray-10 bg-gray-2 border border-gray-6 rounded-full px-3 py-1">
			<ArrowDown className="w-3 h-3 text-emerald-11" />
			<input
				value={value || ""}
				onChange={(e) => onChange(Number(e.target.value) || 0)}
				type="number"
				step="0.1"
				className="w-12 bg-transparent text-center outline-none text-gray-12 font-bold text-1"
			/>
			<span>{label}</span>
		</div>
	);
}

function SocialLink({ href, label }: { href: string; label: string }) {
	return (
		<a
			href={href}
			target="_blank"
			rel="noopener noreferrer"
			className="text-1 text-gray-10 hover:text-emerald-11 transition-colors font-semibold border border-gray-6 rounded px-2 py-0.5 hover:border-emerald-7"
		>
			{label}
		</a>
	);
}

function CostPopover({
	label,
	icon,
	total,
	items,
	isOpen,
	onToggle,
	onClose,
	highlight,
}: {
	label: string;
	icon: React.ReactNode;
	total: number;
	items: CostItem[];
	isOpen: boolean;
	onToggle: () => void;
	onClose: () => void;
	highlight?: boolean;
}) {
	const t = useTranslations("publicPages.ugcClient");
	return (
		<div className="relative flex flex-col items-center xl:items-end">
			<button
				onClick={onToggle}
				className="text-11px font-bold text-gray-10 uppercase tracking-widest mb-1.5 flex items-center gap-1.5 hover:text-gray-12 transition-colors cursor-pointer"
			>
				{icon} {label}
				<ChevronDown className={`w-3 h-3 ml-0.5 transition-transform ${isOpen ? "rotate-180" : ""}`} />
			</button>
			<div className={`text-5 font-bold ${highlight ? "text-emerald-11" : "text-gray-11"}`}>
				${total.toFixed(2)}
			</div>

			{isOpen && (
				<div className="absolute bottom-full mb-3 right-1/2 translate-x-1/2 xl:right-0 xl:translate-x-0 w-ui-280 bg-gray-1 border border-gray-6 rounded-xl shadow-2xl z-50 overflow-hidden flex flex-col">
					<div className="bg-gray-2 border-b border-gray-5 px-4 py-2.5 flex justify-between items-center">
						<span className="text-11px font-bold text-gray-11 uppercase tracking-wider">{t("itemized", { label })}</span>
						<button onClick={onClose} aria-label={t("close")} className="text-gray-10 hover:text-gray-11">✕</button>
					</div>
					<div className="max-h-ui-300 overflow-y-auto p-2 space-y-0.5">
						{items.length === 0 && (
							<div className="text-center py-4 text-1 italic text-gray-10">{t("noCosts")}</div>
						)}
						{items.map((item, idx) => (
							<div key={idx} className="flex justify-between items-center px-3 py-2 hover:bg-gray-2 rounded-lg">
								<span className="text-13px text-gray-11 truncate mr-3" title={item.name}>{item.name}</span>
								<span className="text-13px font-semibold text-gray-12">${item.value.toFixed(2)}</span>
							</div>
						))}
					</div>
					<div className="bg-gray-2 border-t border-gray-5 px-4 py-3 flex justify-between items-center">
						<span className="text-13px font-bold text-gray-11">{t("total")}</span>
						<span className="text-14px font-black text-emerald-11">${total.toFixed(2)}</span>
					</div>
				</div>
			)}
		</div>
	);
}
