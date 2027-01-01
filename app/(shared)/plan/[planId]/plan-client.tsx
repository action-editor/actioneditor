"use client";

import { publicSiteOrigin } from "@/lib/site/public-site";
import {
	ArrowDown,
	AtSign,
	BarChart,
	Bird,
	Briefcase,
	Calendar,
	Camera,
	ChevronDown,
	ChevronUp,
	Cloud,
	DollarSign,
	Globe,
	type LucideIcon,
	Megaphone,
	MessageCircle,
	Music,
	Pin,
	Plus,
	Scissors,
	Send,
	Share2,
	Smartphone,
	Store,
	Target,
	ThumbsDown,
	ThumbsUp,
	Trash2,
	TrendingUp,
	Video,
	ImageOff,
} from "lucide-react";
import { useFormatter, useTranslations } from "use-intl";
import { createContext, Fragment, type ReactNode, useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from "react";
import { PLAN_ANCHOR, PlanPageTools } from "@/components/pages/plan-page-tools";
import { WhoApproves } from "@/components/pages/plan-pipeline-parts";
import { ReportPage } from "@/components/pages/report-page";
import { SitePage } from "@/components/pages/site-page";
import { VisitorBlocks } from "@/components/pages/visitor-blocks";
import { PlanOffer } from "@/components/plans/plan-offer";
import { loadIdeaVideos } from "@/lib/business/client";
import { dayOfPlan } from "@/lib/business/client-plan";
import { guestSignInHref } from "@/lib/editor/session";
import { clientPlanSeed, fillWords, usualPipelineBlocks } from "@/lib/pages/client-plan-seed";
import { PROMOTION_KIND } from "@/lib/pages/kinds";
import { changePlan, addPlanLink, buyFromPlan, keepClaim, removePlanLink, sayOnPlan } from "@/lib/pages/plan-browser";
import { addBefore, withPipelineBlocks } from "@/lib/pages/plan-items";
import { PLAN_COMMENTS, type PlanVisitorSwitches, planVisitorRules, type SectionPageView, type VisitorRules } from "@/lib/pages/sections";
import type { BlockViewContext, PageBlock } from "@/lib/pages/types";
import type { PlanFound, PlanPageData, StartOffer } from "@/src/screens/shared-plan-server";
import {
	ALLOWED_MEDIA_KINDS,
	ALLOWED_OBJECTIVES,
	detectMediaKind,
	type FunnelRates,
	type MediaKind,
	type PromotionPlanCommentRow,
	type PromotionPlanComparison,
	type PromotionPlanContentRow,
	type PromotionPlanDetail,
	type PromotionPlanPlatformRow,
	type PromotionPlanRow,
	sanitiseComparison,
} from "@/lib/social/promotion-plan";

// ---------------------------------------------------------------------------
// Static config
// ---------------------------------------------------------------------------

const PLATFORMS: ReadonlyArray<{ name: string; icon: LucideIcon; type: "vertical" | "feed" | "visual" }> = [
	{ name: "TikTok", icon: Music, type: "vertical" },
	{ name: "Instagram", icon: Camera, type: "vertical" },
	{ name: "YouTube", icon: Video, type: "vertical" },
	{ name: "LinkedIn", icon: Briefcase, type: "feed" },
	{ name: "Facebook", icon: Globe, type: "feed" },
	{ name: "X", icon: Bird, type: "feed" },
	{ name: "Threads", icon: AtSign, type: "feed" },
	{ name: "Pinterest", icon: Pin, type: "visual" },
	{ name: "Reddit", icon: MessageCircle, type: "feed" },
	{ name: "Google Business", icon: Store, type: "feed" },
	{ name: "Bluesky", icon: Cloud, type: "feed" },
];

/** Message key for each stored objective value (the value itself stays English in the DB). */
const OBJECTIVE_KEYS: Record<string, string> = {
	Sales: "sales",
	Leads: "leads",
	"Landing Page Views": "landingPageViews",
	Clicks: "clicks",
	Views: "views",
};

// ---------------------------------------------------------------------------
// Detail helpers
// ---------------------------------------------------------------------------

interface PlanApiResponse extends PromotionPlanDetail {
	isAdmin: boolean;
	viewer: { user_id: string; email: string } | null;
}

const jsonHeaders = { "Content-Type": "application/json" } as const;

// ---------------------------------------------------------------------------
// Save status — surfaced as a small pip in the header so the user always
// knows whether their last edit reached the database. We expose a tiny
// hook + a `trackedFetch` factory rather than an entire context: the
// pattern is dead-simple and there's only one place that consumes it.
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
		// Auto-fade back to idle so the pip doesn't permanently say "Saved".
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

/**
 * Wraps `fetch` so every save call updates the global save pip and
 * surfaces a friendly error message to the user instead of failing
 * silently. Returns the raw Response so callers can still inspect the
 * body / status as before.
 */
function makeTrackedFetch(
	hooks: { setSaving: () => void; setSaved: () => void; setError: (m: string) => void },
	messages: { saveFailedHttp: (status: number) => string; networkError: string },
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
				hooks.setError(body.error ?? messages.saveFailedHttp(res.status));
				return res;
			}
			hooks.setSaved();
			return res;
		} catch (err) {
			hooks.setError(err instanceof Error ? err.message : messages.networkError);
			return null;
		}
	};
}

/**
 * Fractional-position math for ordered lists. Returns the new position
 * to assign when the item at `idx` moves one slot in `direction`, or
 * `null` if the move would be a no-op (already at the edge). The list
 * MUST be sorted by position before calling.
 */
function computeReorderPosition<T extends { position: number }>(
	items: ReadonlyArray<T>,
	idx: number,
	direction: "up" | "down",
): number | null {
	if (direction === "up") {
		if (idx <= 0) return null;
		const prev = items[idx - 1];
		const prevPrev = items[idx - 2];
		return prevPrev ? (prevPrev.position + prev.position) / 2 : prev.position - 1;
	}
	if (idx >= items.length - 1) return null;
	const next = items[idx + 1];
	const nextNext = items[idx + 2];
	return nextNext ? (next.position + nextNext.position) / 2 : next.position + 1;
}

/**
 * Translate a YouTube / Vimeo / generic URL to something safe to drop
 * into an `<iframe src>`. Returns the original URL when we can't
 * recognise the host (the iframe will simply 404 / refuse — but the
 * raw URL is also surfaced in the editor so the user can fix it).
 */
function toEmbedSrc(url: string): string {
	const u = url.trim();
	if (!u) return "";
	// youtu.be/<id>
	const ytShort = u.match(/^https?:\/\/youtu\.be\/([\w-]{6,})/i);
	if (ytShort) return `https://www.youtube.com/embed/${ytShort[1]}`;
	// youtube.com/watch?v=<id>
	const ytWatch = u.match(/[?&]v=([\w-]{6,})/);
	if (/youtube\.com\/watch/i.test(u) && ytWatch) {
		return `https://www.youtube.com/embed/${ytWatch[1]}`;
	}
	// already an /embed/ URL
	if (/youtube\.com\/embed\//i.test(u)) return u;
	// vimeo.com/<id>
	const vimeo = u.match(/^https?:\/\/(?:www\.)?vimeo\.com\/(\d+)/i);
	if (vimeo) return `https://player.vimeo.com/video/${vimeo[1]}`;
	if (/player\.vimeo\.com\/video\//i.test(u)) return u;
	return u;
}

// ---------------------------------------------------------------------------
// Component
// ---------------------------------------------------------------------------

interface PlanClientProps {
	planId: string;
	/** `view`: the site owner's settings for promotion plans (lib/pages/entries.ts promotionPageView): section order, what visitors may add, their blocks. Null: there is no plan at this address yet. */
	found: (PlanFound & { view: SectionPageView }) | null;
	/** What starting one comes with, while there is none. */
	offer?: StartOffer;
	/** Has `found` given again with what the server knows now. The page stays, with all that goes on in it. */
	onNews?: () => void;
}

/** Whether the viewer changes the plan, or only reads it, comments and answers. */
const CanEditContext = createContext(true);

/** Whether the viewer approves and rejects here, and what to say to one who does not. */
const ApprovalContext = createContext<Parameters<typeof WhoApproves>[0]["plan"]>({ approve: true, approvers: "link", pipeline: null, signedIn: true, signInHref: "" });

/** What visitors may add here (/admin → Pages → Page kinds); everything, as before, when the page has no settings. */
const VisitorRulesContext = createContext<VisitorRules>({ comments: true, contentRows: true, blocks: [] });

export function PlanClient({ planId, found, offer, onNews = () => window.location.reload() }: PlanClientProps) {
	const [detail, setDetail] = useState<PromotionPlanDetail | null>(found?.detail ?? null);

	const refreshDetail = useCallback(async () => {
		try {
			const res = await fetch(`/api/plan/${planId}`, { cache: "no-store" });
			if (res.status === 404) {
				setDetail(null);
				return;
			}
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			const data = (await res.json()) as PlanApiResponse;
			setDetail({
				plan: data.plan,
				platforms: data.platforms,
				content: data.content,
				planComments: data.planComments,
				contentComments: data.contentComments,
				template: data.template,
			});
		} catch (err) {
			console.error("[plan] refreshDetail failed:", err);
		}
	}, [planId]);

	if (!found || !detail) return <StartPlan planId={planId} offer={offer ?? { signedIn: found?.page.signedIn ?? false, free: false }} />;

	const { view, page } = found;
	const { approve, approvers, pipeline, signedIn } = page;
	return (
		<VisitorRulesContext.Provider
			value={
				view.siteVisitors
					? planVisitorRules(view.siteVisitors, detail.plan.visitors)
					: (view.visitors ?? { comments: true, contentRows: true, blocks: [] })
			}
		>
			<CanEditContext.Provider value={page.edit}>
				<ApprovalContext.Provider value={{ approve, approvers, pipeline, signedIn, signInHref: guestSignInHref({ next: `/plan/${planId}` }) }}>
					<PlanView planId={planId} detail={detail} setDetail={setDetail} refreshDetail={refreshDetail} view={view} page={page} onNews={onNews} />
				</ApprovalContext.Provider>
			</CanEditContext.Provider>
		</VisitorRulesContext.Provider>
	);
}

// ---------------------------------------------------------------------------
// An address without a plan: anyone may start one
// ---------------------------------------------------------------------------

function StartPlan({ planId, offer }: { planId: string; offer: StartOffer }) {
	const t = useTranslations("publicPages.planClient");
	const [state, setState] = useState<{ busy: boolean; problem: string }>({ busy: false, problem: "" });

	async function start() {
		setState({ busy: true, problem: "" });
		try {
			const res = await fetch(`/api/plan/${planId}`, { method: "PUT" });
			const body = (await res.json().catch(() => ({}))) as { error?: string; claim?: string };
			if (!res.ok) throw new Error(body.error ?? t("createFailedHttp", { status: res.status }));
			if (body.claim) keepClaim(planId, body.claim);
			// Loaded anew: what its maker may do with the page comes with it.
			window.location.reload();
		} catch (err) {
			setState({ busy: false, problem: err instanceof Error ? err.message : t("createFailed") });
		}
	}

	return (
		<div data-plan-root className="flex min-h-screen items-center justify-center bg-gray-2 p-6">
			<main className="w-full max-w-lg rounded-2xl border border-gray-6 bg-gray-1 p-8 text-center shadow-sm">
				<div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-emerald-2 text-emerald-11">
					<Target className="h-6 w-6" aria-hidden />
				</div>
				<h1 className="mb-1 break-words text-5 font-bold text-gray-12">{t("notFound.title", { planId })}</h1>
				<p className="mb-6 text-2 text-gray-11">{t(offer.signedIn ? "notFound.bodyMine" : "notFound.body")}</p>
				{state.problem ? (
					<p role="alert" className="mb-4 text-2 text-red-11">
						{state.problem}
					</p>
				) : null}
				<button type="button" onClick={() => void start()} disabled={state.busy} className="rounded-lg bg-emerald-700 px-5 py-2.5 font-semibold text-white hover:bg-emerald-800 disabled:opacity-50">
					{t(state.busy ? "notFound.creating" : "notFound.create")}
				</button>
				<PlanOffer offer={offer} path={`/plan/${planId}`} />
			</main>
		</div>
	);
}

// ---------------------------------------------------------------------------
// Main view
// ---------------------------------------------------------------------------

interface PlanViewProps {
	planId: string;
	detail: PromotionPlanDetail;
	setDetail: React.Dispatch<React.SetStateAction<PromotionPlanDetail | null>>;
	refreshDetail: () => Promise<void>;
	view: SectionPageView;
	page: PlanPageData;
	onNews: () => void;
}

function PlanView({ planId, detail, setDetail, refreshDetail, view, page: loaded, onNews }: PlanViewProps) {
	const { plan } = detail;
	const t = useTranslations("publicPages.planClient");
	const seedWords = useTranslations("clientPlans.page");
	const format = useFormatter();
	const [page, setPage] = useState(loaded);
	const [ideaVideos, setIdeaVideos] = useState<BlockViewContext["ideaVideos"]>();
	const readVideos = useCallback(() => {
		// Without them the ideas are there as before.
		loadIdeaVideos(planId).then((got) => setIdeaVideos({ ...got, plan: planId }), () => undefined);
	}, [planId]);
	useEffect(() => {
		setPage(loaded);
		if (loaded.edit && loaded.signedIn && loaded.research) readVideos();
	}, [loaded, readVideos]);
	/** The blocks being edited. */
	const [draft, setDraft] = useState<PageBlock[] | null>(null);
	/** Whoever makes the page is told what an empty block waits for, unless it is ready for somebody new: it then reads to them as it does to its reader. */
	const waits = page.edit && (draft !== null || page.client === null || page.stage === "client" || page.research === null);
	const [pageSaved, setPageSaved] = useState(false);

	// ---- Save status pip + tracked fetch -------------------------------
	const { status: saveStatus, setSaving, setSaved, setError } = useSaveStatus();
	const trackedFetch = useMemo(
		() =>
			makeTrackedFetch(
				{ setSaving, setSaved, setError },
				{
					saveFailedHttp: (status) => t("saveFailedHttp", { status }),
					networkError: t("networkError"),
				},
			),
		[setSaving, setSaved, setError, t],
	);

	// ---- Plan-level edits ----------------------------------------------
	const patchPlan = useCallback(
		async (patch: Partial<PromotionPlanRow>) => {
			const res = await trackedFetch(`/api/plan/${planId}`, {
				method: "PATCH",
				headers: jsonHeaders,
				body: JSON.stringify(patch),
			});
			if (!res || !res.ok) return;
			const data = (await res.json()) as PlanApiResponse;
			setDetail({
				plan: data.plan,
				platforms: data.platforms,
				content: data.content,
				planComments: data.planComments,
				contentComments: data.contentComments,
				template: data.template,
			});
		},
		[planId, setDetail, trackedFetch],
	);

	// ---- Comments -------------------------------------------------------
	const [planCommentDraft, setPlanCommentDraft] = useState("");
	const submitPlanComment = useCallback(async () => {
		const text = planCommentDraft.trim();
		if (!text) return;
		const res = await trackedFetch(`/api/plan/${planId}/comments`, {
			method: "POST",
			headers: jsonHeaders,
			body: JSON.stringify({ body: text }),
		});
		if (!res || !res.ok) return;
		const row = (await res.json()) as PromotionPlanCommentRow;
		setPlanCommentDraft("");
		setDetail((prev) => (prev ? { ...prev, planComments: [...prev.planComments, row] } : prev));
	}, [planCommentDraft, planId, setDetail, trackedFetch]);

	const submitContentComment = useCallback(
		async (contentId: string, kind: "post" | "ad", body: string) => {
			const text = body.trim();
			if (!text) return;
			const res = await trackedFetch(`/api/plan/${planId}/comments`, {
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({ body: text, content_id: contentId, kind }),
			});
			if (!res || !res.ok) return;
			const row = (await res.json()) as PromotionPlanCommentRow;
			setDetail((prev) => {
				if (!prev) return prev;
				const next = { ...prev.contentComments };
				const bucket = (next[contentId] = { ...(next[contentId] ?? { post: [], ad: [] }) });
				if (kind === "post") bucket.post = [...bucket.post, row];
				else bucket.ad = [...bucket.ad, row];
				return { ...prev, contentComments: next };
			});
		},
		[planId, setDetail, trackedFetch],
	);

	// ---- Platforms ------------------------------------------------------
	const addPlatform = useCallback(
		async (name: string) => {
			const res = await trackedFetch(`/api/plan/${planId}/platforms`, {
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({ name, followers: 0 }),
			});
			if (!res || !res.ok) return;
			const row = (await res.json()) as PromotionPlanPlatformRow;
			setDetail((prev) => (prev ? { ...prev, platforms: [...prev.platforms, row] } : prev));
		},
		[planId, setDetail, trackedFetch],
	);

	const removePlatform = useCallback(
		async (id: string) => {
			// Confirmation is handled inline in the UI (`ConfirmIconButton`)
			// because the page is often rendered inside an iframe whose
			// sandbox blocks native window.confirm() / window.alert() dialogs.
			const res = await trackedFetch(`/api/plan/${planId}/platforms/${id}`, {
				method: "DELETE",
			});
			if (!res || !res.ok) return;
			setDetail((prev) =>
				prev
					? {
							...prev,
							platforms: prev.platforms.filter((p) => p.id !== id),
							content: prev.content.filter((c) => c.platform_id !== id),
						}
					: prev,
			);
		},
		[planId, setDetail, trackedFetch],
	);

	const updatePlatform = useCallback(
		async (id: string, patch: { name?: string; followers?: number; position?: number }) => {
			const res = await trackedFetch(`/api/plan/${planId}/platforms/${id}`, {
				method: "PATCH",
				headers: jsonHeaders,
				body: JSON.stringify(patch),
			});
			if (!res || !res.ok) return;
			const row = (await res.json()) as PromotionPlanPlatformRow;
			setDetail((prev) =>
				prev
					? {
							...prev,
							platforms: prev.platforms
								.map((p) => (p.id === id ? row : p))
								.sort((a, b) => a.position - b.position),
						}
					: prev,
			);
		},
		[planId, setDetail, trackedFetch],
	);

	// ---- Content --------------------------------------------------------
	const addContent = useCallback(
		async (platformId: string) => {
			const res = await trackedFetch(`/api/plan/${planId}/content`, {
				method: "POST",
				headers: jsonHeaders,
				body: JSON.stringify({ platform_id: platformId, is_post: true, is_ad: false }),
			});
			if (!res || !res.ok) return;
			const row = (await res.json()) as PromotionPlanContentRow;
			setDetail((prev) => (prev ? { ...prev, content: [...prev.content, row] } : prev));
		},
		[planId, setDetail, trackedFetch],
	);

	const updateContent = useCallback(
		async (id: string, patch: Partial<PromotionPlanContentRow>) => {
			const res = await trackedFetch(`/api/plan/${planId}/content/${id}`, {
				method: "PATCH",
				headers: jsonHeaders,
				body: JSON.stringify(patch),
			});
			if (!res || !res.ok) return;
			const row = (await res.json()) as PromotionPlanContentRow;
			setDetail((prev) =>
				prev
					? {
							...prev,
							content: prev.content
								.map((c) => (c.id === id ? row : c))
								.sort((a, b) => a.position - b.position),
						}
					: prev,
			);
		},
		[planId, setDetail, trackedFetch],
	);

	const removeContent = useCallback(
		async (id: string) => {
			// Confirmation handled inline (see removePlatform comment).
			const res = await trackedFetch(`/api/plan/${planId}/content/${id}`, { method: "DELETE" });
			if (!res || !res.ok) return;
			setDetail((prev) =>
				prev ? { ...prev, content: prev.content.filter((c) => c.id !== id) } : prev,
			);
		},
		[planId, setDetail, trackedFetch],
	);

	// ---- An idea of the research becomes a post to approve ---------------
	const latest = useRef(detail);
	latest.current = detail;
	const adding = useRef<Promise<unknown>>(Promise.resolve());
	const addIdea: NonNullable<BlockViewContext["addIdea"]> = (idea) => {
		// One at a time, so two ideas for a platform the plan does not have yet share one.
		const next = adding.current.then(async () => {
			const name = PLATFORMS.find((p) => p.name.toLowerCase() === idea.platform.toLowerCase())?.name ?? latest.current.platforms[0]?.name ?? "Instagram";
			let platform = latest.current.platforms.find((p) => p.name === name);
			if (!platform) {
				const made = await trackedFetch(`/api/plan/${planId}/platforms`, { method: "POST", headers: jsonHeaders, body: JSON.stringify({ name, followers: 0 }) });
				if (!made?.ok) return false;
				platform = (await made.json()) as PromotionPlanPlatformRow;
				latest.current = { ...latest.current, platforms: [...latest.current.platforms, platform] };
				setDetail(latest.current);
			}
			const res = await trackedFetch(`/api/plan/${planId}/content`, { method: "POST", headers: jsonHeaders, body: JSON.stringify({ platform_id: platform.id, is_post: true, is_ad: false, title: idea.title, body: idea.body }) });
			if (!res?.ok) return false;
			latest.current = { ...latest.current, content: [...latest.current.content, (await res.json()) as PromotionPlanContentRow] };
			setDetail(latest.current);
			return true;
		});
		adding.current = next.catch(() => undefined);
		return next;
	};

	// ---- Recommendations (derived) -------------------------------------
	const recommendations = useMemo(() => {
		const recs: { type: "ad" | "software"; message: string; detail: string }[] = [];

		// Audience-building recommendations are only meaningful for the
		// platforms where a paid "page likes / followers / subscribers"
		// campaign actually exists as an ad objective. Threads,
		// Pinterest, Reddit, Google Business, and Bluesky don't have a
		// comparable ad product, so we skip them entirely.
		//
		// YouTube is a special case: the unit of "audience" is
		// subscribers (not followers / page likes), and YouTube's growth
		// playbook leans on a different ad product, so we surface a
		// distinct copy for it.
		const AUDIENCE_AD_PLATFORMS: ReadonlySet<string> = new Set([
			"TikTok",
			"Instagram",
			"LinkedIn",
			"Facebook",
			"X",
		]);
		const SUBSCRIBER_PLATFORMS: ReadonlySet<string> = new Set(["YouTube"]);

		// Group low-follower profiles by platform name so we emit a single
		// "Audience Building for <Platform>" recommendation per platform,
		// even if there are several profiles for the same platform that
		// each individually fall below the threshold.
		const lowByPlatform = new Map<
			string,
			{ count: number; totalFollowers: number; minFollowers: number }
		>();
		for (const p of detail.platforms) {
			if (p.followers >= 200) continue;
			if (!AUDIENCE_AD_PLATFORMS.has(p.name) && !SUBSCRIBER_PLATFORMS.has(p.name)) continue;
			const entry = lowByPlatform.get(p.name);
			if (entry) {
				entry.count += 1;
				entry.totalFollowers += p.followers;
				entry.minFollowers = Math.min(entry.minFollowers, p.followers);
			} else {
				lowByPlatform.set(p.name, {
					count: 1,
					totalFollowers: p.followers,
					minFollowers: p.followers,
				});
			}
		}
		for (const [name, info] of lowByPlatform) {
			const isYouTube = SUBSCRIBER_PLATFORMS.has(name);
			const summary =
				info.count === 1
					? t(isYouTube ? "insights.oneBelowSubscribers" : "insights.oneBelowFollowers", {
							count: info.minFollowers,
						})
					: t(isYouTube ? "insights.manyBelowSubscribers" : "insights.manyBelowFollowers", {
							profiles: info.count,
							lowest: info.minFollowers,
							total: info.totalFollowers,
						});
			const message = isYouTube
				? t("insights.growSubscribers", { platform: name })
				: t("insights.audienceBuilding", { platform: name });
			const action = isYouTube ? t("insights.youtubeAction") : t("insights.adAction");
			recs.push({
				type: "ad",
				message,
				detail: `${summary} ${action}`,
			});
		}

		const counts: Record<string, number> = {};
		for (const p of detail.platforms) counts[p.name] = (counts[p.name] ?? 0) + 1;
		const maxProfiles = Math.max(0, ...Object.values(counts));
		if (maxProfiles > 0) {
			let cost = 0;
			let desc = "";
			if (maxProfiles === 1) {
				cost = 10;
				desc = t("insights.tier1");
			} else if (maxProfiles <= 10) {
				cost = 40;
				desc = t("insights.tier10");
			} else {
				cost = 100;
				desc = t("insights.tier25");
			}
			recs.push({
				type: "software",
				message: t("insights.automatedTitle"),
				detail: t("insights.automatedDetail", { max: maxProfiles, cost, tierDesc: desc }),
			});
		}
		return recs;
	}, [detail.platforms, t]);

	const totalBudgetLabel = useMemo(() => {
		if (plan.budget_type === "monthly") {
			return t("budget.perMonth", { amount: `$${(plan.daily_budget * 30).toLocaleString()}` });
		}
		if (!plan.end_date) return "$0";
		const today = new Date();
		today.setHours(0, 0, 0, 0);
		const [y, m, d] = plan.end_date.split("-").map(Number);
		const end = new Date(y, m - 1, d);
		const diffDays = Math.ceil((end.getTime() - today.getTime()) / (1000 * 60 * 60 * 24)) + 1;
		const days = Math.max(0, diffDays);
		return `$${(plan.daily_budget * days).toLocaleString()}`;
	}, [plan.budget_type, plan.daily_budget, plan.end_date, t]);

	// Each section, by its type in lib/pages/sections.ts. The site's owner orders and hides them per column (/admin → Pages → Page kinds).
	const sectionViews: Record<string, () => ReactNode> = {
		"plan-summary": () => (
			<ExecutiveSummary
				intro={plan.intro}
				onSaveIntro={(v) => patchPlan({ intro: v })}
				planComments={detail.planComments}
				draft={planCommentDraft}
				setDraft={setPlanCommentDraft}
				onSubmitComment={submitPlanComment}
			/>
		),
		"plan-objective": () => (
			<ObjectiveBudget
				plan={plan}
				onPatch={(next) => {
					// When the daily budget changes we also re-shape the
					// Distribution Comparison split so the three columns
					// stay in sync with the headline number. The split
					// rules mirror the prototype:
					//   < $30/day     → Individual ($1.30/day)
					//   ≥ $30/day     → Team 1–10 ($3.23/day)
					// remainder is split 50/50 between Clippers and Ads.
					if (typeof next.daily_budget === "number") {
						const newDaily = next.daily_budget;
						const tier = newDaily >= 30 ? 3.23 : 1.3;
						const remaining = Math.max(0, newDaily - tier);
						const clippersBudget = Number((remaining / 2).toFixed(2));
						const adsBudget = Number((remaining - clippersBudget).toFixed(2));
						const nextComparison: PromotionPlanComparison = {
							...plan.comparison,
							organic: { ...plan.comparison.organic, tier },
							clippers: { ...plan.comparison.clippers, budget: clippersBudget },
							ads: { ...plan.comparison.ads, budget: adsBudget },
						};
						return patchPlan({ ...next, comparison: nextComparison });
					}
					return patchPlan(next);
				}}
				totalBudgetLabel={totalBudgetLabel}
			/>
		),
		"plan-comparison": () => (
			<DistributionComparison
				comparison={plan.comparison}
				dailyBudget={plan.daily_budget}
				onPatch={(next) => patchPlan({ comparison: next })}
			/>
		),
		[PLAN_COMMENTS]: () => (
			<section className="bg-gray-1 p-6 rounded-2xl shadow-sm border border-gray-5">
				<PlanComments planComments={detail.planComments} draft={planCommentDraft} setDraft={setPlanCommentDraft} onSubmitComment={submitPlanComment} heading />
			</section>
		),
		"plan-insights": () => <RecommendationsPanel recommendations={recommendations} />,
		"plan-platforms": () => (page.edit ? !waits && detail.platforms.length === 0 : detail.content.length === 0) ? null : (
			<PlatformsSection
		detail={detail}
		objective={plan.objective}
		dailyBudget={plan.daily_budget}
		addPlatform={addPlatform}
		removePlatform={removePlatform}
		updatePlatform={updatePlatform}
		addContent={addContent}
		updateContent={updateContent}
		removeContent={removeContent}
		submitContentComment={submitContentComment}
		onMovePlatform={(id, direction) => {
			const sorted = [...detail.platforms].sort((a, b) => a.position - b.position);
			const idx = sorted.findIndex((p) => p.id === id);
			if (idx < 0) return;
			const next = computeReorderPosition(sorted, idx, direction);
			if (next === null) return;
			void updatePlatform(id, { position: next });
		}}
		onMoveContent={(id, direction) => {
			const target = detail.content.find((c) => c.id === id);
			if (!target) return;
			const siblings = detail.content
				.filter((c) => c.platform_id === target.platform_id)
				.sort((a, b) => a.position - b.position);
			const idx = siblings.findIndex((c) => c.id === id);
			if (idx < 0) return;
			const next = computeReorderPosition(siblings, idx, direction);
			if (next === null) return;
			void updateContent(id, { position: next });
		}}
	/>
		),
	};
	const layout = view.layout ?? {
		main: ["plan-summary", "plan-objective", "plan-comparison"],
		side: ["plan-insights"],
		full: ["plan-platforms"],
	};
	const draw = (types: string[]) => types.map((type) => <Fragment key={type}>{sectionViews[type]?.()}</Fragment>);

	// ---- The page: its own blocks, a pipeline's usual page, or the sections ----
	const { client, research, edit } = page;
	const say = (key: string, values?: Record<string, string>) => seedWords(key as never, values as never);
	const rules = useContext(VisitorRulesContext);
	const seed = clientPlanSeed(say, { stage: page.stage, comments: rules.comments });
	const learned = research !== null || page.weeks.length > 0;
	const ofResearch = seed.filter((b) => ["client-plan", "plan-numbers", "estimator"].includes(b.type));
	const usual: PageBlock[] = client
		? withPipelineBlocks(client.blocks ?? seed, usualPipelineBlocks(say)).filter((b) => PROMOTION_KIND.blockTypes.includes(b.type))
		: [...(learned ? ofResearch : []), ...[...layout.main, ...layout.side, ...layout.full].map((type) => ({ id: type, type, props: {} }))];
	const laidOut = draft ?? page.blocks ?? (client || learned ? usual : null);
	const withResearch = page.build && research && page.blocks && !page.blocks.some((b) => b.type === "client-plan") ? addBefore(page.blocks, ["plan-platforms", "estimator", "packages", PLAN_COMMENTS], ofResearch.filter((b) => !page.blocks?.some((had) => had.type === b.type))) : null;
	const words = { name: plan.title.trim() || planId, date: format.dateTime(new Date(research ? dayOfPlan(research) : plan.created_at), { dateStyle: "long" }) };
	const shown = laidOut && fillWords(laidOut.filter((b) => !b.hidden && !page.hide.includes(b.id)), words);
	const drawsItself = shown?.some((b) => b.type === "plan-platforms");
	if (shown && !drawsItself && !draft && detail.platforms.length > 0) {
		// Posts are never out of sight for want of a block: before what is sold, or last.
		const at = shown.findIndex((b) => b.type === "packages");
		shown.splice(at < 0 ? shown.length : at, 0, { id: "posts-to-approve", type: "plan-platforms", props: {} });
	}
	const separateComments = shown?.some((b) => b.type === PLAN_COMMENTS) ?? false;
	// Its usual page says what there is; before there is anything, that it is being made.
	const empty = !edit && client !== null && page.blocks === null && !learned && !page.pipeline?.items.length && !page.pipeline?.dates.length && detail.content.length === 0;

	// ---- What its blocks show of the pipeline, and what is said of it ----
	const approval = useContext(ApprovalContext);
	const change = (part: (was: PlanPageData) => Partial<PlanPageData>) => setPage((was) => ({ ...was, ...part(was) }));
	const onPage: NonNullable<BlockViewContext["plan"]> = {
		...approval,
		name: planId,
		goals: page.goals,
		pipeline: page.pipeline,
		links: page.links,
		weeks: page.weeks,
		edit,
		waits,
		comments: rules.comments,
		adding: page.adding,
		say: async (key, said, by) => {
			const now = await sayOnPlan(planId, key, said, by);
			change(({ pipeline }) => ({ pipeline: pipeline && { ...pipeline, items: pipeline.items.map((item) => (item.key === key ? { ...item, ...now } : item)) } }));
		},
		addLink: async (link, by) => {
			const added = await addPlanLink(planId, link, by);
			change(({ links }) => ({ links: [...links, added] }));
		},
		removeLink: async (id) => {
			await removePlanLink(planId, id);
			change(({ links }) => ({ links: links.filter((l) => l.id !== id) }));
		},
		moveUp: (productId) => buyFromPlan(planId, productId, true),
	};

	const tools = edit ? (
		<PlanPageTools
			planId={planId}
			page={page}
			draft={draft}
			usual={usual}
			withResearch={withResearch}
			saved={pageSaved}
			onDraft={(blocks) => {
				setDraft(blocks);
				if (blocks) setPageSaved(false);
			}}
			onSaved={(saved) => {
				setPageSaved(true);
				change(() => saved);
			}}
			onNews={onNews}
			onScripts={readVideos}
		/>
	) : null;
	const header = shown && !edit ? null : <HeaderBar planId={planId} title={plan.title} onRenameTitle={(v) => patchPlan({ title: v })} onRefresh={() => refreshDetail()} saveStatus={saveStatus} />;
	const visitors = <PlanVisitorBlocks planId={planId} view={view} switches={plan.visitors} canRemove={edit} />;
	const switches = edit && view.siteVisitors ? <PlanVisitorSwitchesBox site={view.siteVisitors} switches={plan.visitors ?? {}} onChange={(visitors) => patchPlan({ visitors })} /> : null;

	const site = shown ? (
		<SeparateCommentsContext.Provider value={separateComments}>
			<SitePage
				title={client ? fillWords(client.title || seedWords("title", { name: words.name }), words) : header && !draft ? "" : plan.title}
				blocks={shown}
				header={client?.header ?? null}
				footer={client?.footer ?? null}
				openHref={client?.links.openHref}
				mcpUrl={client?.links.mcpUrl}
				clientPlan={research ?? undefined}
				packages={page.packages}
				plan={onPage}
				planSections={sectionViews}
				addIdea={edit ? addIdea : undefined}
				ideaVideos={ideaVideos}
				sums={page.sums}
				keepSums={page.deal ? (sums) => changePlan(planId, { sums }) : undefined}
				notices={[client !== null && page.blocks === null && client.draft ? t("page.draftLayout") : "", page.on ? (empty ? t("page.empty") : "") : t("page.linkOff")].filter(Boolean)}
				wide
			/>
		</SeparateCommentsContext.Provider>
	) : (
		<div data-plan-root className="px-4 pb-4 font-sans text-gray-12 md:px-8 md:pb-8">
			<div className="mx-auto max-w-6xl space-y-8">
				{page.on ? null : (
					<p role="status" className="rounded-lg border border-gray-6 bg-gray-1 p-4 text-2">
						{t("page.linkOff")}
					</p>
				)}

				{layout.main.length || layout.side.length ? (
					<div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
						{layout.main.length ? <div className={`${layout.side.length ? "lg:col-span-2" : "lg:col-span-3"} space-y-8`}>{draw(layout.main)}</div> : null}
						{layout.side.length ? <aside className={`${layout.main.length ? "" : "lg:col-span-3 "}space-y-8`}>{draw(layout.side)}</aside> : null}
					</div>
				) : null}

				{draw(layout.full)}

				{visitors}
				{switches}
			</div>
		</div>
	);
	const around = draft ? "lg:sticky lg:top-0 lg:max-h-screen lg:self-start lg:overflow-y-auto" : shown ? "md:px-8" : "md:p-8";
	return (
		// The site's blocks have the site's colours, light in either theme, so the parts around them do too (plan.css).
		<div data-plan-light={shown ? true : undefined} className={`min-h-screen bg-gray-2 ${shown ? "light" : ""}`}>
			<div className={draft ? "lg:grid lg:grid-cols-[minmax(320px,26rem)_minmax(0,1fr)]" : ""}>
				{/* In one place whether there is a plan yet or not: what the tools are doing goes on when it comes. */}
				<div data-plan-root className={`font-sans text-gray-12 ${header || tools ? "p-4" : ""} ${around}`}>
					<div className="mx-auto max-w-6xl space-y-4">
						{draft ? null : header}
						{tools}
					</div>
				</div>
				<div id={PLAN_ANCHOR} className="min-w-0">
					{site}
				</div>
			</div>
			{draft || !shown ? null : (
				<div data-plan-root className="px-6 pb-10 font-sans text-gray-12">
					<div className="mx-auto max-w-ui-984 space-y-8">
						{visitors}
						{switches}
						{page.report ? <ReportPage plan={planId} /> : null}
					</div>
				</div>
			)}
			{!header && saveStatus.state === "error" ? (
				<p role="alert" className="fixed bottom-4 left-1/2 z-50 -translate-x-1/2 rounded-lg border border-red-6 bg-red-2 px-4 py-2 text-2 text-red-11 shadow-lg">
					{saveStatus.message ?? t("save.failed")}
				</p>
			) : null}
		</div>
	);
}

/** The page has a comments block of its own, so the summary leaves them out. */
const SeparateCommentsContext = createContext(false);

// ---------------------------------------------------------------------------
// Visitors' blocks, and this plan's own switches for what visitors may add
// ---------------------------------------------------------------------------

function PlanVisitorBlocks({ planId, view, switches, canRemove }: { canRemove: boolean; planId: string; view: SectionPageView | null | undefined; switches: PlanVisitorSwitches | undefined }) {
	const rules = useContext(VisitorRulesContext);
	if (!view?.visitors) return null;
	const allowed = view.siteVisitors ? planVisitorRules(view.siteVisitors, switches).blocks : view.visitors.blocks;
	if (allowed.length === 0 && view.entries.length === 0) return null;
	return <VisitorBlocks kind="promotion" page={planId} allowed={allowed} initial={view.entries} review={rules.review === true} canRemove={canRemove} />;
}

/**
 * Anyone who may edit the plan (everyone with its link, D1) may turn off, on
 * this plan, what the site lets visitors add. Only what the site allows is
 * offered.
 */
function PlanVisitorSwitchesBox({
	site,
	switches,
	onChange,
}: {
	site: VisitorRules;
	switches: PlanVisitorSwitches;
	onChange: (next: PlanVisitorSwitches) => Promise<void>;
}) {
	const t = useTranslations("publicPages.planClient.visitors");
	const offered: { key: keyof PlanVisitorSwitches; label: string }[] = [];
	if (site.comments) offered.push({ key: "comments", label: t("switchComments") });
	if (site.contentRows) offered.push({ key: "contentRows", label: t("switchContent") });
	if (site.blocks.length > 0) offered.push({ key: "blocks", label: t("switchBlocks") });
	if (offered.length === 0) return null;
	return (
		<fieldset className="bg-gray-1 rounded-2xl shadow-sm border border-gray-6 p-6 space-y-2 text-2">
			<legend className="px-1 font-semibold text-gray-12">{t("switchesTitle")}</legend>
			{offered.map((o) => (
				<label key={o.key} className="flex items-center gap-2">
					<input type="checkbox" checked={switches[o.key] !== false} onChange={(e) => void onChange({ ...switches, [o.key]: e.target.checked })} />
					{o.label}
				</label>
			))}
			<p className="text-1 text-gray-11">{t("switchesHelp")}</p>
		</fieldset>
	);
}

// ---------------------------------------------------------------------------
// Header
// ---------------------------------------------------------------------------

interface HeaderBarProps {
	planId: string;
	title: string;
	onRenameTitle: (t: string) => Promise<void>;
	onRefresh: () => void;
	saveStatus: SaveStatus;
}

function HeaderBar({ planId, title, onRenameTitle, onRefresh, saveStatus }: HeaderBarProps) {
	const t = useTranslations("publicPages.planClient.header");
	const [localTitle, setLocalTitle] = useState(title);
	useEffect(() => setLocalTitle(title), [title]);
	const edit = useContext(CanEditContext);

	return (
		<div className="bg-gray-1 p-6 rounded-2xl shadow-sm border border-gray-5 flex flex-col md:flex-row md:items-center justify-between gap-4">
			<div className="flex items-center gap-3 min-w-0 flex-1">
				<div className="min-w-0 flex-1">
					<p className="text-1 uppercase tracking-wider text-gray-11">{t("eyebrow")}</p>
					{edit ? (
					<input
						type="text"
						placeholder={t("untitled")}
						value={localTitle}
						onChange={(e) => setLocalTitle(e.target.value)}
						onBlur={() => {
							if (localTitle !== title) onRenameTitle(localTitle);
						}}
						onKeyDown={(e) => {
							if (e.key === "Enter") (e.target as HTMLInputElement).blur();
						}}
						className="w-full bg-transparent text-5 font-bold text-gray-12 leading-tight outline-none focus:ring-2 focus:ring-emerald-8 rounded px-1 -mx-1 placeholder:text-gray-8"
					/>
					) : (
						<h1 className="text-5 font-bold leading-tight text-gray-12">{title || t("untitled")}</h1>
					)}
					<a
						href={`${publicSiteOrigin()}/plan/${planId}`}
						target="_blank"
						rel="noopener noreferrer"
						className="block truncate py-1 text-11px text-gray-11 hover:text-emerald-12"
						title={t("openInNewTab")}
					>
						{publicSiteOrigin()}/plan/{planId}
					</a>
				</div>
			</div>
			<div className="flex items-center gap-3 shrink-0">
				<SaveStatusPip status={saveStatus} />
				<button
					type="button"
					onClick={onRefresh}
					className="text-1 text-gray-11 hover:text-gray-12 border border-gray-6 px-3 py-1.5 rounded-lg"
				>
					{t("refresh")}
				</button>
			</div>
		</div>
	);
}

function SaveStatusPip({ status }: { status: SaveStatus }) {
	const t = useTranslations("publicPages.planClient.save");
	// Always render so the layout doesn't jump; just swap label / colour.
	const styles: Record<SaveState, { dot: string; text: string; label: string }> = {
		idle: {
			dot: "bg-gray-5",
			text: "text-gray-11",
			label: t("idle"),
		},
		saving: { dot: "bg-amber-9 animate-pulse", text: "text-amber-11", label: t("saving") },
		saved: { dot: "bg-emerald-9", text: "text-emerald-11", label: t("saved") },
		error: {
			dot: "bg-red-9",
			text: "text-red-11",
			label: status.message ?? t("failed"),
		},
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

// ---------------------------------------------------------------------------
// Executive summary + plan-level comments
// ---------------------------------------------------------------------------

interface ExecutiveSummaryProps {
	intro: string;
	onSaveIntro: (v: string) => Promise<void>;
	planComments: PromotionPlanCommentRow[];
	draft: string;
	setDraft: (v: string) => void;
	onSubmitComment: () => Promise<void>;
}

function ExecutiveSummary(props: ExecutiveSummaryProps) {
	const { intro, onSaveIntro, planComments, draft, setDraft, onSubmitComment } = props;
	const edit = useContext(CanEditContext);
	const separate = useContext(SeparateCommentsContext);
	const t = useTranslations("publicPages.planClient.summary");
	const fid = useId();
	const [localIntro, setLocalIntro] = useState(intro);
	useEffect(() => setLocalIntro(intro), [intro]);
	if (!edit && !intro.trim() && separate) return null;

	return (
		<section className="bg-gray-1 p-6 rounded-2xl shadow-sm border border-gray-5">
			<h2 className="text-4 font-bold flex items-center gap-2 mb-4 border-b pb-2">
				<Target className="w-5 h-5 text-emerald-11" /> {t("title")}
			</h2>
			<div className="space-y-6">
				{edit ? (
				<div>
					<label htmlFor={`${fid}-recommendation`} className="block text-2 font-semibold text-gray-12 mb-1">{t("recommendation")}</label>
					<textarea id={`${fid}-recommendation`}
						className="w-full p-3 border border-gray-6 rounded-lg focus:ring-2 focus:ring-emerald-8 outline-none transition-all text-2"
						rows={3}
						value={localIntro}
						onChange={(e) => setLocalIntro(e.target.value)}
						onBlur={() => {
							if (localIntro !== intro) onSaveIntro(localIntro);
						}}
					/>
				</div>
				) : intro.trim() ? (
					<p className="whitespace-pre-wrap text-3 text-gray-12">{intro}</p>
				) : null}
				{separate ? null : <PlanComments {...{ planComments, draft, setDraft, onSubmitComment }} />}
			</div>
		</section>
	);
}

function PlanComments({
	planComments,
	draft,
	setDraft,
	onSubmitComment,
	heading = false,
}: Pick<ExecutiveSummaryProps, "planComments" | "draft" | "setDraft" | "onSubmitComment"> & { heading?: boolean }) {
	const rules = useContext(VisitorRulesContext);
	const t = useTranslations("publicPages.planClient.summary");
	return (
				<div>
					{heading ? (
						<h2 className="text-4 font-bold text-gray-12 mb-3 border-b pb-2">{t("comments")}</h2>
					) : (
						<span className="block text-2 font-semibold text-gray-12 mb-3 border-b pb-2">{t("comments")}</span>
					)}
					{planComments.length > 0 ? (
						<div className="space-y-3 mb-4 max-h-60 overflow-y-auto pr-2">
							{planComments.map((c) => (
								<CommentBubble key={c.id} comment={c} accent="emerald" />
							))}
						</div>
					) : (
						<p className="text-1 italic text-gray-11 mb-4">{t("noComments")}</p>
					)}
					{rules.comments ? (
					<div className="flex flex-col gap-3">
						<textarea
							className="w-full p-3 border border-emerald-5 bg-emerald-2/30 rounded-lg focus:ring-2 focus:ring-emerald-8 outline-none transition-all text-2 placeholder-emerald-300"
							rows={2}
							placeholder={t("placeholder")}
							aria-label={t("placeholder")}
							value={draft}
							onChange={(e) => setDraft(e.target.value)}
						/>
						<button
							type="button"
							onClick={() => onSubmitComment()}
							className="self-end inline-flex items-center gap-2 bg-emerald-700 hover:bg-emerald-800 text-white px-4 py-2 rounded-lg text-2 font-semibold"
						>
							<Send className="w-4 h-4" /> {t("submit")}
						</button>
					</div>
					) : null}
				</div>
	);
}

function CommentBubble({
	comment,
	accent,
}: {
	comment: PromotionPlanCommentRow;
	accent: "emerald" | "blue";
}) {
	const accentClass = accent === "emerald" ? "text-emerald-11" : "text-accent-11";
	return (
		<div className="bg-gray-2 p-3 rounded-lg border border-gray-5">
			<p className={`text-1 font-semibold mb-1 ${accentClass}`}>
				{comment.author_name} · {new Date(comment.created_at).toLocaleString()}
			</p>
			<p className="text-2 text-gray-12 whitespace-pre-wrap">{comment.body}</p>
		</div>
	);
}

// ---------------------------------------------------------------------------
// Objective + budget
// ---------------------------------------------------------------------------

interface ObjectiveBudgetProps {
	plan: PromotionPlanRow;
	onPatch: (patch: Partial<PromotionPlanRow>) => Promise<void>;
	totalBudgetLabel: string;
}

function ObjectiveBudget({ plan, onPatch, totalBudgetLabel }: ObjectiveBudgetProps) {
	const t = useTranslations("publicPages.planClient");
	const fid = useId();
	const [localObjDesc, setLocalObjDesc] = useState(plan.objective_description);
	const [localBudget, setLocalBudget] = useState<number>(plan.daily_budget);
	useEffect(() => setLocalObjDesc(plan.objective_description), [plan.objective_description]);
	useEffect(() => setLocalBudget(plan.daily_budget), [plan.daily_budget]);
	if (!useContext(CanEditContext)) {
		const facts = [
			[t("budget.objective"), t(`objectives.${OBJECTIVE_KEYS[plan.objective]}` as never)],
			[t("budget.objectiveContext"), plan.objective_description],
			[t("budget.dailyAdBudget"), plan.daily_budget > 0 ? `$${plan.daily_budget} ${t("budget.perDay")}` : ""],
			[t("budget.totalSpend"), plan.daily_budget > 0 ? totalBudgetLabel : ""],
		].filter(([, value]) => value.trim());
		return (
			<section className="bg-gray-1 p-6 rounded-2xl shadow-sm border border-gray-5">
				<h2 className="text-4 font-bold mb-4 border-b pb-2">{t("budget.title")}</h2>
				<dl className="grid grid-cols-1 gap-4 md:grid-cols-2">
					{facts.map(([label, value]) => (
						<div key={label}>
							<dt className="text-2 text-gray-11">{label}</dt>
							<dd className="whitespace-pre-wrap text-3 font-semibold text-gray-12">{value}</dd>
						</div>
					))}
				</dl>
			</section>
		);
	}

	return (
		<section className="bg-gray-1 p-6 rounded-2xl shadow-sm border border-gray-5">
			<h2 className="text-4 font-bold flex items-center gap-2 mb-4 border-b pb-2">
				<DollarSign className="w-5 h-5 text-emerald-11" /> {t("budget.title")}
			</h2>
			<div className="grid grid-cols-1 md:grid-cols-2 gap-6">
				<div className="space-y-4">
					<div>
						<label htmlFor={`${fid}-objective`} className="block text-2 font-semibold text-gray-12 mb-1">{t("budget.objective")}</label>
						<select id={`${fid}-objective`}
							className="w-full p-2.5 border border-gray-6 rounded-lg outline-none focus:ring-2 focus:ring-emerald-8"
							value={plan.objective}
							onChange={(e) => onPatch({ objective: e.target.value })}
						>
							{ALLOWED_OBJECTIVES.map((obj) => (
								<option key={obj} value={obj}>
									{t(`objectives.${OBJECTIVE_KEYS[obj]}` as never)}
								</option>
							))}
						</select>
					</div>
					<div>
						<label htmlFor={`${fid}-objective-context`} className="block text-2 font-semibold text-gray-12 mb-1">{t("budget.objectiveContext")}</label>
						<textarea id={`${fid}-objective-context`}
							className="w-full p-3 border border-gray-6 rounded-lg outline-none focus:ring-2 focus:ring-emerald-8 text-2"
							rows={3}
							value={localObjDesc}
							onChange={(e) => setLocalObjDesc(e.target.value)}
							onBlur={() => {
								if (localObjDesc !== plan.objective_description) {
									onPatch({ objective_description: localObjDesc });
								}
							}}
						/>
					</div>
				</div>
				<div className="space-y-4 bg-gray-2 p-4 rounded-xl border border-gray-5">
					<div>
						<label htmlFor={`${fid}-daily-budget`} className="block text-2 font-semibold text-gray-12 mb-1">{t("budget.dailyAdBudget")}</label>
						<div className="flex items-center gap-2">
							<span className="text-gray-11 font-medium">$</span>
							<input id={`${fid}-daily-budget`}
								type="number"
								min={0}
								step={1}
								className="w-full p-2 border border-gray-6 rounded-lg outline-none focus:ring-2 focus:ring-emerald-8"
								value={localBudget}
								onChange={(e) => setLocalBudget(Number(e.target.value) || 0)}
								onBlur={() => {
									if (localBudget !== plan.daily_budget) onPatch({ daily_budget: localBudget });
								}}
							/>
							<span className="text-gray-11 text-2">{t("budget.perDay")}</span>
						</div>
					</div>
					<div>
						<span id={`${fid}-duration`} className="block text-2 font-semibold text-gray-12 mb-1">{t("budget.duration")}</span>
						<div role="radiogroup" aria-labelledby={`${fid}-duration`} className="flex gap-4 mb-2">
							<label className="flex items-center gap-2 text-2 cursor-pointer">
								<input
									type="radio"
									name="budgetType"
									value="monthly"
									checked={plan.budget_type === "monthly"}
									onChange={() => onPatch({ budget_type: "monthly" })}
									className="text-emerald-11 focus:ring-emerald-8"
								/>
								{t("budget.monthly")}
							</label>
							<label className="flex items-center gap-2 text-2 cursor-pointer">
								<input
									type="radio"
									name="budgetType"
									value="fixed"
									checked={plan.budget_type === "fixed"}
									onChange={() => onPatch({ budget_type: "fixed" })}
									className="text-emerald-11 focus:ring-emerald-8"
								/>
								{t("budget.fixed")}
							</label>
						</div>
						{plan.budget_type === "fixed" && (
							<input
								type="date"
								className="w-full p-2 border border-gray-6 rounded-lg outline-none focus:ring-2 focus:ring-emerald-8 text-2"
								value={plan.end_date ?? ""}
								onChange={(e) => onPatch({ end_date: e.target.value || null })}
							/>
						)}
					</div>
					<div className="pt-2 border-t border-gray-6">
						<p className="text-2 text-gray-11">{t("budget.totalSpend")}</p>
						<p className="text-4 font-bold text-emerald-11">{totalBudgetLabel}</p>
					</div>
				</div>
			</div>
		</section>
	);
}

// ---------------------------------------------------------------------------
// Distribution Comparison
// ---------------------------------------------------------------------------

interface DistributionComparisonProps {
	comparison: PromotionPlanComparison;
	dailyBudget: number;
	onPatch: (next: PromotionPlanComparison) => Promise<void>;
}

/**
 * Side-by-side funnel comparison between the three distribution
 * channels we offer: Organic on owned profiles, Paying Clippers, and
 * Targeted Ads. Every numeric input is locally controlled and flushed
 * to the server on blur (or immediately for selects/toggles), so the
 * page doesn't autosave on every keystroke.
 *
 * The funnel maths is pure: `views * click% → clicks * lp% → lp views
 * * (lead% then sale%, OR sale% directly when funnelType is "sales")`,
 * with ROI = (sales × price × margin − channel cost) / channel cost.
 */
function DistributionComparison({
	comparison,
	dailyBudget,
	onPatch,
}: DistributionComparisonProps) {
	const t = useTranslations("publicPages.planClient.comparison");
	const fid = useId();
	// Local mirror so users can type freely; we only persist on blur /
	// on discrete (select/toggle) changes via `commit`.
	const [local, setLocal] = useState<PromotionPlanComparison>(comparison);
	useEffect(() => setLocal(comparison), [comparison]);

	const commit = useCallback(
		(next: PromotionPlanComparison) => {
			setLocal(next);
			void onPatch(sanitiseComparison(next));
		},
		[onPatch],
	);

	const flushIfChanged = () => {
		if (JSON.stringify(local) !== JSON.stringify(comparison)) {
			void onPatch(sanitiseComparison(local));
		}
	};

	const accountCount = local.organic.tier >= 3 ? 5 : 1;
	const organicViews =
		local.organic.posts_per_day * local.organic.views_per_post * accountCount;
	const clipperViews =
		local.clippers.rate_per_1k > 0
			? (local.clippers.budget / local.clippers.rate_per_1k) * 1000
			: 0;
	const adViews = local.ads.cpm > 0 ? (local.ads.budget / local.ads.cpm) * 1000 : 0;

	const funnel = (
		views: number,
		rates: FunnelRates,
		cost: number,
	): {
		views: number;
		clicks: number;
		lp: number;
		leads: number;
		salesDay: number;
		salesMo: number;
		roi: string;
	} => {
		const clicks = views * (rates.click / 100);
		const lp = clicks * (rates.lp / 100);
		const leads = local.funnel_type === "leads" ? lp * (rates.lead / 100) : 0;
		const salesDay =
			local.funnel_type === "leads"
				? leads * (rates.sale / 100)
				: lp * (rates.sale / 100);
		const salesMo = salesDay * 30;
		const grossDay = salesDay * local.product_price * (local.profit_margin / 100);
		const netDay = grossDay - cost;
		let roiLabel = "0%";
		if (cost > 0) roiLabel = `${Math.round((netDay / cost) * 100)}%`;
		else if (netDay > 0) roiLabel = "∞%";
		return {
			views: Math.round(views),
			clicks: Math.round(clicks),
			lp: Math.round(lp),
			leads: Math.round(leads),
			salesDay: Number(salesDay.toFixed(2)),
			salesMo: Math.round(salesMo),
			roi: roiLabel,
		};
	};

	const data = {
		organic: funnel(organicViews, local.organic.rates, local.organic.tier),
		clippers: funnel(clipperViews, local.clippers.rates, local.clippers.budget),
		ads: funnel(adViews, local.ads.rates, local.ads.budget),
	};

	const edit = useContext(CanEditContext);
	const totalAllocated = local.organic.tier + local.clippers.budget + local.ads.budget;
	const overspent = totalAllocated > dailyBudget + 0.005;

	return (
		<section className="bg-gray-1 p-6 rounded-2xl shadow-sm border border-gray-5">
			{/* Only whoever may edit the plan changes its numbers. */}
			<fieldset disabled={!edit} className="contents">
			<div className="mb-6">
				<h2 className="text-5 font-bold flex items-center gap-2 text-gray-12">
					<BarChart className="w-6 h-6 text-emerald-11" /> {t("title")}
				</h2>
				<p className="text-2 text-gray-11 mt-2 leading-relaxed bg-accent-2/50 p-4 rounded-xl border border-accent-5">
					{t.rich("intro", { b: (chunks) => <strong>{chunks}</strong> })}
				</p>

				<div
					className={`mt-4 p-3 rounded-xl border text-2 flex items-center justify-between ${
						overspent
							? "bg-red-2 border-red-6 text-red-12"
							: "bg-gray-2 border-gray-6 text-gray-12"
					}`}
				>
					<strong>{t("allocationCheck")}</strong>
					<span className="font-mono font-bold">
						${totalAllocated.toFixed(2)} / ${dailyBudget.toFixed(2)}
					</span>
				</div>

				<div className="grid grid-cols-1 md:grid-cols-3 gap-4 mt-4">
					<div className="bg-gray-2 p-3 rounded-xl border border-gray-6 flex flex-col justify-center gap-1">
						<span id={`${fid}-funnel`} className="text-10px font-bold text-gray-11 uppercase text-center mb-1">
							{t("funnelStrategy")}
						</span>
						<div role="group" aria-labelledby={`${fid}-funnel`} className="flex bg-gray-4 rounded-lg p-1 gap-1">
							<button
								type="button"
								onClick={() => commit({ ...local, funnel_type: "leads" })}
								aria-pressed={local.funnel_type === "leads"}
								className={`flex-1 text-1 py-1.5 px-2 rounded-md font-semibold transition-all ${
									local.funnel_type === "leads"
										? "bg-gray-1 text-emerald-11 shadow ring-1 ring-emerald-6"
										: "bg-transparent text-gray-11 hover:bg-gray-1/50 hover:text-gray-12"
								}`}
							>
								{t("captureLeads")}
							</button>
							<button
								type="button"
								onClick={() => commit({ ...local, funnel_type: "sales" })}
								aria-pressed={local.funnel_type === "sales"}
								className={`flex-1 text-1 py-1.5 px-2 rounded-md font-semibold transition-all ${
									local.funnel_type === "sales"
										? "bg-gray-1 text-accent-11 shadow ring-1 ring-accent-6"
										: "bg-transparent text-gray-11 hover:bg-gray-1/50 hover:text-gray-12"
								}`}
							>
								{t("directToSales")}
							</button>
						</div>
					</div>
					<div className="bg-gray-2 p-3 rounded-xl border border-gray-6 flex items-center justify-between">
						<label htmlFor={`${fid}-price`} className="text-1 font-bold text-gray-11 uppercase">{t("productPrice")}</label>
						<input id={`${fid}-price`}
							type="number"
							className="w-20 p-1.5 text-2 border border-gray-7 rounded outline-none focus:border-emerald-8 font-mono text-right"
							value={local.product_price}
							onChange={(e) =>
								setLocal((prev) => ({ ...prev, product_price: Number(e.target.value) || 0 }))
							}
							onBlur={flushIfChanged}
						/>
					</div>
					<div className="bg-gray-2 p-3 rounded-xl border border-gray-6 flex items-center justify-between">
						<label htmlFor={`${fid}-margin`} className="text-1 font-bold text-gray-11 uppercase">{t("profitMargin")}</label>
						<input id={`${fid}-margin`}
							type="number"
							className="w-20 p-1.5 text-2 border border-gray-7 rounded outline-none focus:border-emerald-8 font-mono text-right"
							value={local.profit_margin}
							onChange={(e) =>
								setLocal((prev) => ({ ...prev, profit_margin: Number(e.target.value) || 0 }))
							}
							onBlur={flushIfChanged}
						/>
					</div>
				</div>
			</div>

			<div className="grid grid-cols-1 md:grid-cols-3 gap-6">
				<ComparisonColumn
					title={t("organicTitle")}
					accent="emerald"
					icon={<Share2 className="w-5 h-5" />}
					controls={
						<>
							<div>
								<label htmlFor={`${fid}-tier`} className="block text-10px font-bold text-gray-11 uppercase">
									{t("automationTier")}
								</label>
								<select id={`${fid}-tier`}
									className="w-full p-2 text-2 border border-gray-6 rounded bg-gray-1 outline-none focus:ring-1 focus:ring-emerald-8"
									value={String(local.organic.tier)}
									onChange={(e) =>
										commit({
											...local,
											organic: {
												...local.organic,
												tier: Number(e.target.value) || 0,
											},
										})
									}
								>
									<option value="1.3">{t("tierIndividual")}</option>
									<option value="3.23">{t("tierTeam")}</option>
								</select>
							</div>
							<div className="grid grid-cols-2 gap-2">
								<NumberField
									label={t("postsPerDay")}
									value={local.organic.posts_per_day}
									onChange={(n) =>
										setLocal((prev) => ({
											...prev,
											organic: { ...prev.organic, posts_per_day: n },
										}))
									}
									onBlur={flushIfChanged}
								/>
								<NumberField
									label={t("viewsPerPost")}
									value={local.organic.views_per_post}
									onChange={(n) =>
										setLocal((prev) => ({
											...prev,
											organic: { ...prev.organic, views_per_post: n },
										}))
									}
									onBlur={flushIfChanged}
								/>
							</div>
						</>
					}
					funnel={data.organic}
					rates={local.organic.rates}
					funnelType={local.funnel_type}
					onRateChange={(field, value) => {
						setLocal((prev) => ({
							...prev,
							organic: {
								...prev.organic,
								rates: { ...prev.organic.rates, [field]: value },
							},
						}));
					}}
					onRateBlur={flushIfChanged}
				/>

				<ComparisonColumn
					title={t("clippersTitle")}
					accent="purple"
					icon={<Scissors className="w-5 h-5" />}
					controls={
						<>
							<MoneyField
								label={t("dailyBudgetAlloc")}
								value={local.clippers.budget}
								onChange={(n) =>
									setLocal((prev) => ({
										...prev,
										clippers: { ...prev.clippers, budget: n },
									}))
								}
								onBlur={flushIfChanged}
								focusRing="focus:ring-purple-8"
							/>
							<div className="grid grid-cols-2 gap-2">
								<NumberField
									label={t("ratePer1k")}
									step="0.1"
									value={local.clippers.rate_per_1k}
									onChange={(n) =>
										setLocal((prev) => ({
											...prev,
											clippers: { ...prev.clippers, rate_per_1k: n },
										}))
									}
									onBlur={flushIfChanged}
								/>
								<NumberField
									label={t("estPostsPerDay")}
									value={local.clippers.posts_per_day}
									onChange={(n) =>
										setLocal((prev) => ({
											...prev,
											clippers: { ...prev.clippers, posts_per_day: n },
										}))
									}
									onBlur={flushIfChanged}
								/>
							</div>
						</>
					}
					funnel={data.clippers}
					rates={local.clippers.rates}
					funnelType={local.funnel_type}
					onRateChange={(field, value) => {
						setLocal((prev) => ({
							...prev,
							clippers: {
								...prev.clippers,
								rates: { ...prev.clippers.rates, [field]: value },
							},
						}));
					}}
					onRateBlur={flushIfChanged}
				/>

				<ComparisonColumn
					title={t("adsTitle")}
					accent="blue"
					icon={<Megaphone className="w-5 h-5" />}
					controls={
						<>
							<MoneyField
								label={t("dailyBudgetAlloc")}
								value={local.ads.budget}
								onChange={(n) =>
									setLocal((prev) => ({
										...prev,
										ads: { ...prev.ads, budget: n },
									}))
								}
								onBlur={flushIfChanged}
								focusRing="focus:ring-accent-8"
							/>
							<MoneyField
								label={t("estCpm")}
								value={local.ads.cpm}
								onChange={(n) =>
									setLocal((prev) => ({
										...prev,
										ads: { ...prev.ads, cpm: n },
									}))
								}
								onBlur={flushIfChanged}
							/>
						</>
					}
					funnel={data.ads}
					rates={local.ads.rates}
					funnelType={local.funnel_type}
					onRateChange={(field, value) => {
						setLocal((prev) => ({
							...prev,
							ads: {
								...prev.ads,
								rates: { ...prev.ads.rates, [field]: value },
							},
						}));
					}}
					onRateBlur={flushIfChanged}
				/>
			</div>

			<p className="text-10px text-center text-gray-11 mt-6 uppercase tracking-wider font-bold">
				{t("disclaimer")}
			</p>
			</fieldset>
		</section>
	);
}

const ACCENT_STYLES: Record<
	"emerald" | "purple" | "blue",
	{ ring: string; iconBg: string; iconText: string }
> = {
	emerald: { ring: "bg-emerald-3", iconBg: "bg-emerald-3", iconText: "text-emerald-11" },
	purple: { ring: "bg-purple-3", iconBg: "bg-purple-3", iconText: "text-purple-11" },
	blue: { ring: "bg-accent-3", iconBg: "bg-accent-3", iconText: "text-accent-11" },
};

interface FunnelMetrics {
	views: number;
	clicks: number;
	lp: number;
	leads: number;
	salesDay: number;
	salesMo: number;
	roi: string;
}

function ComparisonColumn({
	title,
	accent,
	icon,
	controls,
	funnel,
	rates,
	funnelType,
	onRateChange,
	onRateBlur,
}: {
	title: string;
	accent: "emerald" | "purple" | "blue";
	icon: React.ReactNode;
	controls: React.ReactNode;
	funnel: FunnelMetrics;
	rates: FunnelRates;
	funnelType: "leads" | "sales";
	onRateChange: (field: keyof FunnelRates, value: number) => void;
	onRateBlur: () => void;
}) {
	const t = useTranslations("publicPages.planClient.funnel");
	const style = ACCENT_STYLES[accent];
	const rate = (from: "viewsDay" | "clicksDay" | "lpViewsDay" | "leadsDay", to: "clicksDay" | "lpViewsDay" | "leadsDay" | "salesDay") => `${title}: ${t(from)} → ${t(to)}, %`;
	return (
		<div className="flex flex-col bg-gray-2 rounded-2xl border border-gray-6 overflow-hidden">
			<div className="bg-gray-1 p-4 border-b border-gray-6 flex flex-col items-center gap-2">
				<div
					className={`w-10 h-10 rounded-full flex items-center justify-center mb-1 ${style.iconBg} ${style.iconText}`}
				>
					{icon}
				</div>
				<h3 className="font-bold text-gray-12 text-center">{title}</h3>
			</div>

			<div className="p-4 space-y-3 flex-grow">
				{controls}

				<div className="pt-4 space-y-1">
					<FunnelRow label={t("viewsDay")} value={funnel.views} />
					<FunnelRateRow
						label={rate("viewsDay", "clicksDay")}
						value={rates.click}
						onChange={(n) => onRateChange("click", n)}
						onBlur={onRateBlur}
					/>
					<FunnelRow label={t("clicksDay")} value={funnel.clicks} />
					<FunnelRateRow
						label={rate("clicksDay", "lpViewsDay")}
						value={rates.lp}
						onChange={(n) => onRateChange("lp", n)}
						onBlur={onRateBlur}
					/>
					<FunnelRow label={t("lpViewsDay")} value={funnel.lp} />
					{funnelType === "leads" ? (
						<>
							<FunnelRateRow
								label={rate("lpViewsDay", "leadsDay")}
								value={rates.lead}
								onChange={(n) => onRateChange("lead", n)}
								onBlur={onRateBlur}
							/>
							<FunnelRow label={t("leadsDay")} value={funnel.leads} />
						</>
					) : null}
					<FunnelRateRow
						label={rate(funnelType === "leads" ? "leadsDay" : "lpViewsDay", "salesDay")}
						value={rates.sale}
						onChange={(n) => onRateChange("sale", n)}
						onBlur={onRateBlur}
					/>
					<FunnelRow label={t("salesDay")} value={funnel.salesDay} highlight />
					<FunnelRow label={t("salesMo")} value={funnel.salesMo} highlight />
					<FunnelRow label={t("roi")} value={funnel.roi} highlight />
				</div>
			</div>
		</div>
	);
}

function FunnelRow({
	label,
	value,
	highlight,
}: {
	label: string;
	value: number | string;
	highlight?: boolean;
}) {
	return (
		<div
			className={`flex justify-between items-center p-2 rounded-lg shadow-sm ${
				highlight
					? "bg-emerald-3 font-bold text-emerald-12"
					: "bg-gray-1 border border-gray-5 text-gray-12"
			}`}
		>
			<span className="text-1 uppercase tracking-wide font-semibold">{label}</span>
			<span className="font-mono">
				{typeof value === "number"
					? value.toLocaleString(undefined, { maximumFractionDigits: 2 })
					: value}
			</span>
		</div>
	);
}

function FunnelRateRow({
	label,
	value,
	onChange,
	onBlur,
}: {
	/** Read aloud: which step to which. */
	label: string;
	value: number;
	onChange: (n: number) => void;
	onBlur: () => void;
}) {
	return (
		<div className="flex justify-center -my-1.5 relative z-10">
			<div className="bg-gray-2 rounded-full px-2 py-0.5 border border-gray-6 flex items-center gap-1 text-10px text-gray-11 shadow-sm hover:border-emerald-7 transition-colors">
				<ArrowDown className="w-3 h-3 text-emerald-11" />
				<input
					type="number"
					step="0.1"
					aria-label={label}
					value={value}
					onChange={(e) => onChange(Number(e.target.value) || 0)}
					onBlur={onBlur}
					className="w-12 bg-transparent outline-none text-center font-bold text-gray-12"
				/>
				%
			</div>
		</div>
	);
}

function NumberField({
	label,
	value,
	onChange,
	onBlur,
	step,
}: {
	label: string;
	value: number;
	onChange: (n: number) => void;
	onBlur: () => void;
	step?: string;
}) {
	const id = useId();
	return (
		<div>
			<label htmlFor={id} className="block text-10px font-bold text-gray-11 uppercase">{label}</label>
			<input id={id}
				type="number"
				step={step}
				className="w-full p-2 text-2 border border-gray-6 rounded bg-gray-1 outline-none"
				value={value}
				onChange={(e) => onChange(Number(e.target.value) || 0)}
				onBlur={onBlur}
			/>
		</div>
	);
}

function MoneyField({
	label,
	value,
	onChange,
	onBlur,
	focusRing,
}: {
	label: string;
	value: number;
	onChange: (n: number) => void;
	onBlur: () => void;
	focusRing?: string;
}) {
	const id = useId();
	return (
		<div>
			<label htmlFor={id} className="block text-10px font-bold text-gray-11 uppercase">{label}</label>
			<div className="relative">
				<span className="absolute left-3 top-2 text-gray-11 text-2">$</span>
				<input id={id}
					type="number"
					step="0.01"
					className={`w-full pl-6 p-2 text-2 border border-gray-6 rounded bg-gray-1 outline-none ${focusRing ?? ""}`}
					value={value}
					onChange={(e) => onChange(Number(e.target.value) || 0)}
					onBlur={onBlur}
				/>
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// Recommendations
// ---------------------------------------------------------------------------

function RecommendationsPanel({
	recommendations,
}: {
	recommendations: { type: "ad" | "software"; message: string; detail: string }[];
}) {
	const t = useTranslations("publicPages.planClient.insights");
	return (
		<section className="dark bg-gray-3 text-gray-12 p-6 rounded-2xl shadow-lg border border-gray-6 sticky top-8">
			<h2 className="text-4 font-bold flex items-center gap-2 mb-4 text-emerald-11 border-b border-gray-7 pb-2">
				<Target className="w-5 h-5" /> {t("title")}
			</h2>
			{recommendations.length === 0 ? (
				<p className="text-2 text-gray-11 italic">
					{t("empty")}
				</p>
			) : (
				<div className="space-y-4">
					{recommendations.map((rec) => (
						<div
							key={`${rec.type}-${rec.message}`}
							className="bg-gray-4/50 p-4 rounded-xl border border-gray-7"
						>
							<h3 className="font-semibold text-2 flex items-center gap-2 mb-1">
								{rec.type === "ad" ? (
									<TrendingUp className="w-4 h-4 text-emerald-11" />
								) : (
									<Calendar className="w-4 h-4 text-accent-11" />
								)}
								{rec.message}
							</h3>
							<p className="text-1 text-gray-11 leading-relaxed">{rec.detail}</p>
						</div>
					))}
				</div>
			)}
		</section>
	);
}

// ---------------------------------------------------------------------------
// Platforms / Profiles / Content + previews
// ---------------------------------------------------------------------------

interface PlatformsSectionProps {
	detail: PromotionPlanDetail;
	objective: string;
	dailyBudget: number;
	addPlatform: (name: string) => Promise<void>;
	removePlatform: (id: string) => Promise<void>;
	updatePlatform: (
		id: string,
		patch: { name?: string; followers?: number; position?: number },
	) => Promise<void>;
	addContent: (platformId: string) => Promise<void>;
	updateContent: (id: string, patch: Partial<PromotionPlanContentRow>) => Promise<void>;
	removeContent: (id: string) => Promise<void>;
	submitContentComment: (contentId: string, kind: "post" | "ad", body: string) => Promise<void>;
	onMovePlatform: (id: string, direction: "up" | "down") => void;
	onMoveContent: (id: string, direction: "up" | "down") => void;
}

function PlatformsSection(props: PlatformsSectionProps) {
	const {
		detail,
		objective,
		dailyBudget,
		addPlatform,
		removePlatform,
		updatePlatform,
		addContent,
		updateContent,
		removeContent,
		submitContentComment,
		onMovePlatform,
		onMoveContent,
	} = props;

	const t = useTranslations("publicPages.planClient.platforms");
	const page = useTranslations("publicPages.planClient.page");
	const edit = useContext(CanEditContext);
	const approval = useContext(ApprovalContext);
	const contentByPlatform = useMemo(() => {
		const m = new Map<string, PromotionPlanContentRow[]>();
		for (const c of detail.content) {
			const arr = m.get(c.platform_id) ?? [];
			arr.push(c);
			m.set(c.platform_id, arr);
		}
		return m;
	}, [detail.content]);
	if (!edit && detail.content.length === 0) return null;
	// Whoever only reads the plan has nothing to do at a profile without posts.
	const platforms = edit ? detail.platforms : detail.platforms.filter((p) => contentByPlatform.has(p.id));

	return (
		<section className="bg-gray-1 p-6 rounded-2xl shadow-sm border border-gray-5">
			<div className="flex justify-between items-center mb-6 border-b pb-4">
				<div>
					<h2 className="text-5 font-bold flex items-center gap-2 text-gray-12">
						<Smartphone className="w-6 h-6 text-emerald-11" /> {t("title")}
					</h2>
					<p className="text-2 text-gray-11 mt-1">
						{edit ? t("subtitle") : page(approval.approve ? "reviewIntro" : "readIntro")}
					</p>
					<WhoApproves plan={approval} className="mt-1 text-2 text-gray-11" />
				</div>
				{edit ? <AddPlatformDropdown onAdd={addPlatform} /> : null}
			</div>
			<div className="space-y-8">
				{detail.platforms.length === 0 ? (
					<p className="text-2 text-gray-11 italic text-center py-8 bg-gray-2 rounded-xl border border-dashed border-gray-6">
						{t("empty")}
					</p>
				) : (
					platforms.map((platform, idx) => (
						<PlatformCard
							key={platform.id}
							platform={platform}
							index={idx}
							isFirst={idx === 0}
							isLast={idx === platforms.length - 1}
							content={contentByPlatform.get(platform.id) ?? []}
							objective={objective}
							dailyBudget={dailyBudget}
							onRemove={() => removePlatform(platform.id)}
							onUpdate={(patch) => updatePlatform(platform.id, patch)}
							onMove={(direction) => onMovePlatform(platform.id, direction)}
							onAddContent={() => addContent(platform.id)}
							onUpdateContent={updateContent}
							onRemoveContent={removeContent}
							onMoveContent={onMoveContent}
							commentBuckets={detail.contentComments}
							submitContentComment={submitContentComment}
						/>
					))
				)}
			</div>
		</section>
	);
}

function AddPlatformDropdown({ onAdd }: { onAdd: (name: string) => Promise<void> }) {
	const t = useTranslations("publicPages.planClient.platforms");
	const [open, setOpen] = useState(false);
	return (
		<div className="relative">
			<button
				type="button"
				onClick={() => setOpen((v) => !v)}
				className="flex items-center gap-1 text-2 bg-emerald-700 text-white px-4 py-2 rounded-lg hover:bg-emerald-800 transition-colors font-medium shadow-sm"
			>
				<Plus className="w-4 h-4" /> {t("addProfile")}
			</button>
			{open ? (
				<>
					<button
						type="button"
						className="fixed inset-0 z-40 cursor-default"
						onClick={() => setOpen(false)}
						aria-label={t("closeMenu")}
					/>
					<div className="absolute right-0 top-full pt-2 z-50 w-48">
						<div className="bg-gray-1 border border-gray-6 shadow-xl rounded-xl py-2">
							{PLATFORMS.map((p) => {
								const Icon = p.icon;
								return (
									<button
										key={p.name}
										type="button"
										onClick={async () => {
											setOpen(false);
											await onAdd(p.name);
										}}
										className="w-full flex items-center gap-2 px-4 py-2 hover:bg-gray-2 text-left text-2 text-gray-12 transition-colors"
									>
										<Icon className="w-4 h-4 text-gray-11" /> {p.name}
									</button>
								);
							})}
						</div>
					</div>
				</>
			) : null}
		</div>
	);
}

interface PlatformCardProps {
	platform: PromotionPlanPlatformRow;
	index: number;
	isFirst: boolean;
	isLast: boolean;
	content: PromotionPlanContentRow[];
	objective: string;
	dailyBudget: number;
	onRemove: () => void;
	onUpdate: (patch: { name?: string; followers?: number; position?: number }) => void;
	onMove: (direction: "up" | "down") => void;
	onAddContent: () => void;
	onUpdateContent: (id: string, patch: Partial<PromotionPlanContentRow>) => Promise<void>;
	onRemoveContent: (id: string) => Promise<void>;
	onMoveContent: (id: string, direction: "up" | "down") => void;
	commentBuckets: PromotionPlanDetail["contentComments"];
	submitContentComment: (contentId: string, kind: "post" | "ad", body: string) => Promise<void>;
}

function PlatformCard(props: PlatformCardProps) {
	const rules = useContext(VisitorRulesContext);
	const edit = useContext(CanEditContext);
	const {
		platform,
		index,
		isFirst,
		isLast,
		content,
		objective,
		dailyBudget,
		onRemove,
		onUpdate,
		onMove,
		onAddContent,
		onUpdateContent,
		onRemoveContent,
		onMoveContent,
		commentBuckets,
		submitContentComment,
	} = props;
	const t = useTranslations("publicPages.planClient.platforms");
	const fid = useId();
	const platInfo = PLATFORMS.find((p) => p.name === platform.name);
	const Icon = platInfo?.icon ?? Target;
	const [name, setName] = useState(platform.name);
	const [followers, setFollowers] = useState(platform.followers);
	useEffect(() => setName(platform.name), [platform.name]);
	useEffect(() => setFollowers(platform.followers), [platform.followers]);

	return (
		<div className="bg-gray-2 rounded-2xl border border-gray-6 overflow-hidden shadow-sm">
			<div className="bg-gray-1 p-4 border-b border-gray-6 flex flex-col md:flex-row md:items-center justify-between gap-4">
				<div className="flex items-center gap-4 min-w-0 flex-1">
					{edit ? (
						<ReorderControls
							isFirst={isFirst}
							isLast={isLast}
							onMove={onMove}
							upLabel={t("moveUp", { name: platform.name })}
							downLabel={t("moveDown", { name: platform.name })}
						/>
					) : null}
					<div className="bg-emerald-2 p-3 rounded-xl shrink-0">
						<Icon className="w-6 h-6 text-emerald-11" />
					</div>
					{edit ? (
					<div className="min-w-0 flex-1">
						<div className="flex items-baseline gap-2">
							<input
								type="text"
								value={name}
								onChange={(e) => setName(e.target.value)}
								onBlur={() => {
									const trimmed = name.trim();
									if (!trimmed) {
										setName(platform.name);
										return;
									}
									if (trimmed !== platform.name) onUpdate({ name: trimmed });
								}}
								onKeyDown={(e) => {
									if (e.key === "Enter") (e.target as HTMLInputElement).blur();
								}}
								aria-label={t("profileN", { n: index + 1 })}
								className="font-bold text-4 text-gray-12 bg-transparent outline-none focus:ring-2 focus:ring-emerald-8 rounded px-1 -mx-1 min-w-0"
							/>
							<span className="text-gray-11 font-normal text-2 shrink-0">
								{t("profileN", { n: index + 1 })}
							</span>
						</div>
						<div className="flex items-center gap-2 mt-1">
							<label htmlFor={`${fid}-followers`} className="text-1 text-gray-11 font-medium">{t("followers")}</label>
							<input id={`${fid}-followers`}
								type="number"
								className="w-24 p-1 text-2 border-b border-gray-7 bg-transparent outline-none focus:border-emerald-8 focus:ring-0"
								value={followers}
								onChange={(e) => setFollowers(Number(e.target.value) || 0)}
								onBlur={() => {
									if (followers !== platform.followers) onUpdate({ followers });
								}}
							/>
						</div>
					</div>
					) : (
						<h3 className="font-bold text-4 text-gray-12">{platform.name}</h3>
					)}
				</div>
				{edit ? (
				<div className="flex items-center gap-3 shrink-0">
					{rules.contentRows ? (
					<button
						type="button"
						onClick={onAddContent}
						className="flex items-center gap-1 text-2 text-emerald-11 hover:text-emerald-11 bg-emerald-2 hover:bg-emerald-4 px-3 py-1.5 rounded-lg transition-colors font-medium border border-emerald-5"
					>
						<Plus className="w-4 h-4" /> {t("addContent")}
					</button>
					) : null}
					<ConfirmIconButton
						onConfirm={onRemove}
						ariaLabel={t("removePlatform")}
						idleClassName="text-gray-11 hover:text-red-11 transition-colors p-2 hover:bg-red-3 rounded-lg"
						armedClassName="text-white bg-red-9 hover:bg-red-10 transition-colors px-3 py-2 rounded-lg text-1 font-semibold flex items-center gap-1"
						idle={<Trash2 className="w-5 h-5" />}
						armed={
							<>
								<Trash2 className="w-3.5 h-3.5" /> {t("clickToConfirm")}
							</>
						}
					/>
				</div>
				) : null}
			</div>

			<div className="divide-y divide-gray-6">
				{content.map((c, cIdx) => (
					<ContentRow
						key={c.id}
						content={c}
						index={cIdx}
						isFirst={cIdx === 0}
						isLast={cIdx === content.length - 1}
						platformName={platform.name}
						objective={objective}
						dailyBudget={dailyBudget}
						commentBucket={commentBuckets[c.id] ?? { post: [], ad: [] }}
						onUpdate={(patch) => onUpdateContent(c.id, patch)}
						onRemove={() => onRemoveContent(c.id)}
						onMove={(direction) => onMoveContent(c.id, direction)}
						submitComment={(kind, body) => submitContentComment(c.id, kind, body)}
					/>
				))}
				{content.length === 0 ? (
					<div className="p-8 text-center bg-gray-2/50">
						<p className="text-gray-11 text-2">
							{t("noContent")}
						</p>
					</div>
				) : null}
			</div>
		</div>
	);
}

/**
 * Two-step confirm button. First click swaps the label/icon to a
 * "Click to confirm" state; a second click within `revertAfterMs`
 * actually fires `onConfirm`. We need this because the plan page is
 * often embedded inside an iframe whose sandbox blocks native
 * `window.confirm()` dialogs (they silently return `false`, which
 * meant our previous delete buttons just appeared dead).
 *
 * The component owns its arming state so callers don't have to
 * track per-row UI flags.
 */
function ConfirmIconButton({
	onConfirm,
	idleClassName,
	armedClassName,
	idle,
	armed,
	ariaLabel,
	revertAfterMs = 3500,
}: {
	onConfirm: () => void;
	idleClassName: string;
	armedClassName: string;
	idle: React.ReactNode;
	armed: React.ReactNode;
	ariaLabel: string;
	revertAfterMs?: number;
}) {
	const t = useTranslations("publicPages.planClient.platforms");
	const [isArmed, setIsArmed] = useState(false);
	const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

	useEffect(() => {
		return () => {
			if (timerRef.current) clearTimeout(timerRef.current);
		};
	}, []);

	const handleClick = () => {
		if (isArmed) {
			if (timerRef.current) {
				clearTimeout(timerRef.current);
				timerRef.current = null;
			}
			setIsArmed(false);
			onConfirm();
			return;
		}
		setIsArmed(true);
		timerRef.current = setTimeout(() => {
			setIsArmed(false);
			timerRef.current = null;
		}, revertAfterMs);
	};

	return (
		<button
			type="button"
			onClick={handleClick}
			aria-label={isArmed ? t("confirmAria", { label: ariaLabel }) : ariaLabel}
			className={isArmed ? armedClassName : idleClassName}
		>
			{isArmed ? armed : idle}
		</button>
	);
}

/**
 * Vertical pair of up/down chevrons used to reorder both platforms and
 * content rows. Buttons at the boundary are visually disabled so the
 * affordance is obvious without removing them from the layout.
 */
function ReorderControls({
	isFirst,
	isLast,
	onMove,
	upLabel,
	downLabel,
}: {
	isFirst: boolean;
	isLast: boolean;
	onMove: (direction: "up" | "down") => void;
	upLabel: string;
	downLabel: string;
}) {
	return (
		<div className="flex flex-col gap-0.5 shrink-0">
			<button
				type="button"
				onClick={() => onMove("up")}
				disabled={isFirst}
				aria-label={upLabel}
				className="p-1 rounded text-gray-11 hover:text-gray-12 hover:bg-gray-3 disabled:opacity-30 disabled:cursor-not-allowed"
			>
				<ChevronUp className="w-4 h-4" />
			</button>
			<button
				type="button"
				onClick={() => onMove("down")}
				disabled={isLast}
				aria-label={downLabel}
				className="p-1 rounded text-gray-11 hover:text-gray-12 hover:bg-gray-3 disabled:opacity-30 disabled:cursor-not-allowed"
			>
				<ChevronDown className="w-4 h-4" />
			</button>
		</div>
	);
}

// ---------------------------------------------------------------------------
// Content payload editor (title, body, media URL, CTA)
// ---------------------------------------------------------------------------

interface ContentPayloadEditorProps {
	content: PromotionPlanContentRow;
	onUpdate: (patch: Partial<PromotionPlanContentRow>) => Promise<void>;
}

function ContentPayloadEditor({ content, onUpdate }: ContentPayloadEditorProps) {
	const t = useTranslations("publicPages.planClient.content");
	const fid = useId();
	const [title, setTitle] = useState(content.title);
	const [body, setBody] = useState(content.body);
	const [mediaUrl, setMediaUrl] = useState(content.media_url);
	const [ctaLabel, setCtaLabel] = useState(content.cta_label);
	const [ctaUrl, setCtaUrl] = useState(content.cta_url);
	useEffect(() => setTitle(content.title), [content.title]);
	useEffect(() => setBody(content.body), [content.body]);
	useEffect(() => setMediaUrl(content.media_url), [content.media_url]);
	useEffect(() => setCtaLabel(content.cta_label), [content.cta_label]);
	useEffect(() => setCtaUrl(content.cta_url), [content.cta_url]);

	return (
		<div className="bg-gray-1 border border-gray-6 rounded-xl p-5 shadow-sm space-y-4">
			<div>
				<label htmlFor={`${fid}-title`} className="block text-1 font-bold text-gray-11 uppercase tracking-wider mb-1">
					{t("titleHook")}
				</label>
				<input id={`${fid}-title`}
					type="text"
					placeholder={t("titlePlaceholder")}
					value={title}
					onChange={(e) => setTitle(e.target.value)}
					onBlur={() => {
						if (title !== content.title) onUpdate({ title });
					}}
					className="w-full p-2 border border-gray-6 rounded-lg outline-none focus:ring-2 focus:ring-emerald-8 text-2"
				/>
			</div>
			<div>
				<label htmlFor={`${fid}-body`} className="block text-1 font-bold text-gray-11 uppercase tracking-wider mb-1">
					{t("body")}
				</label>
				<textarea id={`${fid}-body`}
					placeholder={t("bodyPlaceholder")}
					rows={3}
					value={body}
					onChange={(e) => setBody(e.target.value)}
					onBlur={() => {
						if (body !== content.body) onUpdate({ body });
					}}
					className="w-full p-2 border border-gray-6 rounded-lg outline-none focus:ring-2 focus:ring-emerald-8 text-2"
				/>
			</div>

			<div className="grid grid-cols-1 md:grid-cols-[1fr_140px] gap-3">
				<div>
					<label htmlFor={`${fid}-media-url`} className="block text-1 font-bold text-gray-11 uppercase tracking-wider mb-1">
						{t("mediaUrl")}
					</label>
					<input id={`${fid}-media-url`}
						type="url"
						placeholder={t("mediaPlaceholder")}
						value={mediaUrl}
						onChange={(e) => setMediaUrl(e.target.value)}
						onBlur={() => {
							// Sending just `media_url` lets the server auto-derive
							// `media_kind` from the URL; the user can still
							// override via the dropdown afterwards.
							if (mediaUrl !== content.media_url) onUpdate({ media_url: mediaUrl });
						}}
						className="w-full p-2 border border-gray-6 rounded-lg outline-none focus:ring-2 focus:ring-emerald-8 text-2"
					/>
				</div>
				<div>
					<label htmlFor={`${fid}-media-kind`} className="block text-1 font-bold text-gray-11 uppercase tracking-wider mb-1">
						{t("type")}
					</label>
					<select id={`${fid}-media-kind`}
						value={content.media_kind}
						onChange={(e) => onUpdate({ media_kind: e.target.value as MediaKind })}
						className="w-full p-2 border border-gray-6 rounded-lg bg-gray-1 outline-none focus:ring-2 focus:ring-emerald-8 text-2"
					>
						{ALLOWED_MEDIA_KINDS.map((k) => (
							<option key={k} value={k}>
								{t(`kinds.${k}` as never)}
							</option>
						))}
					</select>
				</div>
			</div>
			{mediaUrl ? (
				<p className="text-10px text-gray-11">
					{t.rich("autoDetected", {
						kind: t(`kinds.${detectMediaKind(mediaUrl)}` as never),
						b: (chunks) => <strong>{chunks}</strong>,
					})}
				</p>
			) : null}

			<div className="grid grid-cols-1 md:grid-cols-[140px_1fr] gap-3">
				<div>
					<label htmlFor={`${fid}-cta-label`} className="block text-1 font-bold text-gray-11 uppercase tracking-wider mb-1">
						{t("ctaLabel")}
					</label>
					<input id={`${fid}-cta-label`}
						type="text"
						placeholder={t("ctaPlaceholder")}
						value={ctaLabel}
						onChange={(e) => setCtaLabel(e.target.value)}
						onBlur={() => {
							if (ctaLabel !== content.cta_label) onUpdate({ cta_label: ctaLabel });
						}}
						className="w-full p-2 border border-gray-6 rounded-lg outline-none focus:ring-2 focus:ring-emerald-8 text-2"
					/>
				</div>
				<div>
					<label htmlFor={`${fid}-cta-url`} className="block text-1 font-bold text-gray-11 uppercase tracking-wider mb-1">
						{t("ctaUrl")}
					</label>
					<input id={`${fid}-cta-url`}
						type="url"
						placeholder="https://yourbrand.com/landing"
						value={ctaUrl}
						onChange={(e) => setCtaUrl(e.target.value)}
						onBlur={() => {
							if (ctaUrl !== content.cta_url) onUpdate({ cta_url: ctaUrl });
						}}
						className="w-full p-2 border border-gray-6 rounded-lg outline-none focus:ring-2 focus:ring-emerald-8 text-2"
					/>
				</div>
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// Ad-targeting fields with local state + blur-commit (was firing a PATCH
// on every keystroke before — this batches each field into a single save
// when the user tabs / clicks away).
// ---------------------------------------------------------------------------

/** Labels and placeholders: publicPages.planClient.targeting.<key> and <key>Placeholder. */
const TARGETING_FIELDS: ReadonlyArray<{
	key: keyof PromotionPlanContentRow["targeting"];
	type?: "select";
}> = [{ key: "age" }, { key: "gender", type: "select" }, { key: "location" }, { key: "interests" }];

function TargetingFields({
	targeting,
	onUpdate,
}: {
	targeting: PromotionPlanContentRow["targeting"];
	onUpdate: (patch: Partial<PromotionPlanContentRow>) => Promise<void>;
}) {
	// Mirror server state in local state so typing doesn't trigger a save
	// on every keystroke. Reset whenever the server value changes (e.g.
	// after a successful PATCH or someone else's edit).
	const t = useTranslations("publicPages.planClient.targeting");
	const fid = useId();
	const [local, setLocal] = useState(targeting);
	useEffect(() => setLocal(targeting), [targeting]);

	const flush = (key: keyof PromotionPlanContentRow["targeting"]) => {
		if ((local[key] ?? "") === (targeting[key] ?? "")) return;
		onUpdate({ targeting: { ...targeting, ...local } });
	};

	return (
		<div className="space-y-3">
			{TARGETING_FIELDS.map((field) => (
				<div key={field.key}>
					<label htmlFor={`${fid}-${field.key}`} className="block text-10px font-bold text-gray-11 uppercase">
						{t(field.key as never)}
					</label>
					{field.type === "select" ? (
						<select
							id={`${fid}-${field.key}`}
							value={local[field.key] ?? "All"}
							onChange={(e) => {
								const next = { ...local, [field.key]: e.target.value };
								setLocal(next);
								// Selects commit immediately — no "typing" intermediate state.
								onUpdate({ targeting: { ...targeting, ...next } });
							}}
							className="w-full p-1.5 text-2 border-b border-gray-7 bg-transparent outline-none focus:border-accent-8"
						>
							<option value="All">{t("genderAll")}</option>
							<option value="Men">{t("men")}</option>
							<option value="Women">{t("women")}</option>
						</select>
					) : (
						<input
							id={`${fid}-${field.key}`}
							type="text"
							placeholder={t(`${field.key}Placeholder` as never)}
							value={local[field.key] ?? ""}
							onChange={(e) => setLocal((prev) => ({ ...prev, [field.key]: e.target.value }))}
							onBlur={() => flush(field.key)}
							className="w-full p-1.5 text-2 border-b border-gray-7 bg-transparent outline-none focus:border-accent-8"
						/>
					)}
				</div>
			))}
		</div>
	);
}

interface ContentRowProps {
	content: PromotionPlanContentRow;
	index: number;
	isFirst: boolean;
	isLast: boolean;
	platformName: string;
	objective: string;
	dailyBudget: number;
	commentBucket: { post: PromotionPlanCommentRow[]; ad: PromotionPlanCommentRow[] };
	onUpdate: (patch: Partial<PromotionPlanContentRow>) => Promise<void>;
	onRemove: () => Promise<void>;
	onMove: (direction: "up" | "down") => void;
	submitComment: (kind: "post" | "ad", body: string) => Promise<void>;
}

function ContentRow(props: ContentRowProps) {
	const {
		content: c,
		index,
		isFirst,
		isLast,
		platformName,
		objective,
		dailyBudget,
		commentBucket,
		onUpdate,
		onRemove,
		onMove,
		submitComment,
	} = props;

	const t = useTranslations("publicPages.planClient.content");
	const edit = useContext(CanEditContext);
	const fid = useId();
	const [postDraft, setPostDraft] = useState("");
	const [adDraft, setAdDraft] = useState("");
	const [adAmount, setAdAmount] = useState<number>(c.ad_budget_amount);
	useEffect(() => setAdAmount(c.ad_budget_amount), [c.ad_budget_amount]);

	return (
		<div className={`p-6 flex flex-col gap-8 items-start bg-gray-2/50 ${edit ? "xl:flex-row" : "md:flex-row"}`}>
			<div className={`w-full shrink-0 flex justify-center ${edit ? "xl:w-auto" : "md:w-auto"}`}>
				<div className="relative group">
					<PlatformPreview platformName={platformName} objective={objective} content={c} />
					<div className="absolute top-2 left-2 bg-black/80 backdrop-blur text-white text-1 font-bold px-3 py-1 rounded-full shadow-lg z-30">
						{t("itemN", { n: index + 1 })}
					</div>
				</div>
			</div>

			<div className="flex-1 w-full space-y-6">
				{edit ? (
					<>
				<div className="flex justify-between items-center border-b border-gray-6 pb-3 gap-4">
					<div className="flex items-center gap-3">
						<ReorderControls
							isFirst={isFirst}
							isLast={isLast}
							onMove={onMove}
							upLabel={t("moveUp", { n: index + 1 })}
							downLabel={t("moveDown", { n: index + 1 })}
						/>
						<h3 className="font-bold text-gray-12">{t("heading")}</h3>
					</div>
					<ConfirmIconButton
						onConfirm={onRemove}
						ariaLabel={t("removeItemAria")}
						idleClassName="text-gray-11 hover:text-red-11 transition-colors text-1 flex items-center gap-1"
						armedClassName="text-white bg-red-9 hover:bg-red-10 transition-colors text-1 flex items-center gap-1 px-2 py-1 rounded-md font-semibold"
						idle={
							<>
								<Trash2 className="w-3 h-3" /> {t("removeItem")}
							</>
						}
						armed={
							<>
								<Trash2 className="w-3 h-3" /> {t("clickToConfirm")}
							</>
						}
					/>
				</div>

				<ContentPayloadEditor content={c} onUpdate={onUpdate} />

				<h3 className="font-bold text-gray-12 border-b border-gray-6 pb-3">
					{t("distribution")}
				</h3>

				<div className="flex flex-wrap gap-4">
					<label
						className={`flex items-center gap-2 px-4 py-3 border rounded-xl transition-all cursor-pointer ${c.is_post ? "border-emerald-8 bg-emerald-2 text-emerald-12" : "border-gray-6 bg-gray-1 text-gray-11"}`}
					>
						<input
							type="checkbox"
							className="w-4 h-4 text-emerald-11 rounded focus:ring-emerald-8"
							checked={c.is_post}
							onChange={(e) => onUpdate({ is_post: e.target.checked })}
						/>
						<span className="font-semibold text-2">{t("organicPost")}</span>
					</label>
					<label
						className={`flex items-center gap-2 px-4 py-3 border rounded-xl transition-all cursor-pointer ${c.is_ad ? "border-accent-8 bg-accent-2 text-accent-12" : "border-gray-6 bg-gray-1 text-gray-11"}`}
					>
						<input
							type="checkbox"
							className="w-4 h-4 text-accent-11 rounded focus:ring-accent-8"
							checked={c.is_ad}
							onChange={(e) => onUpdate({ is_ad: e.target.checked })}
						/>
						<span className="font-semibold text-2">{t("paidAd")}</span>
					</label>
				</div>

				{!c.is_post && !c.is_ad ? (
					<p className="text-amber-11 text-2 font-medium bg-amber-2 p-3 rounded-lg border border-amber-6">
						{t("selectOne")}
					</p>
				) : null}

				{c.is_ad ? (
					<div className="bg-gray-1 border border-accent-6 rounded-xl p-5 shadow-sm space-y-5">
						<h4 className="font-bold text-gray-12 flex items-center gap-2">
							<TrendingUp className="w-4 h-4 text-accent-11" /> {t("adConfig")}
						</h4>
						<div className="bg-amber-2 text-amber-12 text-1 p-3 rounded-lg border border-amber-6">
							{t.rich("compliance", { b: (chunks) => <strong>{chunks}</strong> })}
						</div>
						<div className="grid grid-cols-1 md:grid-cols-2 gap-4">
							<div className="space-y-2">
								<span id={`${fid}-allocation`} className="block text-1 font-semibold text-gray-11 uppercase">
									{t("dailyAllocation")}
								</span>
								<div role="radiogroup" aria-labelledby={`${fid}-allocation`} className="flex gap-4 mb-2">
									<label className="flex items-center gap-2 text-2 cursor-pointer">
										<input
											type="radio"
											name={`budgetMode-${c.id}`}
											checked={c.ad_budget_mode === "dynamic"}
											onChange={() => onUpdate({ ad_budget_mode: "dynamic" })}
											className="text-accent-11 focus:ring-accent-8"
										/>
										{t("dynamic")}
									</label>
									<label className="flex items-center gap-2 text-2 cursor-pointer">
										<input
											type="radio"
											name={`budgetMode-${c.id}`}
											checked={c.ad_budget_mode === "fixed"}
											onChange={() => onUpdate({ ad_budget_mode: "fixed" })}
											className="text-accent-11 focus:ring-accent-8"
										/>
										{t("fixedAmount")}
									</label>
								</div>
								{c.ad_budget_mode === "fixed" ? (
									<div className="flex items-center gap-2 mt-2">
										<span className="text-gray-11">$</span>
										<input
											type="number"
											className="w-full p-2 border border-gray-6 rounded-lg outline-none focus:ring-2 focus:ring-accent-8 text-2"
											value={adAmount}
											onChange={(e) => setAdAmount(Number(e.target.value) || 0)}
											onBlur={() => {
												const clamped = dailyBudget > 0 ? Math.min(adAmount, dailyBudget) : adAmount;
												if (clamped !== c.ad_budget_amount) {
													onUpdate({ ad_budget_amount: clamped });
												}
											}}
											max={dailyBudget}
										/>
										<span className="text-1 text-gray-11 whitespace-nowrap">
											{t("perDayMax", { max: `$${dailyBudget}` })}
										</span>
									</div>
								) : null}
							</div>
							<TargetingFields targeting={c.targeting} onUpdate={onUpdate} />
						</div>
					</div>
				) : null}

					</>
				) : (
					<div className="space-y-2">
						<h4 className="text-4 font-bold text-gray-12">{c.title || t("heading")}</h4>
						{c.body ? <p className="whitespace-pre-wrap text-3 text-gray-12">{c.body}</p> : null}
						{c.is_ad ? <p className="text-2 text-gray-11">{t("paidAd")}</p> : null}
					</div>
				)}

				<div className={`grid grid-cols-1 gap-6 pt-4 border-t border-gray-6 ${edit || (c.is_post && c.is_ad) ? "md:grid-cols-2" : ""}`}>
					{c.is_post ? (
						<ReviewBlock
							title={t("organicReview")}
							accent="emerald"
							status={c.post_status}
							onSetStatus={(s) =>
								onUpdate({ post_status: s as PromotionPlanContentRow["post_status"] })
							}
							comments={commentBucket.post}
							draft={postDraft}
							setDraft={setPostDraft}
							onSubmit={async () => {
								await submitComment("post", postDraft);
								setPostDraft("");
							}}
						/>
					) : null}
					{c.is_ad ? (
						<ReviewBlock
							title={t("adReview")}
							accent="blue"
							status={c.ad_status}
							onSetStatus={(s) =>
								onUpdate({ ad_status: s as PromotionPlanContentRow["ad_status"] })
							}
							comments={commentBucket.ad}
							draft={adDraft}
							setDraft={setAdDraft}
							onSubmit={async () => {
								await submitComment("ad", adDraft);
								setAdDraft("");
							}}
						/>
					) : null}
				</div>
			</div>
		</div>
	);
}

interface ReviewBlockProps {
	title: string;
	accent: "emerald" | "blue";
	status: "pending" | "approved" | "rejected";
	onSetStatus: (s: "approved" | "rejected") => void;
	comments: PromotionPlanCommentRow[];
	draft: string;
	setDraft: (v: string) => void;
	onSubmit: () => Promise<void>;
}

function ReviewBlock(props: ReviewBlockProps) {
	const { title, accent, status, onSetStatus, comments, draft, setDraft, onSubmit } = props;
	const t = useTranslations("publicPages.planClient.review");
	const rules = useContext(VisitorRulesContext);
	const { approve } = useContext(ApprovalContext);
	const accentBtn = accent === "emerald" ? "bg-emerald-700 border-emerald-700" : "bg-accent-9 border-accent-8";
	const accentHover = accent === "emerald" ? "hover:bg-emerald-3" : "hover:bg-accent-3";
	const statusClass =
		status === "approved"
			? accent === "emerald"
				? "bg-emerald-3 text-emerald-12"
				: "bg-accent-3 text-accent-11"
			: status === "rejected"
				? "bg-red-3 text-red-11"
				: "bg-gray-4 text-gray-11";
	return (
		<div className="space-y-3">
			<div className="space-y-2">
				<p className="text-2 font-semibold text-gray-11 flex items-center justify-between">
					{title}
					<span
						className={`text-10px px-2 py-0.5 rounded-full uppercase tracking-wider font-bold ${statusClass}`}
					>
						{t(`status.${status}` as never)}
					</span>
				</p>
				{approve ? (
					<div className="flex gap-2">
						<button
							type="button"
							onClick={() => onSetStatus("approved")}
							className={`flex-1 flex items-center justify-center gap-1.5 p-2 rounded-lg text-2 font-bold transition-all border ${
								status === "approved" ? `${accentBtn} text-white shadow-sm` : `bg-gray-1 text-gray-11 ${accentHover} border-gray-6`
							}`}
						>
							<ThumbsUp className="w-4 h-4" /> {t("approve")}
						</button>
						<button
							type="button"
							onClick={() => onSetStatus("rejected")}
							className={`flex-1 flex items-center justify-center gap-1.5 p-2 rounded-lg text-2 font-bold transition-all border ${
								status === "rejected"
									? "bg-red-9 text-white border-red-8 shadow-sm"
									: "bg-gray-1 text-gray-11 hover:bg-red-3 border-gray-6"
							}`}
						>
							<ThumbsDown className="w-4 h-4" /> {t("reject")}
						</button>
					</div>
				) : null}
			</div>

			<div className="bg-gray-2 rounded-xl p-3 border border-gray-5">
				{comments.length > 0 ? (
					<div className="space-y-2 mb-3 max-h-40 overflow-y-auto pr-1">
						{comments.map((cm) => (
							<div key={cm.id} className="bg-gray-1 p-2.5 rounded-lg border border-gray-5 shadow-sm">
								<p className={`text-10px font-bold mb-0.5 ${accent === "emerald" ? "text-emerald-12" : "text-accent-11"}`}>
									{cm.author_name} · {new Date(cm.created_at).toLocaleString()}
								</p>
								<p className="text-1 text-gray-12 whitespace-pre-wrap">{cm.body}</p>
							</div>
						))}
					</div>
				) : null}
				{rules.comments ? (
				<div className="flex flex-col gap-2">
					<textarea
						className="w-full p-2 text-1 border border-gray-6 rounded-lg focus:ring-1 focus:ring-accent-8 outline-none resize-none bg-gray-1"
						rows={2}
						placeholder={accent === "emerald" ? t("feedbackOrganic") : t("feedbackAd")}
						value={draft}
						onChange={(e) => setDraft(e.target.value)}
					/>
					<button
						type="button"
						onClick={onSubmit}
						className={`self-end inline-flex items-center gap-1 px-3 py-1.5 rounded-md text-1 font-bold transition-colors ${accent === "emerald" ? "bg-emerald-3 hover:bg-emerald-4 text-emerald-12" : "bg-accent-3 hover:bg-accent-4 text-accent-12"}`}
					>
						<Send className="w-3 h-3" /> {t("submitNote")}
					</button>
				</div>
				) : null}
			</div>
		</div>
	);
}

// ---------------------------------------------------------------------------
// Mock platform preview
// ---------------------------------------------------------------------------

interface PlatformPreviewProps {
	platformName: string;
	objective: string;
	content: PromotionPlanContentRow;
}

function PlatformPreview({ platformName, objective, content }: PlatformPreviewProps) {
	const t = useTranslations("publicPages.planClient");
	const platInfo = PLATFORMS.find((p) => p.name === platformName);
	if (!platInfo) return null;
	const Icon = platInfo.icon;

	const objectiveKey = OBJECTIVE_KEYS[objective];
	const objectiveLabel = objectiveKey ? t(`objectives.${objectiveKey}` as never) : objective;
	const titleFallback = content.title || t("preview.titleFallback", { platform: platformName });
	const bodyFallback =
		content.body ||
		t("preview.bodyFallback", { platform: platformName, objective: objectiveLabel.toLowerCase() });
	const ctaLabel = content.cta_label || t("preview.learnMore");

	if (platInfo.type === "vertical") {
		return (
			<div className="dark w-ui-280 bg-gray-2 rounded-[2.5rem] p-2 shadow-xl border-[6px] border-gray-5 relative overflow-hidden h-ui-500 flex flex-col mx-auto shrink-0">
				<div className="absolute top-0 left-1/2 -translate-x-1/2 w-32 h-6 bg-gray-3 rounded-b-2xl z-20" />
				<div className="relative flex-grow bg-gray-3 rounded-[2rem] overflow-hidden">
					<MediaSurface content={content} aspect="vertical" />
					<div className="absolute inset-0 bg-gradient-to-t from-gray-2 via-transparent to-transparent z-10 pointer-events-none" />
					<div className="absolute top-8 left-4 z-20 bg-black/40 backdrop-blur-md px-3 py-1 rounded-full flex items-center gap-2">
						<Icon className="w-4 h-4 text-gray-12" />
						<span className="text-1 font-semibold text-gray-12">{platformName}</span>
					</div>
					<div className="absolute bottom-4 left-4 right-16 z-20 space-y-2">
						<div className="flex items-center gap-2">
							<div className="w-8 h-8 rounded-full bg-emerald-9 border-2 border-gray-12" />
							<span className="text-2 font-bold text-gray-12">@yourbrand</span>
						</div>
						<p className="text-2 font-bold text-gray-12 line-clamp-2">{titleFallback}</p>
						<p className="text-1 text-gray-12 line-clamp-3">{bodyFallback}</p>
						{content.cta_url ? (
							<a
								href={content.cta_url}
								target="_blank"
								rel="noopener noreferrer"
								className="inline-block mt-1 bg-gray-12 text-gray-1 text-10px font-bold px-2 py-1 rounded-full"
							>
								{ctaLabel}
							</a>
						) : null}
					</div>
				</div>
			</div>
		);
	}

	return (
		<div className="w-ui-320 bg-gray-1 rounded-2xl p-4 shadow-lg border border-gray-6 shrink-0 mx-auto">
			<div className="flex items-center justify-between mb-4">
				<div className="flex items-center gap-3">
					<div className="w-10 h-10 rounded-full bg-emerald-3 flex items-center justify-center text-emerald-11 font-bold">
						YB
					</div>
					<div>
						<p className="text-2 font-bold text-gray-12 leading-tight">{t("preview.yourBrand")}</p>
						<p className="text-10px text-gray-11">{t("preview.sponsored")}</p>
					</div>
				</div>
				<Icon className="w-5 h-5 text-gray-8" />
			</div>
			<p className="text-2 font-bold text-gray-12 mb-1 leading-tight">{titleFallback}</p>
			<p className="text-2 text-gray-12 mb-3 leading-relaxed line-clamp-3">{bodyFallback}</p>
			<div className="w-full h-40 bg-gray-3 rounded-lg overflow-hidden mb-3 relative">
				<MediaSurface content={content} aspect="feed" />
				{content.cta_url ? (
					<a
						href={content.cta_url}
						target="_blank"
						rel="noopener noreferrer"
						className="absolute bottom-2 right-2 bg-black/60 hover:bg-black/80 px-2 py-1 rounded text-10px text-white font-semibold"
					>
						{ctaLabel}
					</a>
				) : (
					<div className="absolute bottom-2 right-2 bg-black/60 px-2 py-1 rounded text-10px text-white font-semibold">
						{ctaLabel}
					</div>
				)}
			</div>
		</div>
	);
}

/**
 * Renders the media payload for a content piece inside an existing
 * preview container (the parent supplies width / height / positioning).
 * With no media yet it shows an empty picture: nobody else's photo
 * belongs on a post somebody is asked to approve.
 */
function MediaSurface({
	content,
	aspect,
}: {
	content: PromotionPlanContentRow;
	aspect: "vertical" | "feed";
}) {
	const t = useTranslations("publicPages.planClient.preview");
	const opacity = aspect === "vertical" ? "opacity-60" : "";

	if (!content.media_url) {
		return (
			<div role="img" aria-label={t("placeholderAlt")} className="absolute inset-0 flex items-center justify-center bg-linear-to-br from-slate-700 to-slate-950 text-white/40">
				<ImageOff aria-hidden="true" className="h-12 w-12" />
			</div>
		);
	}

	if (content.media_kind === "video") {
		return (
			<video
				src={content.media_url}
				controls
				playsInline
				preload="metadata"
				className={`absolute inset-0 w-full h-full object-cover bg-black ${opacity}`}
			>
				<track kind="captions" />
			</video>
		);
	}

	if (content.media_kind === "embed") {
		return (
			<iframe
				src={toEmbedSrc(content.media_url)}
				title={t("mediaTitle")}
				referrerPolicy="strict-origin-when-cross-origin"
				allow="autoplay; encrypted-media; picture-in-picture"
				allowFullScreen
				className="absolute inset-0 w-full h-full"
			/>
		);
	}

	// 'image' or 'none' (with a URL) — render as image.
	return (
		<img
			src={content.media_url}
			alt={content.title || t("contentAlt")}
			className={`absolute inset-0 w-full h-full object-cover ${opacity}`}
		/>
	);
}

// NOTE: The Fabric.js + ShotStack visual workspace was removed for now.
// The `shotstack_template_id` column on `promotion_plans` and the
// `/api/plan/templates` endpoint are intentionally kept so the canvas
// can be re-introduced later without a data migration. The original
// `CanvasSection` / `TemplatePicker` / `drawTemplate` block lives in
// git history if you need to revive it.
