"use client";

import type { IndustryAccount } from "@/lib/business/profile";
import { loadPlan } from "@/lib/business/client";
import type { PlanState } from "@/lib/business/plan";
import { writeInHelp } from "@/lib/help/panel-queue";
import { ClientsTab } from "./ClientsTab";
import { ContentPlanTab } from "./ContentPlanTab";
import { IndustryTab } from "./IndustryTab";
import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
	TrendingUp,
	Loader2,
	Plus,
	Share2,
	Pin,
	X,
	Trash2,
} from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import { useTranslations } from "use-intl";
import { EntityShareDialog } from "./EntityShareDialog";
import { PulseSocialIcons } from "./PulseSocialIcons";
import { PlatformBrandIcon } from "./platform-brand-icons";
import { openExternalUrl } from "./open-external-url";
import { groupLibraryItems, pickDefaultLibraryId } from "@/lib/following/pulse";
import { getEditorHost } from "@/packages/editor-host";
import { useInspirationStore } from "../stores/inspiration-store";
import { useGuestSession } from "./GuestSignupCard";
import {
	accountResearchStore,
	deviceResearchStore,
	type ResearchListItem,
	type ResearchListRow,
	type ResearchPerson,
	type ResearchStore,
} from "./research-store";
import {
	CLIP_STEER_CHANGED_EVENT,
	readPipelineSteerChoice,
	setPipelineSteerChoice,
	writeListItemNote,
	writeListPurpose,
} from "./clip-steer-store";
import { SteerNoteInput } from "./ClipSteerPicker";
import { cleanSteerNote, STEER_NOTE_CAP } from "@/lib/inspiration/clip-steer";
import {
	accountListItemBodies,
	accountPersonBody,
	accountPersonExtraBodies,
	LOCAL_RESEARCH_CHANGED_EVENT,
	type LocalFollowingRow,
	type LocalListRow,
	pendingResearchCopies,
} from "@/lib/inspiration/local-research";
import {
	listLocalFollowing,
	listLocalLists,
	markLocalFollowingSaved,
	markLocalListSaved,
} from "../services/local-research";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { GroupDataButtons } from "./GroupDataButtons";

type LibraryRow = ResearchListRow;
type LibraryItem = ResearchListItem;
type FollowingRow = ResearchPerson;

// Each platform's own trending page. Shown to everyone, guests included: the
// click opens the platform in a new tab, so nothing touches our servers.
// The page names are in research.panel.sites, keyed by slug.
const TRENDING_ELSEWHERE: { slug: "instagram" | "pinterest" | "google" | "tiktok" | "x"; url: string }[] = [
	{ slug: "instagram", url: "https://www.instagram.com/explore/" },
	{ slug: "pinterest", url: "https://www.pinterest.com/ideas/" },
	{ slug: "google", url: "https://trends.google.com/trending" },
	{ slug: "tiktok", url: "https://ads.tiktok.com/creative/creativeCenter/trends/video" },
	{ slug: "x", url: "https://x.com/explore/tabs/trending" },
];

function stripInspirationQuery() {
	if (typeof window === "undefined") return;
	const url = new URL(window.location.href);
	if (!url.searchParams.has("inspiration") && !url.searchParams.has("libraryId")) return;
	url.searchParams.delete("inspiration");
	url.searchParams.delete("libraryId");
	window.history.replaceState({}, "", `${url.pathname}${url.search}${url.hash}`);
}

type ResearchT = ReturnType<typeof useTranslations<"research">>;

function libraryBlurb(t: ResearchT, lib: LibraryRow): string {
	if (lib.role === "viewer") return t("saved.sharedWithYou");
	if (lib.shared && lib.role === "editor") return t("saved.sharedCanEdit");
	return "";
}

/** The reason a store gave, or the panel's own wording when it gave none. */
function reason(e: unknown, fallback: string): string {
	return e instanceof Error && e.message ? e.message : fallback;
}

export function InspirationPanel({
	pipelineId,
}: {
	pipelineId?: string | null;
}) {
	const isOpen = useInspirationStore((s) => s.isOpen);
	const requestedLibraryId = useInspirationStore((s) => s.libraryId);
	const close = useInspirationStore((s) => s.close);
	// A guest (or an editor with no account routes) keeps Following and Saved
	// in this browser: nothing is requested from our servers. Signed in, they
	// are the account's, on our servers.
	const guest = useGuestSession();
	const onDevice = guest || !getEditorHost().libraries.account;
	const store: ResearchStore = onDevice ? deviceResearchStore : accountResearchStore;
	const t = useTranslations("research");

	const [tab, setTab] = useState<"following" | "industry" | "plan" | "clients" | "saved">("following");
	const [libraries, setLibraries] = useState<LibraryRow[]>([]);
	const [openLibraryId, setOpenLibraryId] = useState<string | null>(null);
	const [libraryItems, setLibraryItems] = useState<LibraryItem[]>([]);
	const [libraryRole, setLibraryRole] = useState<"owner" | "editor" | "viewer">("viewer");
	const [libraryName, setLibraryName] = useState("");
	const [pasteUrl, setPasteUrl] = useState("");
	const [pasteHandle, setPasteHandle] = useState("");
	const [newName, setNewName] = useState("");
	const [shareOpen, setShareOpen] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	// Which list steers this pipeline's Clip Ideas (a pipeline setting), and what
	// the open list is for (written on the list, as each video's note is).
	const [steeringListId, setSteeringListId] = useState<string | null>(null);
	const [libraryPurpose, setLibraryPurpose] = useState("");
	const [following, setFollowing] = useState<FollowingRow[]>([]);
	const [followingLoading, setFollowingLoading] = useState(false);
	const [newPersonName, setNewPersonName] = useState("");
	const [newPersonPaste, setNewPersonPaste] = useState("");
	const [addAccountForId, setAddAccountForId] = useState<string | null>(null);
	const [addAccountPaste, setAddAccountPaste] = useState("");
	const [addingToListId, setAddingToListId] = useState<string | null>(null);

	// Content Ideas: the person's content plan and the posts that did well.
	const [plan, setPlan] = useState<PlanState | null>(null);
	const hasPlan = plan !== null;
	const wantsIdeas = useInspirationStore((s) => s.ideas);
	useEffect(() => {
		if (isOpen && wantsIdeas && !onDevice) setTab("plan");
	}, [isOpen, wantsIdeas, onDevice]);
	useEffect(() => {
		// Read again on each tab: the industry or website may just have been filled in.
		if (isOpen && !onDevice && tab !== "saved") void loadPlan().then(setPlan, () => undefined);
	}, [isOpen, onDevice, tab]);

	const loadLibraries = useCallback(async () => {
		try {
			const rows = await store.listLists();
			setLibraries(rows);
			return rows;
		} catch {
			return [] as LibraryRow[];
		}
	}, [store]);

	const loadFollowing = useCallback(async () => {
		setFollowingLoading(true);
		try {
			setFollowing(await store.listFollowing());
		} catch (e) {
			setError(reason(e, t("errors.loadFollowing")));
		} finally {
			setFollowingLoading(false);
		}
	}, [store, t]);

	const loadLibrary = useCallback(
		async (id: string) => {
			try {
				const opened = await store.openList(id);
				setOpenLibraryId(id);
				setLibraryItems(opened.items);
				setLibraryRole(opened.role);
				setLibraryName(opened.name || t("panel.tabs.saved"));
				setLibraryPurpose(opened.purpose);
			} catch (e) {
				setError(reason(e, t("errors.openFailed")));
			}
		},
		[store, t],
	);

	const ensureDefaultList = useCallback(async (): Promise<string | null> => {
		const current = libraries.length ? libraries : await loadLibraries();
		const existing = pickDefaultLibraryId(current);
		if (existing) {
			if (!openLibraryId) void loadLibrary(existing);
			return existing;
		}
		try {
			const id = await store.createList("Saved");
			await loadLibraries();
			void loadLibrary(id);
			return id;
		} catch (e) {
			setError(reason(e, t("errors.createListFailed")));
			return null;
		}
	}, [libraries, loadLibraries, loadLibrary, openLibraryId, store, t]);

	useEffect(() => {
		if (!isOpen) return;
		void loadLibraries();
		void loadFollowing();
	}, [isOpen, loadLibraries, loadFollowing]);

	const steerWhere = store.onDevice ? "device" : "account";
	useEffect(() => {
		if (!isOpen || !pipelineId) {
			setSteeringListId(null);
			return;
		}
		let cancelled = false;
		const read = () => {
			void readPipelineSteerChoice(pipelineId).then((choice) => {
				if (!cancelled) setSteeringListId(choice && choice.where === steerWhere ? choice.listId : null);
			});
		};
		read();
		window.addEventListener(CLIP_STEER_CHANGED_EVENT, read);
		return () => {
			cancelled = true;
			window.removeEventListener(CLIP_STEER_CHANGED_EVENT, read);
		};
	}, [isOpen, pipelineId, steerWhere]);

	useEffect(() => {
		if (!isOpen || !requestedLibraryId) return;
		setTab("saved");
		void loadLibrary(requestedLibraryId);
	}, [isOpen, requestedLibraryId, loadLibrary]);

	const handleClose = () => {
		stripInspirationQuery();
		setNotice(null);
		close();
	};

	const steerWithList = (id: string | null) => {
		if (!pipelineId) {
			setNotice(t("notices.openFromPipeline"));
			return;
		}
		setSteeringListId(id);
		void setPipelineSteerChoice(pipelineId, id ? { where: steerWhere, listId: id } : null)
			.then(() => setNotice(id ? t("notices.listPinned") : t("notices.listUnpinned")))
			.catch((e: unknown) => setError(reason(e, t("errors.saveFailed"))));
	};

	const savePurpose = (listId: string, next: string) => {
		setLibraryPurpose(cleanSteerNote(next));
		void writeListPurpose(steerWhere, listId, next).catch((e: unknown) =>
			setError(reason(e, t("errors.saveFailed"))),
		);
	};

	const saveItemNote = (listId: string, itemId: string, next: string) => {
		const clean = cleanSteerNote(next);
		setLibraryItems((items) => items.map((i) => (i.id === itemId ? { ...i, notes: clean || null } : i)));
		void writeListItemNote(steerWhere, listId, itemId, next).catch((e: unknown) =>
			setError(reason(e, t("errors.saveFailed"))),
		);
	};

	const createLib = async () => {
		try {
			const id = await store.createList(newName || "Saved");
			setNewName("");
			await loadLibraries();
			void loadLibrary(id);
		} catch (e) {
			setError(reason(e, t("errors.createFailed")));
		}
	};

	const addVideo = async () => {
		if (!pasteUrl.trim()) return;
		const target = openLibraryId ?? (await ensureDefaultList());
		if (!target) return;
		try {
			await store.addVideo(target, pasteUrl.trim());
		} catch (e) {
			setError(reason(e, t("errors.embedOnly")));
			return;
		}
		setPasteUrl("");
		setTab("saved");
		void loadLibrary(target);
		void loadLibraries();
	};

	const addAccount = async () => {
		if (!pasteHandle.trim()) return;
		const target = openLibraryId ?? (await ensureDefaultList());
		if (!target) return;
		try {
			await store.addProfile(target, pasteHandle.trim());
		} catch (e) {
			setError(reason(e, t("errors.addProfile")));
			return;
		}
		setPasteHandle("");
		setTab("saved");
		void loadLibrary(target);
	};

	const addPerson = async () => {
		if (!newPersonPaste.trim() && !newPersonName.trim()) return;
		try {
			await store.addPerson({
				name: newPersonName.trim() || undefined,
				handleOrUrl: newPersonPaste.trim() || undefined,
			});
		} catch (e) {
			setError(reason(e, t("errors.addPerson")));
			return;
		}
		setNewPersonName("");
		setNewPersonPaste("");
		void loadFollowing();
	};

	/** Throws after saying what went wrong, so the row does not say it is followed. */
	const followFound = async (account: IndustryAccount) => {
		setError(null);
		try {
			await store.addPerson({ name: account.name, handleOrUrl: account.profileUrl });
		} catch (e) {
			setError(reason(e, t("errors.addPerson")));
			throw e;
		}
		void loadFollowing();
	};

	const addHandleToPerson = async (followingId: string) => {
		if (!addAccountPaste.trim()) return;
		try {
			await store.addProfileToPerson(followingId, addAccountPaste.trim());
		} catch (e) {
			setError(reason(e, t("errors.addAccount")));
			return;
		}
		setAddAccountPaste("");
		setAddAccountForId(null);
		void loadFollowing();
	};

	const removeHandle = async (person: FollowingRow, accountId: string) => {
		try {
			await store.removeProfile(person.id, accountId);
		} catch (e) {
			setError(reason(e, t("errors.removeAccount")));
			return;
		}
		void loadFollowing();
	};

	const removePerson = async (id: string) => {
		try {
			await store.removePerson(id);
		} catch (e) {
			setError(reason(e, t("errors.removePerson")));
			return;
		}
		void loadFollowing();
	};

	const addPersonToList = async (person: FollowingRow) => {
		setAddingToListId(person.id);
		try {
			const target = await ensureDefaultList();
			if (!target) return;
			try {
				await store.addPersonToList(target, person);
			} catch (e) {
				setError(reason(e, t("errors.addToList")));
				return;
			}
			setNotice(store.onDevice ? t("notices.personAddedOnDevice", { name: person.name }) : t("notices.personAdded", { name: person.name }));
			setTab("saved");
			void loadLibrary(target);
		} finally {
			setAddingToListId(null);
		}
	};

	const removeLibraryItem = async (itemId: string) => {
		if (!openLibraryId) return;
		try {
			await store.removeItem(openLibraryId, itemId);
		} catch {
			/* the list reloads either way */
		}
		void loadLibrary(openLibraryId);
	};

	const canEdit = libraryRole === "owner" || libraryRole === "editor";
	const groupedSaved = useMemo(() => groupLibraryItems(libraryItems), [libraryItems]);
	const editableListCount = libraries.filter((l) => l.role !== "viewer").length;

	if (!isOpen) return null;

	return (
		<>
			<Dialog open onOpenChange={(open) => !open && handleClose()}>
				<DialogContent
					data-tour="inspiration-panel"
					className="max-w-3xl w-[92vw] p-0 gap-0 top-[8vh] translate-y-0 bg-background-secondary border-border rounded-2xl overflow-hidden flex flex-col max-h-[80vh]"
					hideCloseButton
				>
					<div className="px-5 pt-4 pb-3 border-b border-border shrink-0 space-y-3">
						<div className="flex items-start justify-between gap-3">
							<div className="min-w-0">
								<div className="flex items-center gap-2">
									<TrendingUp className="w-4 h-4 text-primary shrink-0" />
									<DialogTitle className="text-2 font-bold text-text-primary tracking-tight">
										{t("panel.title")}
									</DialogTitle>
								</div>
								<p className="text-11px text-text-muted mt-0.5 pl-6">{t("panel.subtitle")}</p>
							</div>
							<button
								type="button"
								onClick={handleClose}
								className="p-1.5 rounded-lg hover:bg-background-elevated text-text-secondary shrink-0"
								aria-label={t("panel.close")}
							>
								<X size={16} />
							</button>
						</div>
						{/* Each platform's own trending page, with its name beside the icon.
						    Shown to guests too: the click opens the platform in a new tab. */}
						<div data-research-trending className="space-y-1.5">
							<p className="text-11px font-medium text-text-muted">{t("panel.trendingOn")}</p>
							<div className="flex flex-wrap items-center gap-1.5">
								{TRENDING_ELSEWHERE.map((site) => {
									const name = t(`panel.sites.${site.slug}`);
									const short = t(`panel.platforms.${site.slug}`);
									return (
										<button
											key={site.slug}
											type="button"
											onClick={() => openExternalUrl(site.url)}
											title={t("panel.siteTitle", { name })}
											aria-label={t("panel.siteOpen", { name })}
											className="inline-flex items-center gap-1.5 rounded-lg border border-border bg-background pl-1 pr-2.5 py-1 text-1 text-text-secondary hover:bg-background-elevated hover:text-text-primary focus:outline-none focus-visible:ring-2 focus-visible:ring-primary"
										>
											<PlatformBrandIcon slug={site.slug} name={name} size="sm" />
											<span aria-hidden="true">{short}</span>
										</button>
									);
								})}
							</div>
						</div>
						<div className="flex flex-wrap items-center gap-1.5">
							<button
								type="button"
								aria-pressed={tab === "following"}
								className={`text-1 px-3 py-1.5 rounded-lg font-medium ${tab === "following" ? "bg-primary text-primary-foreground" : "text-text-secondary hover:bg-background-elevated"}`}
								onClick={() => setTab("following")}
							>
								{t("panel.tabs.following")}
							</button>
							{/* Needs an account: what is found is kept for everyone in the industry. */}
							{store.onDevice ? null : (
								<button
									type="button"
									aria-pressed={tab === "industry"}
									className={`text-1 px-3 py-1.5 rounded-lg font-medium ${tab === "industry" ? "bg-primary text-primary-foreground" : "text-text-secondary hover:bg-background-elevated"}`}
									onClick={() => setTab("industry")}
								>
									{t("panel.tabs.industry")}
								</button>
							)}
							{!store.onDevice && hasPlan ? (
								<button
									type="button"
									aria-pressed={tab === "plan"}
									className={`text-1 px-3 py-1.5 rounded-lg font-medium ${tab === "plan" ? "bg-primary text-primary-foreground" : "text-text-secondary hover:bg-background-elevated"}`}
									onClick={() => setTab("plan")}
								>
									{t("panel.tabs.plan")}
								</button>
							) : null}
							{!store.onDevice && plan?.forClients ? (
								<button
									type="button"
									aria-pressed={tab === "clients"}
									className={`text-1 px-3 py-1.5 rounded-lg font-medium ${tab === "clients" ? "bg-primary text-primary-foreground" : "text-text-secondary hover:bg-background-elevated"}`}
									onClick={() => setTab("clients")}
								>
									{t("panel.tabs.clients")}
								</button>
							) : null}
							<button
								type="button"
								aria-pressed={tab === "saved"}
								className={`text-1 px-3 py-1.5 rounded-lg font-medium ${tab === "saved" ? "bg-primary text-primary-foreground" : "text-text-secondary hover:bg-background-elevated"}`}
								onClick={() => setTab("saved")}
							>
								{t("panel.tabs.saved")}
							</button>
						</div>
					</div>

					{error && (
						<div className="px-5 py-2 text-1 text-red-11 bg-red-2 dark:bg-red-3/20">{error}</div>
					)}
					{notice && (
						<div className="px-5 py-2 text-1 text-indigo-11 bg-indigo-2 dark:bg-indigo-2/40">
							{notice}
						</div>
					)}

					{store.onDevice ? null : (
						<LocalResearchHandoff
							onSaved={() => {
								void loadFollowing();
								void loadLibraries();
							}}
						/>
					)}

					{tab === "following" && (
						<div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
							<p className="text-11px text-text-muted">
								{store.onDevice ? (isClaudeArtifact() ? t("following.onDeviceArtifact") : t("following.onDeviceHint")) : t("following.privateHint")}
							</p>
							<GroupDataButtons group="research" />
							<div className="space-y-2 rounded-xl border border-border bg-background px-3 py-3">
								<input
									value={newPersonName}
									onChange={(e) => setNewPersonName(e.target.value)}
									placeholder={t("following.namePlaceholder")}
									className="w-full text-1 px-2 py-1.5 rounded-md border border-border bg-background-secondary"
								/>
								<div className="flex gap-1">
									<input
										value={newPersonPaste}
										onChange={(e) => setNewPersonPaste(e.target.value)}
										placeholder={t("following.profilePlaceholder")}
										className="flex-1 text-1 px-2 py-1.5 rounded-md border border-border bg-background-secondary"
										onKeyDown={(e) => {
											if (e.key === "Enter") {
												e.preventDefault();
												void addPerson();
											}
										}}
									/>
									<button
										type="button"
										onClick={() => void addPerson()}
										className="text-1 px-2 py-1.5 rounded-md bg-primary text-primary-foreground"
									>
										{t("following.add")}
									</button>
								</div>
							</div>
							{followingLoading ? (
								<div className="flex items-center justify-center py-16 text-text-secondary">
									<Loader2 className="w-5 h-5 animate-spin" />
								</div>
							) : following.length === 0 ? (
								<p className="text-2 text-text-secondary">
									{t("following.empty")}
								</p>
							) : (
								<div className="space-y-2">
									{following.map((person) => (
										<div
											key={person.id}
											className="rounded-xl border border-border bg-background px-3 py-3 space-y-2"
										>
											<div className="flex items-start justify-between gap-2">
												<div className="min-w-0">
													<div className="text-2 font-medium text-text-primary truncate">
														{person.name}
													</div>
													<div className="mt-1.5">
														<PulseSocialIcons
															accounts={person.accounts.map((a) => ({
																id: a.id,
																platform: a.platform?.slug ?? null,
																handle: a.handle,
																url: a.url,
																name: a.platform?.name,
															}))}
															onRemove={(acc) => {
																if (acc.id) void removeHandle(person, acc.id);
															}}
														/>
													</div>
												</div>
												<div className="flex items-center gap-1 shrink-0">
													<button
														type="button"
														onClick={() => void addPersonToList(person)}
														disabled={addingToListId === person.id}
														className="text-11px px-2 py-1 rounded-md border border-border text-text-secondary"
													>
														{addingToListId === person.id ? t("following.adding") : t("following.addToList")}
													</button>
													<button
														type="button"
														onClick={() => void removePerson(person.id)}
														className="p-1 rounded-md text-text-muted hover:text-red-11"
														aria-label={t("following.remove", { name: person.name })}
													>
														<Trash2 size={14} />
													</button>
												</div>
											</div>
											{addAccountForId === person.id ? (
												<div className="flex gap-1">
													<input
														value={addAccountPaste}
														onChange={(e) => setAddAccountPaste(e.target.value)}
														placeholder={t("following.anotherProfilePlaceholder")}
														className="flex-1 text-1 px-2 py-1.5 rounded-md border border-border bg-background-secondary"
														onKeyDown={(e) => {
															if (e.key === "Enter") {
																e.preventDefault();
																void addHandleToPerson(person.id);
															}
														}}
													/>
													<button
														type="button"
														onClick={() => void addHandleToPerson(person.id)}
														className="text-1 px-2 py-1.5 rounded-md bg-primary text-primary-foreground"
													>
														{t("following.addAccount")}
													</button>
												</div>
											) : (
												<button
													type="button"
													onClick={() => {
														setAddAccountForId(person.id);
														setAddAccountPaste("");
													}}
													className="text-11px text-text-secondary hover:text-text-primary"
												>
													{t("following.addAnotherAccount")}
												</button>
											)}
										</div>
									))}
								</div>
							)}
							{editableListCount > 1 ? (
								<p className="text-11px text-text-muted">
									{t("following.mostRecentList")}
								</p>
							) : null}
						</div>
					)}

					{tab === "industry" && !store.onDevice ? <IndustryTab onFollow={followFound} /> : null}

					{tab === "plan" && !store.onDevice && plan ? (
						<ContentPlanTab
							state={plan}
							onState={setPlan}
							onFollow={followFound}
							onIndustry={() => setTab("industry")}
							onStart={(request) => {
								handleClose();
								writeInHelp(request);
							}}
						/>
					) : null}

					{tab === "clients" && !store.onDevice ? <ClientsTab /> : null}

					{tab === "saved" && (
						<div className="flex-1 overflow-hidden flex min-h-ui-360">
							<div className="w-52 shrink-0 border-r border-border p-3 space-y-2 overflow-y-auto">
								<div className="flex gap-1">
									<input
										value={newName}
										onChange={(e) => setNewName(e.target.value)}
										placeholder={t("saved.newListPlaceholder")}
										className="flex-1 text-1 px-2 py-1.5 rounded-md border border-border bg-background"
									/>
									<button
										type="button"
										onClick={() => void createLib()}
										className="p-1.5 rounded-md bg-primary text-primary-foreground"
										aria-label={t("saved.createList")}
									>
										<Plus size={14} />
									</button>
								</div>
								{libraries.length === 0 && (
									<p className="text-11px text-text-muted px-0.5">
										{t("saved.noLists")}
									</p>
								)}
								{libraries.map((lib) => (
									<button
										key={lib.id}
										type="button"
										onClick={() => void loadLibrary(lib.id)}
										className={`w-full text-left text-1 px-2 py-1.5 rounded-md ${openLibraryId === lib.id ? "bg-primary/10 text-primary" : "hover:bg-background-elevated text-text-primary"}`}
									>
										<div className="font-medium truncate">{lib.name}</div>
										{libraryBlurb(t, lib) ? (
											<div className="text-10px text-text-muted">{libraryBlurb(t, lib)}</div>
										) : null}
									</button>
								))}
							</div>
							<div className="flex-1 overflow-y-auto p-4 space-y-4">
								{!openLibraryId ? (
									<div className="space-y-3">
										<p className="text-2 text-text-secondary leading-relaxed">
											{t("saved.pasteIntro")}
										</p>
										<div className="flex gap-1">
											<input
												value={pasteUrl}
												onChange={(e) => setPasteUrl(e.target.value)}
												placeholder={t("saved.linkPlaceholder")}
												className="flex-1 text-1 px-2 py-1.5 rounded-md border border-border bg-background"
											/>
											<button
												type="button"
												onClick={() => void addVideo()}
												className="text-1 px-2 py-1.5 rounded-md bg-primary text-primary-foreground"
											>
												{t("saved.saveVideo")}
											</button>
										</div>
									</div>
								) : (
									<>
										<div className="flex items-center justify-between gap-2">
											<h3 className="text-2 font-semibold text-text-primary truncate">
												{libraryName}
											</h3>
											<div className="flex items-center gap-1">
												{pipelineId && (
													<button
														type="button"
														onClick={() =>
															steerWithList(steeringListId === openLibraryId ? null : openLibraryId)
														}
														className="text-11px px-2 py-1 rounded-md border border-border flex items-center gap-1"
													>
														<Pin size={12} />
														{steeringListId === openLibraryId
															? t("saved.stopUsingWithClipIdeas")
															: t("saved.useWithClipIdeas")}
													</button>
												)}
												{!store.onDevice && libraryRole === "owner" && (
													<button
														type="button"
														onClick={() => setShareOpen(true)}
														className="text-11px px-2 py-1 rounded-md border border-border flex items-center gap-1"
													>
														<Share2 size={12} /> {t("saved.share")}
													</button>
												)}
											</div>
										</div>
										<div className="space-y-1">
											<span className="block text-11px text-text-muted">{t("steer.purposeLabel")}</span>
											<SteerNoteInput
												key={`purpose-${openLibraryId}`}
												value={libraryPurpose}
												maxLength={STEER_NOTE_CAP}
												onSave={(next) => savePurpose(openLibraryId, next)}
												readOnly={!canEdit}
												placeholder={t("steer.purposePlaceholder")}
												aria-label={t("steer.purposeLabel")}
												className="w-full text-1 px-2 py-1.5 rounded-md border border-border bg-background"
												data-steer-purpose
											/>
											<span className="block text-11px text-text-muted">{t("steer.keptHere")}</span>
										</div>
										{canEdit && (
											<div className="space-y-2">
												<div className="flex gap-1">
													<input
														value={pasteUrl}
														onChange={(e) => setPasteUrl(e.target.value)}
														placeholder={t("saved.linkPlaceholder")}
														className="flex-1 text-1 px-2 py-1.5 rounded-md border border-border bg-background"
													/>
													<button
														type="button"
														onClick={() => void addVideo()}
														className="text-1 px-2 py-1.5 rounded-md bg-primary text-primary-foreground"
													>
														{t("saved.saveVideo")}
													</button>
												</div>
												<div className="flex gap-1">
													<input
														value={pasteHandle}
														onChange={(e) => setPasteHandle(e.target.value)}
														placeholder={t("saved.handlePlaceholder")}
														className="flex-1 text-1 px-2 py-1.5 rounded-md border border-border bg-background"
													/>
													<button
														type="button"
														onClick={() => void addAccount()}
														className="text-1 px-2 py-1.5 rounded-md border border-border"
													>
														{t("saved.addProfile")}
													</button>
												</div>
												<p className="text-11px text-text-muted">
													{t("saved.embedNote")}
												</p>
											</div>
										)}
										{libraryItems.length === 0 ? (
											<p className="text-2 text-text-secondary">{t("saved.empty")}</p>
										) : (
											<div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
												{groupedSaved.map((entry) => {
													if (entry.type === "video") {
														const item = entry.item;
														return (
															<div
																key={item.id}
																className="rounded-lg border border-border overflow-hidden text-1"
															>
																{item.thumbnail_url ? (
																	<img
																		src={item.thumbnail_url}
																		alt=""
																		className="w-full aspect-video object-cover"
																	/>
																) : null}
																<div className="p-3 space-y-1">
																	<div className="text-text-muted">
																		{item.platform ? t("saved.videoOn", { platform: item.platform }) : t("saved.video")}
																	</div>
																	<div className="text-text-primary truncate">
																		{item.canonical_url}
																	</div>
																	<SteerNoteInput
																		value={item.notes ?? ""}
																		maxLength={STEER_NOTE_CAP}
																		onSave={(next) => saveItemNote(openLibraryId, item.id, next)}
																		readOnly={!canEdit}
																		placeholder={t("steer.notePlaceholder")}
																		aria-label={t("steer.noteLabel")}
																		className="w-full text-1 px-2 py-1 rounded-md border border-border bg-background"
																		data-steer-note
																	/>
																	{canEdit && (
																		<button
																			type="button"
																			onClick={() => void removeLibraryItem(item.id)}
																			className="text-red-11"
																		>
																			{t("saved.remove")}
																		</button>
																	)}
																</div>
															</div>
														);
													}
													if (entry.type === "person") {
														return (
															<div
																key={entry.key}
																className="rounded-lg border border-border overflow-hidden text-1"
															>
																<div className="p-3 space-y-2">
																	<div className="text-text-muted">{t("saved.person")}</div>
																	<div className="text-2 font-medium text-text-primary truncate">
																		{entry.name}
																	</div>
																	<PulseSocialIcons
																		accounts={entry.accounts.map((a) => ({
																			id: a.id,
																			platform: a.platform,
																			handle: a.handle,
																			url: a.canonical_url,
																		}))}
																	/>
																	{canEdit && (
																		<button
																			type="button"
																			onClick={() => {
																				void Promise.all(
																					entry.accounts.map((a) => removeLibraryItem(a.id)),
																				);
																			}}
																			className="text-red-11"
																		>
																			{t("saved.remove")}
																		</button>
																	)}
																</div>
															</div>
														);
													}
													const item = entry.item;
													return (
														<div
															key={item.id}
															className="rounded-lg border border-border overflow-hidden text-1"
														>
															<div className="p-3 space-y-2">
																<div className="text-text-muted">
																	{item.platform ? t("saved.profileOn", { platform: item.platform }) : t("saved.profile")}
																</div>
																<PulseSocialIcons
																	accounts={[
																		{
																			id: item.id,
																			platform: item.platform,
																			handle: item.handle,
																			url: item.canonical_url,
																		},
																	]}
																/>
																<div className="text-text-primary truncate">
																	{item.handle ?? item.canonical_url}
																</div>
																{canEdit && (
																	<button
																		type="button"
																		onClick={() => void removeLibraryItem(item.id)}
																		className="text-red-11"
																	>
																		{t("saved.remove")}
																	</button>
																)}
															</div>
														</div>
													);
												})}
											</div>
										)}
									</>
								)}
							</div>
						</div>
					)}
				</DialogContent>
			</Dialog>
			{openLibraryId && !store.onDevice && (
				<EntityShareDialog
					open={shareOpen}
					onOpenChange={setShareOpen}
					kind="inspiration_library"
					entityId={openLibraryId}
					entityName={libraryName}
					isOwner={libraryRole === "owner"}
				/>
			)}
		</>
	);
}

/**
 * After sign-up: the people followed and lists saved in this browser as a guest
 * are offered to the account. Each is added like a new one and marked copied
 * here, so it is offered once; the copy on this device stays. Reads this
 * browser only until the button is pressed.
 */
function LocalResearchHandoff({ onSaved }: { onSaved: () => void }) {
	const t = useTranslations("research.handoff");
	const [pending, setPending] = useState<{ following: LocalFollowingRow[]; lists: LocalListRow[] }>({
		following: [],
		lists: [],
	});
	const [busy, setBusy] = useState(false);
	const [dismissed, setDismissed] = useState(false);
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		let live = true;
		const read = () => {
			void Promise.all([listLocalFollowing(), listLocalLists()]).then(([people, lists]) => {
				if (live) setPending(pendingResearchCopies(people, lists));
			});
		};
		read();
		window.addEventListener(LOCAL_RESEARCH_CHANGED_EVENT, read);
		return () => {
			live = false;
			window.removeEventListener(LOCAL_RESEARCH_CHANGED_EVENT, read);
		};
	}, []);

	const people = pending.following.length;
	const lists = pending.lists.length;
	if ((people === 0 && lists === 0) || dismissed) return null;

	const post = async (url: string, method: string, body: unknown) => {
		const res = await fetch(url, {
			method,
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		const json = (await res.json().catch(() => ({}))) as Record<string, unknown> & { error?: string };
		if (!res.ok) throw new Error(json.error || t("errorStatus", { status: res.status }));
		return json;
	};

	const save = async () => {
		setBusy(true);
		setError(null);
		const failures: string[] = [];
		try {
			const copied = new Map<string, string>();
			for (const person of await listLocalFollowing()) {
				if (person.savedToAccountId) copied.set(person.id, person.savedToAccountId);
			}
			for (const person of pending.following) {
				try {
					const json = await post("/api/following", "POST", accountPersonBody(person));
					const id = (json.following as { id?: string } | undefined)?.id;
					if (!id) throw new Error(t("errorStatus", { status: 500 }));
					for (const extra of accountPersonExtraBodies(person)) {
						await post(`/api/following/${id}`, "PATCH", extra).catch((e: unknown) => {
							failures.push(t("couldNotSaveOne", { name: person.name, error: e instanceof Error ? e.message : "" }));
						});
					}
					copied.set(person.id, id);
					await markLocalFollowingSaved(person.id, id);
				} catch (e) {
					failures.push(t("couldNotSaveOne", { name: person.name, error: e instanceof Error ? e.message : "" }));
				}
			}
			for (const list of pending.lists) {
				let listId: string | null = null;
				try {
					const json = await post("/api/inspiration/libraries", "POST", { name: list.name });
					listId = (json.library as { id?: string } | undefined)?.id ?? null;
					if (!listId) throw new Error(t("errorStatus", { status: 500 }));
					// Marked at once: a second press must not make the list again.
					await markLocalListSaved(list.id, listId);
					if (list.purpose) {
						await post(`/api/inspiration/libraries/${listId}`, "PATCH", { purpose: list.purpose }).catch(
							(e: unknown) => {
								failures.push(t("couldNotSaveOne", { name: list.name, error: e instanceof Error ? e.message : "" }));
							},
						);
					}
				} catch (e) {
					failures.push(t("couldNotSaveOne", { name: list.name, error: e instanceof Error ? e.message : "" }));
					continue;
				}
				for (const body of accountListItemBodies(list, (localId) => copied.get(localId) ?? null)) {
					await post(`/api/inspiration/libraries/${listId}/items`, "POST", body).catch((e: unknown) => {
						failures.push(t("couldNotSaveOne", { name: list.name, error: e instanceof Error ? e.message : "" }));
					});
				}
			}
		} finally {
			setError(failures.length ? failures.join(" ") : null);
			setBusy(false);
			onSaved();
		}
	};

	const what = [
		people ? t("people", { count: people }) : null,
		lists ? t("lists", { count: lists }) : null,
	]
		.filter(Boolean)
		.join(", ");

	return (
		<div
			data-local-research-handoff
			className="mx-5 mt-3 space-y-1.5 rounded-lg border border-amber-8/40 bg-amber-9/10 px-3 py-2"
		>
			<p className="text-11px text-text-primary">{t("savedOnDevice", { what })}</p>
			<div className="flex items-center gap-3">
				<button
					type="button"
					disabled={busy}
					onClick={() => void save()}
					className="rounded-md bg-primary px-2 py-1 text-11px font-semibold text-primary-foreground hover:bg-primary/80 disabled:opacity-50"
				>
					{busy ? t("saving") : t("saveToAccount")}
				</button>
				<button
					type="button"
					disabled={busy}
					onClick={() => setDismissed(true)}
					className="text-11px text-text-muted underline hover:no-underline"
				>
					{t("notNow")}
				</button>
			</div>
			{error ? <p className="text-10px text-red-11">{error}</p> : null}
		</div>
	);
}
