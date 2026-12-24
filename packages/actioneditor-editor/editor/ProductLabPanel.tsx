"use client";

import { useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { askConfirm } from "@/lib/editor/web-confirm";
import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import { ArrowLeft, ChevronDown, ChevronUp, Copy, Loader2, Package, Plus, Share2, Trash2 } from "lucide-react";
import JSZip from "jszip";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { useTranslations } from "use-intl";
import { providerLabel } from "@/lib/product-lab/planned-by";

import { uploadToAppStorage } from "@/lib/storage/app-upload";
import { UpgradeModal } from "@/components/upgrade-modal";
import { useProjectStore } from "../stores/project-store";
import { useAvatarsStore } from "../stores/avatars-store";
import {
	PRICE_BANDS,
	PRICE_MAX,
	PRICE_MIN,
	PRICE_SWEET_SPOT,
	PRODUCT_TYPES,
	TYPE_CATALOG,
	TYPE_GUIDE,
	WHY_LOW_TICKET,
	buildListingKit,
	clampPrice,
	heuristicProductPlan,
	mergeKeepReadyItems,
	recalcTotalValue,
	shapeOutline,
	calendarIntakeFields,
	calendarLayout,
	calendarSpecOf,
	calendarStarter,
	type CalendarSpec,
	slotsToItems,
	type AssetKind,
	type ProductLabIntake,
	type ProductLabPlan,
	type ProductLabStackItem,
	type ProductLabTemplateGroupLink,
} from "@/lib/product-lab";
import { documentForItem } from "@/lib/product-lab/item-document";
import { buildOnOwnCompute, NoOwnComputeError, ownComputeBuilds } from "./product-lab/build-on-own-compute";
import { buildSlideshowOnDevice } from "./product-lab/build-slideshow-on-device";
import { documentEdited, markDocumentSynced } from "./product-lab/document-edits";
import { openTemplateInEditor } from "./host-open-template";
import { pullItemDocument, pushItemDocument } from "./product-lab/server-documents";
import {
	listLocalDocuments,
	loadLocalDocument,
	saveLocalDocument,
	type DocumentListItem,
	type LocalRecord,
	loadLocalAsset,
	saveLocalAsset,
} from "@/app/(workspace)/document/lib/local/document-idb";
import { exportDocumentToPdfBlob } from "@/app/(workspace)/document/lib/pdf/export-pdf";
import { exportWorkbookToXlsxBlob } from "@/app/(workspace)/document/lib/sheet/export-xlsx";
import { EntityShareDialog } from "./EntityShareDialog";
import { LibraryFilePicker, type LibraryPickedFile } from "./LibraryFilePicker";
import { CollabField } from "./product-lab/collab-field";
import { useProductLabDoc } from "./product-lab/use-product-lab-doc";
import { useGuestSession } from "./GuestSignupCard";
import { CalendarLengthPicker, CalendarOutline } from "./product-lab/CalendarOutline";
import {
	LocalFilePicker,
	assetKindForLocal,
	isLocalFileRef,
	readLocalFileRef,
	type LocalPickedFile,
} from "./product-lab/local-files";
import { canEditPipeline as pipelineEditable, useOfferPipelines } from "./product-lab/use-offer-pipelines";
import {
	deleteLocalOffer,
	duplicateLocalOffer,
	getLocalOffer,
	isLocalOfferId,
	listLocalOffers,
	newLocalOfferId,
	saveLocalOffer,
} from "./product-lab/local-offers";

const INPUT =
	"w-full bg-background border border-border rounded-md px-3 py-2 text-2 text-text-primary placeholder:text-text-muted focus:outline-none focus:border-primary/50";

const MEDIA_OPTIONS: Array<Exclude<AssetKind, "file">> = [
	"pdf",
	"worksheet",
	"images",
	"slideshow",
	"talking_avatar",
	"t2v",
	"i2v",
];

const ALL_MEDIA = [...MEDIA_OPTIONS];
/**
 * What the Claude artifact can build: documents, sheets and slideshows made in the page. Pictures
 * and AI clips need a GPU it cannot reach (pictures come from the person's own files there).
 */
const ARTIFACT_BUILDS = new Set<AssetKind>(["pdf", "worksheet", "slideshow"]);
const ARTIFACT_MEDIA = MEDIA_OPTIONS.filter((id) => id === "images" || ARTIFACT_BUILDS.has(id));
/** The media choices offered, and an intake limited to them, in the Claude artifact. */
function mediaOptions(): Array<Exclude<AssetKind, "file">> {
	return isClaudeArtifact() ? ARTIFACT_MEDIA : MEDIA_OPTIONS;
}
function artifactIntake(intake: ProductLabIntake): ProductLabIntake {
	if (!isClaudeArtifact()) return intake;
	return { ...intake, media: (intake.media ?? ARTIFACT_MEDIA).filter((id) => ARTIFACT_MEDIA.includes(id as Exclude<AssetKind, "file">)) };
}
const VIDEO_KINDS = new Set<AssetKind>(["slideshow", "talking_avatar", "t2v", "i2v"]);

/** Group names "Plan template groups" proposes: one per video in the stack, plus a promo. */
function proposedGroupNames(plan: ProductLabPlan | null, items: ProductLabStackItem[], intake: ProductLabIntake): string[] {
	const base = plan?.name?.trim() || intake.niche.trim() || "Offer";
	const names = [`${base} — promo`];
	for (const item of items) {
		if (VIDEO_KINDS.has(item.kind)) names.push(item.title);
	}
	return [...new Set(names)];
}

type OfferListRow = {
	id: string;
	name: string;
	updatedAt: string;
	itemCount?: number;
	sharedRole?: "editor" | "viewer";
	plan?: ProductLabPlan | null;
};

type Membership = {
	role: "owner" | "editor" | "viewer";
	ownerId: string;
	collaboratorsMayGenerate: boolean;
};

export function ProductLabPanel({
	isOpen,
	onClose,
	inShell = false,
}: {
	isOpen: boolean;
	onClose: () => void;
	/** Parent dialog owns the chrome. Skip this panel's own Dialog. */
	inShell?: boolean;
}) {
	// Offers live on the server, per account; a guest's offers live in this browser (IndexedDB).
		const t = useTranslations("editorPanelsB.productLabPanel");
	const tDialogs = useTranslations("editorDialogs.productLabPanel");
	const formFieldId = useId();
	const guest = useGuestSession();
	const projectId = useProjectStore((s) => s.project?.id);
	const avatars = useAvatarsStore((s) => s.avatars);
	const fetchAvatars = useAvatarsStore((s) => s.fetchAvatars);
	const avatarsLoaded = useAvatarsStore((s) => s.loaded);
	const localBlobs = useRef<Map<string, { blob: Blob; ext: string }>>(new Map());
	const liveCollabRef = useRef(false);
	const [step, setStep] = useState<0 | 1 | 3 | 4 | 5 | 6>(0);
	const [offers, setOffers] = useState<OfferListRow[]>([]);
	const [intake, setIntake] = useState<ProductLabIntake>({
		niche: "",
		problem: "",
		audience: "",
		priceUsd: 17,
		productType: "auto",
	});
	const [plan, setPlan] = useState<ProductLabPlan | null>(null);
	const [items, setItems] = useState<ProductLabStackItem[]>([]);
	const [offerId, setOfferId] = useState<string | null>(null);
	const [membership, setMembership] = useState<Membership | null>(null);
	const [heuristicNote, setHeuristicNote] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [shareOpen, setShareOpen] = useState(false);
	const [pickerOpen, setPickerOpen] = useState(false);
	const [salesCopy, setSalesCopy] = useState("");
	const [ownerEntitled, setOwnerEntitled] = useState(true);
	const [upgradeOpen, setUpgradeOpen] = useState(false);
	const [collabSnapshot, setCollabSnapshot] = useState<string | null>(null);
	const [localDocs, setLocalDocs] = useState<DocumentListItem[]>([]);
	const [localDocsOpen, setLocalDocsOpen] = useState(false);
	const { pipelines, createGroups } = useOfferPipelines({ enabled: isOpen, guest });
	const [localPickerOpen, setLocalPickerOpen] = useState(false);
	/** A stack item a guest is filling with a file from this browser. */
	const [fillItemId, setFillItemId] = useState<string | null>(null);
	const [groupsOpen, setGroupsOpen] = useState(false);
	const [planningWhere, setPlanningWhere] = useState<"tab" | "cloud" | null>(null);
	const [priceDraft, setPriceDraft] = useState("");
	const planRef = useRef<ProductLabPlan | null>(null);
	planRef.current = plan;
	const itemsRef = useRef<ProductLabStackItem[]>([]);
	itemsRef.current = items;
	/** A server offer id; null for a new offer or one kept in this browser. */
	const remoteId = offerId && !isLocalOfferId(offerId) ? offerId : null;
	const localOffer = isLocalOfferId(offerId);

	const canEdit = membership?.role !== "viewer";
	const isOwner = membership?.role === "owner" || !membership;
	const canGenerate =
		canEdit && (isOwner || membership?.collaboratorsMayGenerate !== false) && ownerEntitled;
	const hideCloudVideo = guest;

	const refetchOffer = useCallback(async () => {
		if (!offerId || isLocalOfferId(offerId)) return;
		const res = await fetch(`/api/product-lab/offers/${offerId}`, { credentials: "include" });
		const json = await res.json();
		if (!res.ok) return;
		setItems(json.offer?.items ?? []);
		if (json.offer?.plan) {
			setPlan((prev) => {
				if (!prev || !liveCollabRef.current) return json.offer.plan;
				return {
					...json.offer.plan,
					name: prev.name,
					promise: prev.promise,
					outline: prev.outline,
				};
			});
		}
		if (json.membership) setMembership(json.membership);
		if (typeof json.ownerEntitled === "boolean") setOwnerEntitled(json.ownerEntitled);
		if (json.offer?.intake) setIntake((prev) => ({ ...prev, ...json.offer.intake }));
		const kit = json.offer?.strategy?.listingKit;
		if (kit?.salesCopy) setSalesCopy(kit.salesCopy);
	}, [offerId]);

	const persistTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const collab = useProductLabDoc({
		offerId: remoteId,
		canEdit,
		snapshotB64: collabSnapshot,
		onFlushSnapshot: (b64, fields) => {
			if (!remoteId || !canEdit) return;
			liveCollabRef.current = true;
			const current = planRef.current;
			let nextPlan = current;
			if (current) {
				nextPlan = { ...current };
				if (typeof fields["offer.name"] === "string") nextPlan.name = fields["offer.name"];
				if (typeof fields["offer.promise"] === "string") nextPlan.promise = fields["offer.promise"];
				if (current.outline?.length) {
					nextPlan.outline = current.outline.map((section, i) => ({
						title: fields[`outline:${i}.title`] ?? section.title,
						body: fields[`outline:${i}.body`] ?? section.body,
					}));
				}
			}
			if (nextPlan) planRef.current = nextPlan;
			void fetch(`/api/product-lab/offers/${remoteId}`, {
				method: "PATCH",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					collabSnapshot: b64,
					name: nextPlan?.name,
					plan: nextPlan ?? undefined,
				}),
			});
		},
		onText: (fieldId, text) => {
			liveCollabRef.current = true;
			if (fieldId === "offer.name") setPlan((p) => (p ? { ...p, name: text } : p));
			else if (fieldId === "offer.promise") setPlan((p) => (p ? { ...p, promise: text } : p));
			else if (fieldId.startsWith("outline:") && fieldId.endsWith(".title")) {
				const i = Number(fieldId.slice(8, fieldId.indexOf(".")));
				if (!Number.isFinite(i)) return;
				setPlan((p) => {
					if (!p?.outline) return p;
					const outline = p.outline.map((s, idx) => (idx === i ? { ...s, title: text } : s));
					return { ...p, outline };
				});
			} else if (fieldId.startsWith("outline:") && fieldId.endsWith(".body")) {
				const i = Number(fieldId.slice(8, fieldId.indexOf(".")));
				if (!Number.isFinite(i)) return;
				setPlan((p) => {
					if (!p?.outline) return p;
					const outline = p.outline.map((s, idx) => (idx === i ? { ...s, body: text } : s));
					return { ...p, outline };
				});
			} else if (fieldId.startsWith("item:") && fieldId.endsWith(".title")) {
				const id = fieldId.slice(5, fieldId.indexOf("."));
				setItems((prev) => prev.map((i) => (i.id === id ? { ...i, title: text } : i)));
			} else if (fieldId.startsWith("item:") && fieldId.endsWith(".brief")) {
				const id = fieldId.slice(5, fieldId.indexOf("."));
				setItems((prev) => prev.map((i) => (i.id === id ? { ...i, brief: text } : i)));
			}
		},
	});

	const loadList = useCallback(async () => {
		if (guest) {
			const rows = await listLocalOffers().catch(() => []);
			setOffers(rows.map((r) => ({ id: r.id, name: r.name, updatedAt: r.updatedAt, itemCount: r.itemCount })));
			return;
		}
		const res = await fetch("/api/product-lab/offers", {
			credentials: "include",
		});
		const json = await res.json();
		setOffers(json.offers ?? []);
	}, [guest]);

	useEffect(() => {
		if (!isOpen || step !== 0) return;
		void loadList().catch(() => {});
	}, [isOpen, step, loadList]);

	// A guest's offer saves to this browser as it changes.
	useEffect(() => {
		if (!isOpen || !offerId || !isLocalOfferId(offerId)) return;
		const timer = setTimeout(() => {
			void saveLocalOffer({
				id: offerId,
				name: plan?.name || intake.niche || "Untitled offer",
				intake,
				plan,
				items,
				salesCopy,
			}).catch(() => setError(t("errors.saveInBrowser")));
		}, 400);
		return () => clearTimeout(timer);
	}, [isOpen, offerId, plan, items, intake, salesCopy, t]);

	const clearOffer = useCallback(() => {
		setStep(0);
		setPlan(null);
		setItems([]);
		setOfferId(null);
		setError(null);
		setHeuristicNote(null);
		setCollabSnapshot(null);
		setSalesCopy("");
		setMembership(null);
		setLocalDocsOpen(false);
		liveCollabRef.current = false;
		localBlobs.current.clear();
	}, []);

	useEffect(() => {
		if (!isOpen) clearOffer();
	}, [isOpen, clearOffer]);

	useEffect(() => {
		if (!isOpen || avatarsLoaded || hideCloudVideo) return;
		void fetchAvatars();
	}, [isOpen, avatarsLoaded, hideCloudVideo, fetchAvatars]);

	useEffect(() => {
		if (!remoteId) return;
		if (!items.some((i) => i.status === "generating")) return;
		const timer = setInterval(() => void refetchOffer(), 4000);
		return () => clearInterval(timer);
	}, [remoteId, items, refetchOffer]);

	const persistOffer = async (nextPlan: ProductLabPlan, replaceStack = true) => {
		if (guest || localOffer) {
			const id = offerId ?? newLocalOfferId();
			if (!offerId) setOfferId(id);
			return id;
		}
		if (!offerId) {
			const res = await fetch("/api/product-lab/offers", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ intake, plan: nextPlan }),
			});
			const json = await res.json();
			if (!res.ok) throw new Error(json.error ?? t("errors.saveFailed"));
			setOfferId(json.offer.id);
			setMembership({ role: "owner", ownerId: json.offer.userId, collaboratorsMayGenerate: true });
			setItems(json.offer.items ?? nextPlan.assets);
			return json.offer.id as string;
		}
		const res = await fetch(`/api/product-lab/offers/${offerId}`, {
			method: "PATCH",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ plan: nextPlan, replaceStack, mergeKeepReady: !replaceStack, intake }),
		});
		const json = await res.json();
		if (!res.ok) throw new Error(json.error ?? t("errors.saveFailed"));
		if (json.offer?.items) setItems(json.offer.items);
		return offerId;
	};

	const applyLoadedOffer = (json: {
		offer?: {
			plan?: ProductLabPlan | null;
			items?: ProductLabStackItem[];
			intake?: ProductLabIntake;
			collabSnapshot?: string | null;
			strategy?: { listingKit?: { salesCopy?: string } };
		};
		membership?: Membership;
		ownerEntitled?: boolean;
	}) => {
		liveCollabRef.current = false;
		setPlan(json.offer?.plan ?? null);
		setItems(json.offer?.items ?? []);
		setMembership(json.membership ?? null);
		if (typeof json.ownerEntitled === "boolean") setOwnerEntitled(json.ownerEntitled);
		if (json.offer?.intake) setIntake((prev) => ({ ...prev, ...json.offer?.intake }));
		setCollabSnapshot(json.offer?.collabSnapshot ?? null);
		const kit = json.offer?.strategy?.listingKit;
		setSalesCopy(kit?.salesCopy ?? "");
		setStep(4);
	};

	/** The server planner: the cloud box when free, else the catalog outline. */
	const planOnServer = async (replaceStack: boolean) => {
		const res = await fetch("/api/product-lab/plan", {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ intake, offerId: remoteId, replaceStack }),
		});
		const json = await res.json();
		if (!res.ok) throw new Error(json.error ?? t("errors.planFailed"));
		return { plan: json.plan as ProductLabPlan, note: json.heuristic ? (json.message as string) : null };
	};

	const runPlan = async (replaceStack: boolean) => {
		setBusy(true);
		setError(null);
		let next: ProductLabPlan | null = null;
		let note: string | null = null;
		let savedByServer = false;
		let tabReady = false;
		try {
			// First choice: the tab's content-writing model, the one social copy uses.
			const { tabPlannerReady, planInTab } = await import("@/lib/product-lab/plan-in-tab");
			tabReady = await tabPlannerReady();
			if (tabReady) {
				setPlanningWhere("tab");
				next = await planInTab(artifactIntake(intake));
			}
		} catch (e) {
			console.warn("[product-lab] tab planner", e);
		}
		if (!next && !guest) {
			try {
				setPlanningWhere("cloud");
				const out = await planOnServer(replaceStack);
				next = out.plan;
				note = out.note;
				savedByServer = !!remoteId;
			} catch (e) {
				console.warn("[product-lab] server planner", e);
			}
		}
		if (!next) {
			next = heuristicProductPlan(artifactIntake(intake));
			note = !guest
				? t("notes.starterOutline")
				: tabReady
					? t("notes.modelDidNotLoad")
					: t("notes.pickModel");
		}
		setPlanningWhere(null);
		setPlan(next);
		setHeuristicNote(note);
		setStep(4);
		try {
			if (!savedByServer) await persistOffer(next, replaceStack);
			if (remoteId) await refetchOffer();
			else if (guest || localOffer) {
				setItems(replaceStack || !items.length ? next.assets : mergeKeepReadyItems(items, next.assets));
			}
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.saveFailed"));
			setItems(next.assets);
		} finally {
			setBusy(false);
		}
	};

	const applyLocalOffer = (offer: {
		id: string;
		intake: ProductLabIntake;
		plan: ProductLabPlan | null;
		items: ProductLabStackItem[];
		salesCopy?: string;
	}) => {
		liveCollabRef.current = false;
		setOfferId(offer.id);
		setMembership(null);
		setOwnerEntitled(true);
		setIntake((prev) => ({ ...prev, ...offer.intake }));
		setPlan(offer.plan);
		// A build that was running when the tab closed is not running now.
		setItems(offer.items.map((i) => (i.status === "generating" ? { ...i, status: "draft" } : i)));
		setSalesCopy(offer.salesCopy ?? "");
		setCollabSnapshot(null);
		setStep(offer.plan ? 4 : 1);
	};

	/** Write an intake change to the server offer (a local offer autosaves). */
	const saveIntake = (next: ProductLabIntake) => {
		setIntake(next);
		if (!remoteId || !canEdit) return;
		void fetch(`/api/product-lab/offers/${remoteId}`, {
			method: "PATCH",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ intake: next }),
		});
	};

	/** Replace the whole stack: local state, plus the server list for a server offer. */
	const replaceItems = async (next: ProductLabStackItem[]) => {
		const ordered = next.map((item, i) => ({ ...item, sortOrder: i }));
		setItems(ordered);
		if (!remoteId) return;
		await fetch(`/api/product-lab/offers/${remoteId}`, {
			method: "PATCH",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ items: ordered }),
		});
		await refetchOffer();
	};

	const confirmReplan = async () => {
		const hasReady = items.some((i) => i.status === "ready" || i.status === "generating");
		if (!hasReady) {
			void runPlan(true);
			return;
		}
		const replace = await askConfirm(t("confirmReplan"));
		void runPlan(replace);
	};

	const duplicateCurrent = async (id: string) => {
		setBusy(true);
		try {
			if (isLocalOfferId(id)) {
				const copy = await duplicateLocalOffer(id);
				await loadList();
				if (copy) applyLocalOffer(copy);
				return;
			}
			const res = await fetch(`/api/product-lab/offers/${id}/duplicate`, {
				method: "POST",
				credentials: "include",
			});
			const json = await res.json();
			if (!res.ok) throw new Error(json.error ?? t("errors.duplicateFailed"));
			await loadList();
			if (json.offer?.id) {
				const loaded = await fetch(`/api/product-lab/offers/${json.offer.id}`, {
					credentials: "include",
				}).then((r) => r.json());
				setOfferId(json.offer.id);
				applyLoadedOffer(loaded);
			}
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.duplicateFailed"));
		} finally {
			setBusy(false);
		}
	};

	const rewriteListing = async () => {
		if (!remoteId) return;
		setBusy(true);
		setError(null);
		try {
			const res = await fetch(`/api/product-lab/offers/${remoteId}/listing/rewrite`, {
				method: "POST",
				credentials: "include",
			});
			const json = await res.json();
			if (!res.ok) throw new Error(json.error ?? t("errors.rewriteFailed"));
			if (json.kit?.salesCopy) setSalesCopy(json.kit.salesCopy);
			if (json.heuristic) setHeuristicNote(t("notes.rewriteUsedKit"));
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.rewriteFailed"));
		} finally {
			setBusy(false);
		}
	};

	/** A server offer keeps the editable document too, so it opens on any device and for collaborators. */
	const keepOnServer = async (itemId: string, record: LocalRecord) => {
		if (!remoteId) return "ok" as const;
		const kept = await pushItemDocument(remoteId, itemId, record as never, loadLocalAsset);
		if (kept === "too-large") setHeuristicNote(t("notes.docTooLarge"));
		else if (kept === "no-pictures") setHeuristicNote(t("notes.docPicturesTooLarge"));
		return kept;
	};

	const materializeDocument = async (item: ProductLabStackItem) => {
		// The same document the server makes for an agent's build (lib/product-lab/item-document.ts).
		const made = documentForItem({ item, plan, items });
		const record = made.ext === "xlsx" ? made.wb : made.doc;
		await saveLocalDocument(record);
		const blob = made.ext === "xlsx" ? await exportWorkbookToXlsxBlob(made.wb) : await exportDocumentToPdfBlob(made.doc);
		const up = guest ? { url: "" } : await uploadToAppStorage({
			blob,
			filename: `${item.title}.${made.ext}`,
			contentType:
				made.ext === "xlsx"
					? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
					: "application/pdf",
		}).catch(() => ({ url: "" }));
		if (remoteId) {
			await fetch(`/api/product-lab/offers/${remoteId}/items/${item.id}`, {
				method: "PATCH",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					documentId: record.id,
					status: "ready",
					libraryFileId: up.url || undefined,
					libraryFileUrl: up.url || undefined,
				}),
			});
		}
		markDocumentSynced(record);
		if (remoteId) await keepOnServer(item.id, record);
		// Kept for the zip only when the server has no copy (a guest, or a failed upload).
		if (remoteId && up.url) localBlobs.current.delete(item.id);
		else localBlobs.current.set(item.id, { blob, ext: made.ext });
		return { documentId: record.id, blob, ext: made.ext };
	};

	/**
	 * Edits made in the document editor go back into the offer: each document changed since its
	 * file was written is exported again, and a server offer's file is replaced. Runs when the
	 * person comes back to this tab and before a download. Returns how many files it rewrote.
	 */
	const syncingDocs = useRef(false);
	const syncEditedDocuments = async (): Promise<number> => {
		if (syncingDocs.current || !canEdit) return 0;
		syncingDocs.current = true;
		let count = 0;
		let warned = false;
		try {
			for (const item of itemsRef.current) {
				if (!item.documentId || item.status === "generating") continue;
				const saved = await loadLocalDocument(item.documentId).catch(() => null);
				if (!saved || !documentEdited(saved)) continue;
				const isBook = (saved as { kind?: string }).kind === "workbook";
				const ext = isBook ? "xlsx" : "pdf";
				const blob = isBook
					? await exportWorkbookToXlsxBlob(saved as Parameters<typeof exportWorkbookToXlsxBlob>[0])
					: await exportDocumentToPdfBlob(saved as Parameters<typeof exportDocumentToPdfBlob>[0]);
				if (remoteId) {
					const up = await uploadToAppStorage({
						blob,
						filename: `${item.title}.${ext}`,
						contentType: isBook
							? "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
							: "application/pdf",
					}).catch(() => ({ url: "" }));
					// Not uploaded: tried again next time, and this download still gets the edit.
					if (!up.url) {
						localBlobs.current.set(item.id, { blob, ext });
						continue;
					}
					const res = await fetch(`/api/product-lab/offers/${remoteId}/items/${item.id}`, {
						method: "PATCH",
						credentials: "include",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ status: "ready", libraryFileId: up.url, libraryFileUrl: up.url }),
					});
					if (!res.ok) {
						localBlobs.current.set(item.id, { blob, ext });
						continue;
					}
					setItems((prev) =>
						prev.map((i) => (i.id === item.id ? { ...i, status: "ready", libraryFileId: up.url, libraryFileUrl: up.url } : i)),
					);
					// The server has the new file: a kept copy would be zipped a second time.
					localBlobs.current.delete(item.id);
					const kept = await keepOnServer(item.id, saved);
					if (kept === "too-large" || kept === "no-pictures") warned = true;
				} else {
					localBlobs.current.set(item.id, { blob, ext });
				}
				markDocumentSynced(saved);
				count++;
			}
		} finally {
			syncingDocs.current = false;
		}
		if (count && !warned) setHeuristicNote(t("notes.docEditsSaved"));
		return count;
	};
	const syncDocsRef = useRef(syncEditedDocuments);
	syncDocsRef.current = syncEditedDocuments;

	// Back from the document editor's tab: its edits go into the offer's files.
	useEffect(() => {
		if (!isOpen || !offerId) return;
		const onBack = () => {
			if (document.visibilityState === "visible") void syncDocsRef.current().catch(() => {});
		};
		window.addEventListener("focus", onBack);
		document.addEventListener("visibilitychange", onBack);
		return () => {
			window.removeEventListener("focus", onBack);
			document.removeEventListener("visibilitychange", onBack);
		};
	}, [isOpen, offerId]);

	/**
	 * Opens a built PDF or sheet in the document editor, which works on this browser's copy. A
	 * server offer keeps the document too, so one an agent built, or one built or edited on another
	 * device or by a collaborator, is fetched here first.
	 */
	const openItemDocument = async (item: ProductLabStackItem) => {
		let id = item.documentId;
		let here = id ? await loadLocalDocument(id).catch(() => null) : null;
		const setDocumentId = (next: string) => {
			if (next === item.documentId) return;
			setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, documentId: next } : i)));
		};
		// The server's copy wins when it is newer and this browser has no edits of its own waiting
		// to go up (those are sent when the person comes back to this tab).
		if (remoteId && !(here && documentEdited(here))) {
			const theirs = await pullItemDocument<LocalRecord>(remoteId, item.id, saveLocalAsset);
			if (theirs && (!here || theirs.id !== here.id || theirs.updatedAt > here.updatedAt)) {
				await saveLocalDocument(theirs);
				markDocumentSynced(theirs);
				here = theirs;
				id = theirs.id;
				setDocumentId(theirs.id);
			}
		}
		const ours = item.source === "generated" && (item.kind === "pdf" || item.kind === "worksheet");
		if (!here && ours) {
			// Neither this browser nor the server has it (built before documents were kept): made again from the plan.
			const made = documentForItem({ item, plan, items });
			const record = made.ext === "xlsx" ? made.wb : made.doc;
			await saveLocalDocument(record);
			markDocumentSynced(record);
			id = record.id;
			setDocumentId(record.id);
			if (canEdit) await keepOnServer(item.id, record);
		}
		if (!id) return;
		// The Claude artifact has no document editor page to open: the file is downloaded instead.
		if (isClaudeArtifact()) {
			const saved = here ?? (await loadLocalDocument(id).catch(() => null));
			if (!saved) throw new Error("document not found");
			const isBook = (saved as { kind?: string }).kind === "workbook";
			const blob = isBook
				? await exportWorkbookToXlsxBlob(saved as Parameters<typeof exportWorkbookToXlsxBlob>[0])
				: await exportDocumentToPdfBlob(saved as Parameters<typeof exportDocumentToPdfBlob>[0]);
			const a = document.createElement("a");
			a.href = URL.createObjectURL(blob);
			a.download = `${item.title.replace(/[^\w.-]+/g, "-")}.${isBook ? "xlsx" : "pdf"}`;
			a.click();
			return;
		}
		window.open(`/document/${id}`, "_blank", "noopener");
	};

	/**
	 * A picture or clip of an offer kept in this browser, made on the person's own compute (their
	 * Hugging Face, GPU machine or Local AI). False when none is connected and up.
	 */
	const buildOnOwn = async (item: ProductLabStackItem): Promise<boolean> => {
		const patch = (next: Partial<ProductLabStackItem>) =>
			setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, ...next } : i)));
		patch({ status: "generating" });
		try {
			const { ref } = await buildOnOwnCompute(item);
			patch({ status: "ready", source: "generated", libraryFileId: ref });
			return true;
		} catch (e) {
			if (e instanceof NoOwnComputeError) {
				patch({ status: item.status });
				return false;
			}
			patch({ status: "failed" });
			setError(e instanceof Error ? `${item.title}: ${e.message}` : t("errors.buildFailed"));
			return true;
		}
	};

	/**
	 * A slideshow of an offer kept in this browser: its deck becomes a template on this device, in
	 * a pipeline on this device whose Generate renders the video here. No account, nothing sent.
	 */
	const buildSlideshowHere = async (item: ProductLabStackItem): Promise<boolean> => {
		const patch = (next: Partial<ProductLabStackItem>) =>
			setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, ...next } : i)));
		patch({ status: "generating" });
		try {
			const built = await buildSlideshowOnDevice(item, plan, { pipelineId: intake.pipelineId });
			patch({
				status: "ready",
				source: "generated",
				templateId: built.templateId,
				templateGroupId: built.groupId,
				pipelineId: built.pipelineId,
			});
			setHeuristicNote(t("notes.slideshowBuilt", { pipeline: built.pipelineName }));
			return true;
		} catch (e) {
			patch({ status: "failed" });
			setError(e instanceof Error ? `${item.title}: ${e.message}` : t("errors.buildFailed"));
			return false;
		}
	};

	const buildOne = async (item: ProductLabStackItem) => {
		// Building again starts from the plan: say so before edits made in the document editor go.
		if (item.documentId && item.source === "generated") {
			const saved = await loadLocalDocument(item.documentId).catch(() => null);
			if (saved && saved.updatedAt !== saved.createdAt && !(await askConfirm(t("confirmRegenerateEdited")))) return;
		}
		if (!remoteId) {
			if (item.kind === "slideshow") {
				setError(null);
				await buildSlideshowHere(item);
				return;
			}
			if (ownComputeBuilds(item.kind)) {
				// Not `busy`: a clip takes minutes, and the rest of the offer stays editable meanwhile.
				setError(null);
				if (!(await buildOnOwn(item))) setError(t("notes.connectOwnCompute"));
				return;
			}
			if (item.kind === "pdf" || item.kind === "worksheet") {
				setBusy(true);
				try {
					const made = await materializeDocument(item);
					setItems((prev) =>
						prev.map((i) =>
							i.id === item.id ? { ...i, status: "ready", documentId: made.documentId } : i,
						),
					);
				} catch (e) {
					setError(e instanceof Error ? e.message : t("errors.buildFailed"));
				} finally {
					setBusy(false);
				}
			}
			return;
		}
		setBusy(true);
		setError(null);
		try {
			const res = await fetch(`/api/product-lab/offers/${remoteId}/items/${item.id}/build`, {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ projectId }),
			});
			const json = await res.json();
			if (!res.ok) throw new Error(json.error ?? t("errors.buildFailed"));
			if (json.needsClient === "document") {
				await materializeDocument(item);
			}
			await refetchOffer();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.buildFailed"));
		} finally {
			setBusy(false);
		}
	};

	const buildMissing = async () => {
		if (!remoteId) {
			// Documents (PDFs and sheets) build in this browser.
			setBusy(true);
			try {
				let next = items;
				for (const item of items) {
					if (item.status === "ready" || (item.kind !== "pdf" && item.kind !== "worksheet")) continue;
					const made = await materializeDocument(item);
					next = next.map((i) => (i.id === item.id ? { ...i, status: "ready", documentId: made.documentId } : i));
				}
				setItems(next);
				setStep(6);
				if (plan) setSalesCopy(buildListingKit(plan, next).salesCopy);
			} catch (e) {
				setError(e instanceof Error ? e.message : t("errors.buildFailed"));
			} finally {
				setBusy(false);
			}
			// Slideshows are laid out in this browser too.
			for (const item of items) {
				if (item.kind === "slideshow" && item.status !== "ready" && item.status !== "generating") await buildSlideshowHere(item);
			}
			// Pictures and clips, one after another on the person's own compute, when they have one
			// (never in the Claude artifact, which reaches no GPU: pictures come from the person's files).
			for (const item of isClaudeArtifact() ? [] : items) {
				if (item.status === "ready" || item.status === "generating" || !ownComputeBuilds(item.kind)) continue;
				if (!(await buildOnOwn(item))) {
					setHeuristicNote(t("notes.connectOwnCompute"));
					break;
				}
			}
			return;
		}
		setBusy(true);
		try {
			const res = await fetch(`/api/product-lab/offers/${remoteId}/build`, {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ projectId }),
			});
			const json = await res.json();
			if (!res.ok) throw new Error(json.error ?? t("errors.buildFailed"));
			for (const row of json.results ?? []) {
				if (row.needsClient === "document") {
					const item = items.find((i) => i.id === row.id);
					if (item) await materializeDocument(item);
				}
			}
			await refetchOffer();
			setStep(6);
			if (plan) setSalesCopy(buildListingKit(plan, items).salesCopy);
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.buildFailed"));
		} finally {
			setBusy(false);
		}
	};

	const persistItemPatch = (itemId: string, patch: Record<string, unknown>) => {
		if (!remoteId || !canEdit) return;
		if (persistTimer.current) clearTimeout(persistTimer.current);
		persistTimer.current = setTimeout(() => {
			void fetch(`/api/product-lab/offers/${remoteId}/items/${itemId}`, {
				method: "PATCH",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(patch),
			});
		}, 800);
	};

	const downloadZip = async () => {
		if (!plan) return;
		await syncEditedDocuments().catch(() => 0);
		const zip = new JSZip();
		let slug = plan.name.toLowerCase().replace(/[^a-z0-9]+/g, "-") || "offer";
		const root = zip.folder(slug);
		if (!root) return;
		let kit = buildListingKit(plan, items);
		if (remoteId) {
			const res = await fetch(`/api/product-lab/offers/${remoteId}/zip`, { credentials: "include" });
			const json = await res.json();
			if (res.ok) {
				if (json.slug) slug = json.slug;
				if (json.zipUrl && localBlobs.current.size === 0) {
					const packed = await fetch(json.zipUrl).then((r) => r.blob());
					const a = document.createElement("a");
					a.href = URL.createObjectURL(packed);
					a.download = `${slug}.zip`;
					a.click();
					return;
				}
				kit = json.kit;
				for (const file of json.files ?? []) {
					if (!file.url?.startsWith("http")) continue;
					try {
						const blob = await fetch(file.url).then((r) => r.blob());
						root.file(file.filename, blob);
					} catch {
						/* skip */
					}
				}
			}
		}
		root.file("README.txt", kit.readme);
		const listing = root.folder("listing");
		listing?.file("sales-copy.txt", kit.salesCopy);
		listing?.file("email-swipe.txt", kit.emailSwipe);
		listing?.file("social-posts.txt", kit.socialPosts);
		listing?.file("listing-checklist.txt", kit.listingChecklist);
		// A document built in this browser before a reload: export it again from its saved copy.
		if (!remoteId) {
			for (const item of items) {
				if (!item.documentId || localBlobs.current.has(item.id)) continue;
				const saved = await loadLocalDocument(item.documentId).catch(() => null);
				if (!saved) continue;
				const isBook = (saved as { kind?: string }).kind === "workbook";
				const blob = isBook
					? await exportWorkbookToXlsxBlob(saved as Parameters<typeof exportWorkbookToXlsxBlob>[0])
					: await exportDocumentToPdfBlob(saved as Parameters<typeof exportDocumentToPdfBlob>[0]);
				localBlobs.current.set(item.id, { blob, ext: isBook ? "xlsx" : "pdf" });
			}
		}
		for (const item of items) {
			if (!isLocalFileRef(item.libraryFileId) || localBlobs.current.has(item.id)) continue;
			const file = await readLocalFileRef(item.libraryFileId as string);
			if (file) root.file(`${item.title.replace(/[^\w.-]+/g, "-").replace(/\.[a-z0-9]{2,5}$/i, "")}.${file.ext}`, file.blob);
		}
		// A slideshow built on this device: the newest video its pipeline rendered here, when there is one.
		for (const item of items) {
			if (!item.templateId || !item.pipelineId || isLocalFileRef(item.libraryFileId)) continue;
			const { listLocalPosts } = await import("../services/local-posts");
			const posts = (await listLocalPosts(item.pipelineId).catch(() => []))
				.filter((post) => post.video && (!item.templateGroupId || post.groupId === item.templateGroupId))
				.sort((a, b) => b.createdAt - a.createdAt);
			if (posts[0]?.video) root.file(`${item.title.replace(/[^\w.-]+/g, "-")}.mp4`, posts[0].video);
		}
		for (const [id, file] of localBlobs.current) {
			const item = items.find((i) => i.id === id);
			if (!item) continue;
			root.file(`${item.title.replace(/[^\w.-]+/g, "-")}.${file.ext}`, file.blob);
		}
		const out = await zip.generateAsync({ type: "blob" });
		const a = document.createElement("a");
		a.href = URL.createObjectURL(out);
		a.download = `${slug}.zip`;
		a.click();
	};

	const attachFiles = async (files: LibraryPickedFile[]) => {
		if (!remoteId) return;
		for (const file of files) {
			const id = file.url || file.fileId;
			if (!id) continue;
			await fetch(`/api/product-lab/offers/${remoteId}/items`, {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					title: file.name,
					libraryFileId: id,
					source: "attached",
				}),
			});
		}
		setPickerOpen(false);
		await refetchOffer();
	};

	const attachLocalDoc = async (doc: DocumentListItem) => {
		if (!offerId) return;
		if (!remoteId) {
			setItems((prev) => [
				...prev,
				{
					id: crypto.randomUUID(),
					role: "bonus",
					kind: doc.kind === "workbook" ? "worksheet" : "pdf",
					source: "attached",
					title: doc.title,
					brief: "",
					valueUsd: 0,
					status: "ready",
					sortOrder: prev.length,
					documentId: doc.id,
				},
			]);
			setLocalDocsOpen(false);
			return;
		}
		await fetch(`/api/product-lab/offers/${remoteId}/items`, {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				title: doc.title,
				documentId: doc.id,
				kind: doc.kind === "workbook" ? "worksheet" : "pdf",
				source: "attached",
			}),
		});
		setLocalDocsOpen(false);
		await refetchOffer();
	};

	const outlineSaveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const pendingOutlineSave = useRef<(() => Promise<void>) | null>(null);
	const persistOutline = (outline: ProductLabPlan["outline"], whole?: ProductLabPlan) => {
		if (!plan || !canEdit) return;
		const next = whole ?? { ...plan, outline };
		setPlan(next);
		if (!remoteId) return;
		// Typing in a day or section saves once the typing pauses, newest outline only.
		if (outlineSaveTimer.current) clearTimeout(outlineSaveTimer.current);
		const offerId = remoteId;
		const send = () =>
			fetch(`/api/product-lab/offers/${offerId}`, {
				method: "PATCH",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ plan: next }),
			}).then(() => undefined);
		pendingOutlineSave.current = send;
		outlineSaveTimer.current = setTimeout(() => {
			outlineSaveTimer.current = null;
			pendingOutlineSave.current = null;
			void send();
		}, 600);
	};

	/** Save what is still waiting, then show the saved offers. */
	const backToList = async () => {
		if (outlineSaveTimer.current) {
			clearTimeout(outlineSaveTimer.current);
			outlineSaveTimer.current = null;
		}
		const pending = pendingOutlineSave.current;
		pendingOutlineSave.current = null;
		try {
			if (pending) await pending();
			if (offerId && isLocalOfferId(offerId)) {
				await saveLocalOffer({
					id: offerId,
					name: plan?.name || intake.niche || "Untitled offer",
					intake,
					plan,
					items,
					salesCopy,
				});
			}
		} catch {
			setError(t("errors.saveLast"));
			return;
		}
		clearOffer();
	};

	const startNewOffer = () => {
		clearOffer();
		setStep(1);
	};

	const total = useMemo(() => recalcTotalValue(items), [items]);

	const selectedPipeline = pipelines.find((p) => p.id === intake.pipelineId) ?? null;
	const linkedGroupIds = new Set((intake.templateGroups ?? []).map((g) => g.id));
	const canEditPipeline = pipelineEditable(selectedPipeline);

	const toggleGroup = (group: ProductLabTemplateGroupLink) => {
		const current = intake.templateGroups ?? [];
		const next = linkedGroupIds.has(group.id)
			? current.filter((g) => g.id !== group.id)
			: [...current, { id: group.id, name: group.name }];
		saveIntake({ ...intake, templateGroups: next.length ? next : undefined });
	};

	const groupsToPlan = selectedPipeline
		? proposedGroupNames(plan, items, intake).filter(
				(name) => !selectedPipeline.groups.some((g) => g.name.toLowerCase() === name.toLowerCase()),
			)
		: [];

	/** Make the proposed template groups on the pipeline and link them to this offer. */
	const planTemplateGroups = async () => {
		if (!selectedPipeline || !groupsToPlan.length) return;
		setBusy(true);
		setError(null);
		try {
			const created = await createGroups(selectedPipeline.id, groupsToPlan);
			saveIntake({ ...intake, templateGroups: [...(intake.templateGroups ?? []), ...created] });
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.addGroups"));
		} finally {
			setBusy(false);
		}
	};

	/** Catalog files for this type that the stack no longer has (skipping media the buyer turned off). */
	const missingSlots = useMemo(() => {
		if (!plan) return [] as { item: ProductLabStackItem; label: string }[];
		const slots = TYPE_CATALOG[plan.productType].slots;
		const fresh = slotsToItems(plan.productType, intake);
		const have = new Map<string, number>();
		for (const item of items) {
			const key = `${item.role}:${item.kind}`;
			have.set(key, (have.get(key) ?? 0) + 1);
		}
		const media = intake.media?.length ? new Set<AssetKind>(intake.media) : null;
		const out: { item: ProductLabStackItem; label: string }[] = [];
		slots.forEach((slot, i) => {
			const key = `${slot.role}:${slot.kind}`;
			const left = have.get(key) ?? 0;
			if (left > 0) {
				have.set(key, left - 1);
				return;
			}
			if (media && slot.kind !== "pdf" && slot.kind !== "worksheet" && !media.has(slot.kind)) return;
			const title = slot.role === "core" ? plan.name : `${plan.name} — ${slot.titleSuffix}`;
			out.push({ item: { ...fresh[i], title }, label: `${slot.titleSuffix} (${t(`kind.${slot.kind}` as never)})` });
		});
		return out;
	}, [plan, items, intake, t]);

	/** Files from this browser become attached items (an offer in this browser only). */
	const addLocalFiles = async (files: LocalPickedFile[]): Promise<string[]> => {
		const made: ProductLabStackItem[] = files.map((file, i) => ({
			id: crypto.randomUUID(),
			role: "bonus",
			kind: assetKindForLocal(file),
			source: "attached",
			title: file.name,
			brief: "",
			valueUsd: 0,
			status: "ready",
			sortOrder: items.length + i,
			libraryFileId: file.ref,
		}));
		setItems((prev) => [...prev, ...made]);
		return made.map((m) => m.id);
	};

	/** Fill a planned image or video slot with a file from this browser. */
	const fillItemWithLocal = (itemId: string, file: LocalPickedFile) => {
		setItems((prev) =>
			prev.map((i) => (i.id === itemId ? { ...i, libraryFileId: file.ref, status: "ready", source: "attached" } : i)),
		);
		setFillItemId(null);
	};

	const changeCalendarSpec = (spec: CalendarSpec) => {
		const next = { ...intake, ...calendarIntakeFields(spec) };
		saveIntake(next);
		if (plan?.productType !== "calendar") return;
		// Days still showing the old length's starter text take the new one; edits and links stay.
		const oldStarter = calendarStarter(intake, calendarLayout(calendarSpecOf(intake)));
		const outline = (plan.outline ?? []).map((s, i) => {
			const base = oldStarter[(s.day ?? i + 1) - 1];
			if (!base) return s;
			return {
				...s,
				title: s.title === base.title ? "" : s.title,
				body: s.body === base.body ? "" : s.body,
			};
		});
		const shaped = shapeOutline({ ...plan, outline }, next);
		persistOutline(shaped.outline, shaped);
	};

	const moveItem = async (itemId: string, delta: -1 | 1) => {
		const ids = items.map((i) => i.id);
		const idx = ids.indexOf(itemId);
		const to = idx + delta;
		if (idx < 0 || to < 0 || to >= ids.length) return;
		[ids[idx], ids[to]] = [ids[to], ids[idx]];
		if (!remoteId) {
			const byId = new Map(items.map((i) => [i.id, i]));
			setItems(ids.map((id, i) => ({ ...(byId.get(id) as ProductLabStackItem), sortOrder: i })));
			return;
		}
		await fetch(`/api/product-lab/offers/${remoteId}/items/${itemId}`, {
			method: "PATCH",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ orderedIds: ids }),
		});
		await refetchOffer();
	};

	const removeItem = async (itemId: string) => {
		// A calendar day that used the file stops listing it.
		if (plan?.outline?.some((s) => s.links?.itemIds?.includes(itemId))) {
			persistOutline(
				plan.outline.map((s) =>
					s.links?.itemIds?.includes(itemId)
						? { ...s, links: { ...s.links, itemIds: s.links.itemIds.filter((id) => id !== itemId) } }
						: s,
				),
			);
		}
		if (!remoteId) {
			setItems((prev) => prev.filter((i) => i.id !== itemId).map((i, idx) => ({ ...i, sortOrder: idx })));
			return;
		}
		await fetch(`/api/product-lab/offers/${remoteId}/items/${itemId}`, {
			method: "DELETE",
			credentials: "include",
		});
		await refetchOffer();
	};

	if (!isOpen) return null;

	const frame = (
		<div
			data-tour="product-lab-panel"
			className="overflow-hidden flex flex-col bg-background-secondary border-border min-h-0 h-full"
		>
				<div className="flex items-center justify-between px-5 py-3 border-b border-border">
					<div className="flex items-center gap-2">
						{step > 0 ? (
							<button
								type="button"
								data-tour="product-lab-all-offers"
								className="text-1 px-2 py-1 rounded border border-border flex items-center gap-1"
								disabled={busy}
								onClick={() => void backToList()}
							>
								<ArrowLeft className="w-3 h-3" />
								{t("allOffers")}
							</button>
						) : null}
						<Package className="w-4 h-4 text-primary" />
						<h2 className="text-2 font-semibold text-text-primary">{t("title")}</h2>
						{plan ? <span className="text-1 text-text-muted">{plan.name}</span> : null}
					</div>
					<div className="flex items-center gap-2">
						{step > 0 ? (
							<button
								type="button"
								className="text-1 px-2 py-1 rounded border border-border"
								disabled={busy}
								onClick={() => void backToList().then(startNewOffer)}
							>
								<Plus className="w-3 h-3 inline mr-1" />
								{t("newOffer")}
							</button>
						) : null}
						{isOwner && offerId ? (
							<button
								type="button"
								className="text-1 px-2 py-1 rounded border border-border"
								disabled={busy}
								onClick={() => void duplicateCurrent(offerId)}
							>
								<Copy className="w-3 h-3 inline mr-1" />
								{t("duplicate")}
							</button>
						) : null}
						{isOwner && remoteId ? (
							<button
								type="button"
								className="text-1 px-2 py-1 rounded border border-border"
								onClick={() => setShareOpen(true)}
							>
								<Share2 className="w-3 h-3 inline mr-1" />
								{t("share")}
							</button>
						) : null}
						{isOwner && offerId ? (
							<button
								type="button"
								className="text-1 text-red-11"
								onClick={async () => {
									if (!(await askConfirm(t("confirmDelete"), "delete"))) return;
									if (remoteId) {
										await fetch(`/api/product-lab/offers/${remoteId}`, {
											method: "DELETE",
											credentials: "include",
										});
									} else {
										await deleteLocalOffer(offerId);
									}
									clearOffer();
									void loadList();
								}}
							>
								{t("delete")}
							</button>
						) : null}
						{!isOwner && remoteId ? (
							<button
								type="button"
								className="text-1 text-text-muted"
								onClick={async () => {
									await fetch(`/api/product-lab/offers/${offerId}/shares`, {
										method: "DELETE",
										credentials: "include",
									});
									onClose();
								}}
							>
								{t("leave")}
							</button>
						) : null}
						{inShell ? null : (
							<button type="button" className="text-1 text-text-muted" onClick={onClose}>
								{t("close")}
							</button>
						)}
					</div>
				</div>

				<div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
					{error ? <p className="text-1 text-red-11">{error}</p> : null}

					{step !== 0 && step !== 3 ? (
						<div className="rounded border border-border p-3 space-y-2" data-tour="product-lab-pipeline">
							<div className="flex flex-wrap items-center gap-2">
								<label className="text-1 text-text-muted" htmlFor="product-lab-pipeline">
									{t("pipeline")}
								</label>
								<select
									id="product-lab-pipeline"
									className={`${INPUT} flex-1 min-w-[12rem] w-auto`}
									value={intake.pipelineId ?? ""}
									disabled={!canEdit}
									onChange={(e) => {
										const id = e.target.value || undefined;
										const picked = pipelines.find((p) => p.id === id);
										saveIntake({
											...intake,
											pipelineId: id,
											pipelineName: picked?.name,
											templateGroups: id && id === intake.pipelineId ? intake.templateGroups : undefined,
										});
										if (id) setGroupsOpen(true);
									}}
								>
									<option value="">{t("noPipeline")}</option>
									{intake.pipelineId && !selectedPipeline ? (
										<option value={intake.pipelineId}>{t("noAccess", { name: intake.pipelineName ?? t("pipeline") })}</option>
									) : null}
									{pipelines.map((p) => (
											<option key={p.id} value={p.id}>
												{p.name}
												{p.local ? t("pipelineThisBrowser") : p.role !== "owner" ? t("pipelineShared", { role: t(`memberRole.${p.role}` as never) }) : ""}
											</option>
										))}
									</select>
									{pipelines.length === 0 ? (
										<span className="text-11px text-text-muted">{t("makePipelineHint")}</span>
									) : null}
								{intake.pipelineId ? (
									<button
										type="button"
										className="text-1 px-2 py-1 rounded border border-border"
										onClick={() => setGroupsOpen((v) => !v)}
									>
										{t("templateGroups", { count: linkedGroupIds.size })}
										{groupsOpen ? <ChevronUp className="w-3 h-3 inline ml-1" /> : <ChevronDown className="w-3 h-3 inline ml-1" />}
									</button>
								) : null}
							</div>
							{selectedPipeline && groupsOpen ? (
								<div className="space-y-2">
									<p className="text-11px text-text-muted">
										{t("linkedGroupsHint")}
									</p>
									{selectedPipeline.groups.length === 0 ? (
										<p className="text-1 text-text-muted">{t("noTemplateGroups")}</p>
									) : (
										<div className="grid grid-cols-2 gap-1">
											{selectedPipeline.groups.map((g) => (
												<label key={g.id} className="flex items-center gap-2 text-1 text-text-primary">
													<input
														type="checkbox"
														checked={linkedGroupIds.has(g.id)}
														disabled={!canEdit}
														onChange={() => toggleGroup(g)}
													/>
													<span className="truncate">{g.name}</span>
												</label>
											))}
										</div>
									)}
									{canEdit && canEditPipeline && groupsToPlan.length ? (
										<div className="flex flex-wrap items-center gap-2">
											<button
												type="button"
												className="text-1 px-2 py-1 rounded border border-border disabled:opacity-50"
												disabled={busy}
												onClick={() => void planTemplateGroups()}
											>
												<Plus className="w-3 h-3 inline mr-1" />
												{t("planTemplateGroups")}
											</button>
											<span className="text-11px text-text-muted truncate">{t("adds", { names: groupsToPlan.join(", ") })}</span>
										</div>
									) : null}
									{!canEditPipeline ? (
										<p className="text-11px text-text-muted">{t("viewOnlyPipeline")}</p>
									) : null}
								</div>
							) : null}
						</div>
					) : null}

					{step === 0 ? (
						<div className="space-y-3">
							<p className="text-2 text-text-secondary">{t("intro")}</p>
							<button
								type="button"
								className="px-3 py-2 rounded-md bg-primary text-primary-foreground text-2"
								onClick={startNewOffer}
							>
								{t("newOffer")}
							</button>
							{guest ? (
								<p className="text-11px text-text-muted">{t("guestSavedHere")}</p>
							) : null}
							<div className="space-y-2">
								<p className="text-1 uppercase text-text-muted">{t("savedOffers")}</p>
								{offers.length === 0 ? <p className="text-1 text-text-muted">{t("noSavedOffers")}</p> : null}
								{offers.map((o) => (
									<div key={o.id} className="flex items-center gap-2">
										<button
											type="button"
											className="flex-1 text-left px-3 py-2 rounded border border-border hover:bg-background"
											onClick={async () => {
												if (isLocalOfferId(o.id)) {
													const local = await getLocalOffer(o.id);
													if (local) applyLocalOffer(local);
													else setError(t("errors.offerGone"));
													return;
												}
												setOfferId(o.id);
												const res = await fetch(`/api/product-lab/offers/${o.id}`, {
													credentials: "include",
												});
												const json = await res.json();
												applyLoadedOffer(json);
											}}
										>
											<span className="text-2 text-text-primary">{o.name}</span>
											{o.sharedRole ? (
												<span className="ml-2 text-10px uppercase text-text-muted">{t("sharedAs", { role: t(`memberRole.${o.sharedRole}`) })}</span>
											) : null}
										</button>
										<button
											type="button"
											className="text-11px px-2 py-1 rounded border border-border shrink-0"
											onClick={() => void duplicateCurrent(o.id)}
										>
											{t("duplicate")}
										</button>
									</div>
								))}
							</div>
						</div>
					) : null}

					{step === 1 ? (
						<div className="space-y-3">
							<label htmlFor={`${formFieldId}-niche`} className="block text-1 text-text-muted">{t("intake.niche")}</label>
							<input id={`${formFieldId}-niche`} className={INPUT} value={intake.niche} onChange={(e) => setIntake({ ...intake, niche: e.target.value })} />
							<label htmlFor={`${formFieldId}-problem`} className="block text-1 text-text-muted">{t("intake.problem")}</label>
							<input id={`${formFieldId}-problem`} className={INPUT} value={intake.problem} onChange={(e) => setIntake({ ...intake, problem: e.target.value })} />
							<label htmlFor={`${formFieldId}-audience`} className="block text-1 text-text-muted">{t("intake.audience")}</label>
							<input id={`${formFieldId}-audience`} className={INPUT} value={intake.audience} onChange={(e) => setIntake({ ...intake, audience: e.target.value })} />
							<span id={`${formFieldId}-price`} className="block text-1 text-text-muted">
								{t("intake.price")}{" "}
								<span className="text-text-muted/80">
									{t("intake.sweetSpot", { min: PRICE_SWEET_SPOT.min, max: PRICE_SWEET_SPOT.max })}
								</span>
							</span>
							<div role="group" aria-labelledby={`${formFieldId}-price`} className="flex flex-wrap items-center gap-2">
								{PRICE_BANDS.map((p) => (
									<button
										key={p}
										type="button"
										className={`px-3 py-1 rounded border ${intake.priceUsd === p && !priceDraft ? "border-primary text-primary" : "border-border"}`}
										onClick={() => {
											setPriceDraft("");
											setIntake({ ...intake, priceUsd: p });
										}}
									>
										${p}
									</button>
								))}
								<div
									className={`flex items-center rounded border px-2 ${
										priceDraft || !(PRICE_BANDS as readonly number[]).includes(intake.priceUsd)
											? "border-primary"
											: "border-border"
									}`}
								>
									<span className="text-2 text-text-muted">$</span>
									<input
										type="number"
										inputMode="decimal"
										min={PRICE_MIN}
										max={PRICE_MAX}
										step="1"
										aria-label={t("intake.customPriceLabel")}
										placeholder={t("intake.custom")}
										className="w-20 bg-transparent px-1 py-1 text-2 text-text-primary focus:outline-none"
										value={
											priceDraft ||
											((PRICE_BANDS as readonly number[]).includes(intake.priceUsd) ? "" : String(intake.priceUsd))
										}
										onChange={(e) => {
											setPriceDraft(e.target.value);
											if (e.target.value.trim()) setIntake({ ...intake, priceUsd: clampPrice(e.target.value) });
										}}
										onBlur={() => setPriceDraft("")}
									/>
								</div>
							</div>
							{intake.priceUsd > PRICE_SWEET_SPOT.max ? (
								<p className="text-11px text-amber-11">
									{t("intake.aboveSweetSpot", { max: PRICE_SWEET_SPOT.max })}
								</p>
							) : null}
							<p className="text-1 text-text-muted pt-1">{t("productTypeHeading")}</p>
							<div className="grid grid-cols-2 gap-2">
								<button
									type="button"
									className={`text-left px-3 py-2 rounded border ${intake.productType === "auto" ? "border-primary" : "border-border"}`}
									onClick={() => setIntake({ ...intake, productType: "auto" })}
								>
									<div className="text-2">{t("letAiChoose")}</div>
									<div className="text-11px text-text-muted">{t("letAiChooseHint")}</div>
								</button>
								{PRODUCT_TYPES.map((type) => (
									<button
										key={type}
										type="button"
										className={`text-left px-3 py-2 rounded border ${intake.productType === type ? "border-primary" : "border-border"}`}
										onClick={() => setIntake({ ...intake, productType: type })}
									>
										<div className="text-2">{t(`types.${type}.label`)}</div>
										<div className="text-11px text-text-muted">{t(`types.${type}.summary`)}</div>
									</button>
								))}
							</div>
							{intake.productType === "calendar" ? (
								<div className="flex flex-wrap items-center gap-2">
									<p className="text-1 text-text-muted">{t("calendarLength")}</p>
									<CalendarLengthPicker
										value={calendarSpecOf(intake)}
										onChange={(spec) => setIntake({ ...intake, ...calendarIntakeFields(spec) })}
									/>
								</div>
							) : null}
							<div>
								<p className="text-1 text-text-muted mb-2">{t("mediaToInclude")}</p>
								<div className="flex flex-wrap gap-2">
									{mediaOptions().map((id) => {
										const selected = (intake.media ?? mediaOptions()).includes(id);
										return (
											<button
												key={id}
												type="button"
												className={`text-1 px-2 py-1 rounded border ${selected ? "border-primary text-primary" : "border-border text-text-muted"}`}
												onClick={() => {
													const current = intake.media ?? [...mediaOptions()];
													const next = selected
														? current.filter((other) => other !== id)
														: [...current, id];
													setIntake({ ...intake, media: next.length ? next : [...mediaOptions()] });
												}}
											>
												{t(`kind.${id}`)}
											</button>
										);
									})}
								</div>
							</div>
							<button
								type="button"
								className="px-3 py-2 rounded-md bg-primary text-primary-foreground text-2 disabled:opacity-50"
								disabled={busy}
								onClick={() => {
									setStep(3);
									if (offerId && plan) confirmReplan();
									else void runPlan(true);
								}}
							>
								{t("planWithAi")}
							</button>
						</div>
					) : null}

					{step === 3 ? (
						<div className="flex items-center gap-2 text-2 text-text-secondary">
							<Loader2 className="w-4 h-4 animate-spin" />
							{planningWhere === "tab"
								? t("planningInTab")
								: planningWhere === "cloud"
									? t("planningInCloud")
									: t("planning")}
						</div>
					) : null}

					{step >= 4 && plan ? (
						<div className="space-y-4">
							<div className="rounded border border-primary/30 bg-primary/5 p-3 space-y-2">
								<div className="flex flex-wrap items-center gap-2">
									<span className="text-2 font-medium text-text-primary">{t(`types.${plan.productType}.label`)}</span>
									<span className="text-1 text-text-muted">${plan.priceUsd}</span>
									{canEdit ? (
										<div className="ml-auto flex gap-2">
											<button
												type="button"
												className="text-1 text-primary"
												onClick={() => {
													setIntake({ ...intake, productType: plan.productType });
													setStep(1);
												}}
											>
												{t("editDetails")}
											</button>
										</div>
									) : null}
								</div>
								<p className="text-1 text-text-secondary">{t(`types.${plan.productType}.doneLooksLike`)}</p>
								<ul className="text-11px text-text-muted list-disc pl-4 space-y-0.5">
									{TYPE_GUIDE[plan.productType].tips.map((tip, i) => {
										const key = `types.${plan.productType}.tips.t${i}`;
										return <li key={tip}>{t.has(key as never) ? t(key as never) : tip}</li>;
									})}
								</ul>
								{canEdit && missingSlots.length ? (
									<div className="flex flex-wrap items-center gap-2 pt-1">
										<span className="text-11px text-text-muted">
											{t("usuallyAlsoHas", { type: t(`types.${plan.productType}.label`).toLowerCase() })}
										</span>
										{missingSlots.map((m) => (
											<button
												key={m.item.id}
												type="button"
												className="text-11px px-2 py-0.5 rounded border border-border"
												onClick={() => void replaceItems([...items, m.item])}
											>
												<Plus className="w-3 h-3 inline mr-1" />
												{m.label}
											</button>
										))}
									</div>
								) : null}
							</div>
							{heuristicNote ? <p className="text-1 text-amber-11">{heuristicNote}</p> : null}
							{plan?.plannedBy && !(plan.plannedBy.where === "outline" && heuristicNote) ? (
								<p className="text-1 text-text-muted" data-testid="product-lab-planned-by">
									{/* In the Claude artifact the tab's model is Claude on the person's plan (lib/llm/engine.ts). */}
									{plan.plannedBy.where === "tab" && isClaudeArtifact()
										? t("plannedBy.claude")
										: plan.plannedBy.where === "agent" || plan.plannedBy.where === "outline"
										? t(`plannedBy.${plan.plannedBy.where}`)
										: t(`plannedBy.${plan.plannedBy.where}`, {
												model: plan.plannedBy.modelLabel ?? plan.plannedBy.model ?? "",
												provider: providerLabel(plan.plannedBy.provider),
											})}
								</p>
							) : null}
							{membership && !isOwner ? (
								<p className="text-1 text-text-muted">
									{t("generatingOnOwnerPlan", { role: t(`memberRole.${membership.role}`) })}
								</p>
							) : null}
							{isOwner && membership ? (
								<p className="text-1 text-text-muted">{t("generatingOnYourPlan")}</p>
							) : null}
							{!ownerEntitled ? (
								<div className="flex flex-wrap items-center gap-2">
									<p className="text-1 text-amber-11">
										{isOwner
											? t("upgradeToGenerateFiles")
											: t("ownerNeedsPlan")}
									</p>
									{isOwner ? (
										<button
											type="button"
											className="text-1 px-2 py-1 rounded bg-primary text-primary-foreground"
											onClick={() => setUpgradeOpen(true)}
										>
											{t("upgradeToGenerate")}
										</button>
									) : null}
								</div>
							) : null}
							{hideCloudVideo ? (
								<p className="text-1 text-text-muted">
									{isClaudeArtifact() ? t("artifactBuildHint") : t("guestSignUpHint")}
								</p>
							) : null}
							{isOwner && remoteId ? (
								<label className="flex items-center gap-2 text-1 text-text-muted">
									<input
										type="checkbox"
										checked={membership?.collaboratorsMayGenerate !== false}
										onChange={async (e) => {
											const on = e.target.checked;
											setMembership((m) =>
												m ? { ...m, collaboratorsMayGenerate: on } : m,
											);
											await fetch(`/api/product-lab/offers/${remoteId}`, {
												method: "PATCH",
												credentials: "include",
												headers: { "Content-Type": "application/json" },
												body: JSON.stringify({ collaboratorsMayGenerate: on }),
											});
										}}
									/>
									{t("editorsMayGenerate")}
								</label>
							) : null}
							{canEdit && !hideCloudVideo ? (
								<div>
									<label htmlFor={`${formFieldId}-presenter`} className="text-1 text-text-muted">{t("presenterLabel")}</label>
									<select
										id={`${formFieldId}-presenter`}
										className={INPUT}
										value={intake.presenterId ?? ""}
										onChange={(e) => {
											const presenterId = e.target.value || undefined;
											saveIntake({ ...intake, presenterId });
										}}
									>
										<option value="">{t("noPresenter")}</option>
										{avatars.map((a) => (
											<option key={a.id} value={a.id}>
												{a.name || a.id}
											</option>
										))}
									</select>
								</div>
							) : null}

							<div className="grid gap-2">
								{/* biome-ignore lint/a11y/noLabelWithoutControl: the label wraps CollabField, which renders a native <input>, so it names it implicitly; CollabField takes no id for htmlFor */}
								<label className="grid gap-2">
									<span className="text-1 text-text-muted">{t("name")}</span>
									<CollabField
										fieldId="offer.name"
										value={plan.name}
										readOnly={!canEdit}
										onChange={(name) => {
											setPlan({ ...plan, name });
											collab.setFieldText("offer.name", name);
											if (remoteId) {
												void fetch(`/api/product-lab/offers/${remoteId}`, {
													method: "PATCH",
													credentials: "include",
													headers: { "Content-Type": "application/json" },
													body: JSON.stringify({ name, plan: { ...plan, name } }),
												});
											}
										}}
									/>
								</label>
								{/* biome-ignore lint/a11y/noLabelWithoutControl: the label wraps CollabField, which renders a native <textarea>, so it names it implicitly; CollabField takes no id for htmlFor */}
								<label className="grid gap-2">
									<span className="text-1 text-text-muted">{t("promise")}</span>
									<CollabField
										fieldId="offer.promise"
										value={plan.promise}
										multiline
										readOnly={!canEdit}
										onChange={(promise) => {
											setPlan({ ...plan, promise });
											collab.setFieldText("offer.promise", promise);
										}}
									/>
								</label>
							</div>

							{plan.productType === "calendar" ? (
								<div className="rounded border border-border p-3">
									<CalendarOutline
										outline={plan.outline ?? []}
										spec={calendarSpecOf(intake)}
										items={items}
										offerName={plan.name}
										canEdit={canEdit}
										pipelines={pipelines}
										localFiles={!remoteId}
										onOutlineChange={(outline) => persistOutline(outline)}
										onSpecChange={changeCalendarSpec}
										onCreateGroups={createGroups}
										onAddLocalFiles={addLocalFiles}
									/>
								</div>
							) : (
								<div className="rounded border border-border p-3 space-y-2">
									<div className="flex items-center justify-between">
										<p className="text-1 uppercase text-text-muted">
											{t(`types.${plan.productType}.outlineHeading`)}
											<span className="ml-2 normal-case text-11px">
												{TYPE_GUIDE[plan.productType].sections.max !== TYPE_GUIDE[plan.productType].sections.min
													? t("aimForRange", {
															count: (plan.outline ?? []).length,
															min: TYPE_GUIDE[plan.productType].sections.min,
															max: TYPE_GUIDE[plan.productType].sections.max,
														})
													: t("aimFor", {
															count: (plan.outline ?? []).length,
															min: TYPE_GUIDE[plan.productType].sections.min,
														})}
											</span>
										</p>
										{canEdit ? (
											<button
												type="button"
												className="text-1 text-primary"
												onClick={() => {
													const noun = t(`types.${plan.productType}.sectionNoun`);
													const outline = [...(plan.outline ?? []), { title: tDialogs("newSection", { noun }), body: "" }];
													persistOutline(outline);
												}}
											>
												{t("addSection", { noun: t(`types.${plan.productType}.sectionNoun`) })}
											</button>
										) : null}
									</div>
									{(plan.outline ?? []).map((section, i) => (
										<div key={`outline-${i}`} className="space-y-1 border-t border-border pt-2">
											<CollabField
												fieldId={`outline:${i}.title`}
												value={section.title}
												readOnly={!canEdit}
												onChange={(title) => {
													const outline = (plan.outline ?? []).map((s, idx) =>
														idx === i ? { ...s, title } : s,
													);
													setPlan({ ...plan, outline });
													collab.setFieldText(`outline:${i}.title`, title);
													persistOutline(outline);
												}}
											/>
											<CollabField
												fieldId={`outline:${i}.body`}
												value={section.body}
												multiline
												readOnly={!canEdit}
												onChange={(body) => {
													const outline = (plan.outline ?? []).map((s, idx) =>
														idx === i ? { ...s, body } : s,
													);
													setPlan({ ...plan, outline });
													collab.setFieldText(`outline:${i}.body`, body);
													persistOutline(outline);
												}}
											/>
											{canEdit ? (
												<button
													type="button"
													className="text-11px text-red-11"
													onClick={() => persistOutline((plan.outline ?? []).filter((_, idx) => idx !== i))}
												>
													{t("removeSection", { noun: t(`types.${plan.productType}.sectionNoun`) })}
												</button>
											) : null}
										</div>
									))}
								</div>

							)}
							<div className="rounded border border-border p-3 space-y-2">
								<div className="flex justify-between text-2">
									<span>{t("offerStack")}</span>
									<span className="text-text-muted">{t("listedValue", { total })}</span>
								</div>
								{items.map((item) => (
									<div key={item.id} className="flex items-start gap-2 py-2 border-t border-border">
										<div className="flex-1 min-w-0">
											<div className="text-1 uppercase text-text-muted">{t(`role.${item.role}`)}</div>
											<CollabField
												fieldId={`item:${item.id}.title`}
												value={item.title}
												readOnly={!canEdit}
												onChange={(title) => {
													setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, title } : i)));
													collab.setFieldText(`item:${item.id}.title`, title);
													persistItemPatch(item.id, { title });
												}}
											/>
											<CollabField
												fieldId={`item:${item.id}.brief`}
												value={item.brief}
												multiline
												readOnly={!canEdit}
												onChange={(brief) => {
													setItems((prev) => prev.map((i) => (i.id === item.id ? { ...i, brief } : i)));
													collab.setFieldText(`item:${item.id}.brief`, brief);
													persistItemPatch(item.id, { brief });
												}}
											/>
											<p className="text-11px text-text-muted mt-1">
												{t(`kind.${item.kind}`)} · {t(`status.${item.status}`)} · ${item.valueUsd}
												{isLocalFileRef(item.libraryFileId) ? t("fromThisBrowser") : ""}
											</p>
											{canEdit && !remoteId && ["images", "slideshow", "talking_avatar", "t2v", "i2v", "file"].includes(item.kind) ? (
												<button
													type="button"
													className="text-11px text-primary mt-1"
													onClick={() => setFillItemId((id) => (id === item.id ? null : item.id))}
												>
													{isLocalFileRef(item.libraryFileId) ? t("useDifferentFile") : t("useFileFromBrowser")}
												</button>
											) : null}
											{fillItemId === item.id ? (
												<LocalFilePicker
													title={t("fileFor", { title: item.title })}
													multiple={false}
													onlyMedia={item.kind === "images" ? ["image"] : ["video", "image", "audio"]}
													onClose={() => setFillItemId(null)}
													onPick={(files) => files[0] && fillItemWithLocal(item.id, files[0])}
												/>
											) : null}
										</div>
										{canEdit ? (
											<div className="flex flex-col gap-1">
												<button
													type="button"
													hidden={isClaudeArtifact() && !ARTIFACT_BUILDS.has(item.kind)}
													disabled={
														!canGenerate ||
														item.status === "generating" ||
														busy ||
														(hideCloudVideo && item.kind === "talking_avatar")
													}
													className="text-1 px-2 py-1 rounded border border-border disabled:opacity-40"
													onClick={() => void buildOne(item)}
												>
													{item.status === "ready" ? t("regenerate") : t("build")}
												</button>
												<button
													type="button"
													aria-label={t("moveUp")}
													className="text-1 px-1 rounded border border-border"
													onClick={() => void moveItem(item.id, -1)}
												>
													<ChevronUp className="w-3 h-3" />
												</button>
												<button
													type="button"
													aria-label={t("moveDown")}
													className="text-1 px-1 rounded border border-border"
													onClick={() => void moveItem(item.id, 1)}
												>
													<ChevronDown className="w-3 h-3" />
												</button>
												{item.documentId || (item.status === "ready" && item.source === "generated" && (item.kind === "pdf" || item.kind === "worksheet")) ? (
													<button
														type="button"
														className="text-1 underline"
														onClick={() => void openItemDocument(item).catch(() => setError(t("errors.buildFailed")))}
													>
														{t("open")}
													</button>
												) : null}
												{item.templateId ? (
													<button
														type="button"
														className="text-1 underline"
														onClick={() =>
															openTemplateInEditor(item.templateId as string, undefined, {
																pipelineId: item.pipelineId ?? null,
																title: item.title,
															})
														}
													>
														{t("open")}
													</button>
												) : null}
												{item.pipelineId ? (
													<span className="text-10px text-text-muted">{t("pipelineReady")}</span>
												) : null}
												<button
													type="button"
													className="text-1 text-red-11"
													onClick={() => void removeItem(item.id)}
												>
													<Trash2 className="w-3 h-3" />
												</button>
											</div>
										) : null}
									</div>
								))}
								{canEdit ? (
									<div className="flex flex-wrap gap-2">
										{remoteId ? (
											<button
												type="button"
												className="text-1 flex items-center gap-1"
												onClick={() => setPickerOpen(true)}
											>
												<Plus className="w-3 h-3" /> {t("attachFile")}
											</button>
										) : null}
										<button
											type="button"
											className="text-1 flex items-center gap-1"
											onClick={async () => {
												setLocalDocs(await listLocalDocuments());
												setLocalDocsOpen((v) => !v);
											}}
										>
											<Plus className="w-3 h-3" /> {t("pickLocalDocument")}
											</button>
											{!remoteId ? (
												<button
													type="button"
													className="text-1 flex items-center gap-1"
													onClick={() => setLocalPickerOpen((v) => !v)}
												>
													<Plus className="w-3 h-3" /> {t("addFromBrowser")}
												</button>
											) : null}
									</div>
								) : null}
								{localPickerOpen && canEdit && !remoteId ? (
									<LocalFilePicker
										title={t("addToOffer")}
										onClose={() => setLocalPickerOpen(false)}
										onPick={async (files) => {
											setLocalPickerOpen(false);
											await addLocalFiles(files);
										}}
									/>
								) : null}
								{localDocsOpen && canEdit ? (
									<div className="rounded border border-border p-2 space-y-1 max-h-40 overflow-y-auto">
										{localDocs.length === 0 ? (
											<p className="text-11px text-text-muted">{t("noLocalDocuments")}</p>
										) : (
											localDocs.map((doc) => (
												<button
													key={doc.id}
													type="button"
													className="w-full text-left text-1 px-2 py-1 rounded hover:bg-background"
													onClick={() => void attachLocalDoc(doc)}
												>
													{doc.title}
													<span className="ml-2 text-10px text-text-muted">
													{t.has(`docKind.${doc.kind}` as never) ? t(`docKind.${doc.kind}` as never) : doc.kind}
												</span>
												</button>
											))
										)}
									</div>
								) : null}
							</div>

							{pickerOpen && canEdit ? (
								<LibraryFilePicker
									title={t("attachToOffer")}
									accept={["video", "image", "audio", "document"]}
									embedded
									onClose={() => setPickerOpen(false)}
									onPick={attachFiles}
								/>
							) : null}

							<div className="flex flex-wrap gap-2">
								{canGenerate ? (
									<button
										type="button"
										className="px-3 py-2 rounded-md bg-primary text-primary-foreground text-2 disabled:opacity-50"
										disabled={busy}
										onClick={() => void buildMissing()}
									>
										{t("buildMissing")}
									</button>
								) : null}
								{canEdit ? (
									<button
										type="button"
										className="px-3 py-2 rounded-md border border-border text-2 disabled:opacity-50"
										disabled={busy}
										onClick={() => {
											setStep(3);
											confirmReplan();
										}}
									>
										{t("replan")}
									</button>
								) : null}
								<button
									type="button"
									className="px-3 py-2 rounded-md border border-border text-2"
									onClick={() => setStep(6)}
								>
									{t("bundleStrategy")}
								</button>
							</div>
						</div>
					) : null}

					{step === 6 && plan ? (
						<div className="space-y-3">
							<p className="text-2 text-text-secondary">
								{t("listingKitIntro")}
							</p>
							<ul className="text-1 text-text-muted list-disc pl-4 space-y-1">
								{WHY_LOW_TICKET.slice(0, 4).map((line, i) => {
									const key = `whyLowTicket.w${i}`;
									return <li key={line}>{t.has(key as never) ? t(key as never) : line}</li>;
								})}
							</ul>
							<p className="text-1">{plan.whyItSells}</p>
							<p className="text-1 text-text-muted">{t("where", { places: (plan.whereToSell ?? []).join(", ") })}</p>
							<textarea className={INPUT} rows={8} readOnly value={salesCopy || buildListingKit(plan, items).salesCopy} />
							<div className="flex gap-2">
								<button
									type="button"
									className="px-3 py-2 rounded-md border border-border text-2"
									onClick={() => {
										void navigator.clipboard.writeText(salesCopy || buildListingKit(plan, items).salesCopy);
									}}
								>
									{t("copySalesCopy")}
								</button>
								{canEdit && remoteId ? (
									<button
										type="button"
										className="px-3 py-2 rounded-md border border-border text-2 disabled:opacity-50"
										disabled={busy}
										onClick={() => void rewriteListing()}
									>
										{t("rewriteListing")}
									</button>
								) : null}
								<button
									type="button"
									className="px-3 py-2 rounded-md bg-primary text-primary-foreground text-2"
									onClick={() => void downloadZip()}
								>
									{t("downloadZip")}
								</button>
							</div>
						</div>
					) : null}
				</div>
		</div>
	);

	return (
		<>
			{inShell ? (
				frame
			) : (
				<Dialog
					open={isOpen}
					onOpenChange={(open) => {
						if (!open) onClose();
					}}
				>
					<DialogContent className="max-w-5xl w-[min(72rem,96vw)] h-[min(860px,92vh)] overflow-hidden flex flex-col bg-background-secondary border-border p-0">
						<DialogTitle className="sr-only">{t("title")}</DialogTitle>
						{frame}
					</DialogContent>
				</Dialog>
			)}

			<UpgradeModal
				open={upgradeOpen}
				onOpenChange={setUpgradeOpen}
				title={t("upgradeToGenerate")}
				description={t("upgradeDescription")}
			/>

			{remoteId && !guest ? (
				<EntityShareDialog
					open={shareOpen}
					onOpenChange={setShareOpen}
					kind="product_lab_offer"
					entityId={remoteId}
					entityName={plan?.name ?? t("offerFallback")}
					isOwner={!!isOwner}
				/>
			) : null}
		</>
	);
}
