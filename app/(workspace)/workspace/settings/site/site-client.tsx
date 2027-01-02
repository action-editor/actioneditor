"use client";

import { useEffect, useState } from "react";
import { BUILT_RAIL_SECTIONS, DEFAULT_RAIL_SECTIONS, RAIL_SECTION_IDS, type RailSectionId } from "@/lib/rail/sections";
import { chatWidgetIdFrom } from "@/lib/support-chat/widget";
import { SITE_GPU_LANE, type SiteGpuChoice, siteGpuOffer } from "@/lib/site/site-gpu";
import { cloudRenderCanDraw, cloudRenderGrants } from "@/lib/desktop/plugin-permission-sets";
import { type CloudRenderPlugin, CLOUD_RENDER_PLUGINS_MAX } from "@/lib/site/plugin-cloud-render";
import { PLUGIN_DIRECTORY_PATH, type PluginDirectoryEntry, parsePluginDirectory } from "@/lib/site/plugin-directory";
import { aboutOriginTrialToken } from "@/lib/site/origin-trial";
import { SitePluginsReview } from "./site-plugins-review";

/**
 * The site owner's page: who may use
 * the site, what its backend runs, and its shared HighLevel location. Reads
 * and saves `/api/site/settings`. In English only, like the setup page.
 */

type Settings = {
	name: string | null;
	signups: "open" | "closed";
	guests: boolean;
	signInFromOtherSites: "none" | "listed" | "any";
	listedSites: string[];
	backend: boolean;
	backendLanes: string[] | null;
	siteGpuChoice: SiteGpuChoice;
	freeCloudCredits: boolean;
	sharedHighLevelLocationId: string | null;
	hostedPosting: boolean;
	hostedPostingUserId: string | null;
	huggingFaceOAuthClientId: string | null;
	pluginSubmissions: "off" | "members" | "anyone";
	pluginAllow: "directory" | "directory+actioneditor" | "any";
	pluginsInBrowser: boolean;
	pluginBrowserWebRtc: "allow" | "remove";
	pluginRenderAnywhere: boolean;
	pluginCloudRender: boolean;
	pluginCloudRenderPlugins: CloudRenderPlugin[];
	pluginAccountConfirm: "once" | "spend-post" | "every";
	hostEditor: boolean;
	localDevelopment: boolean;
	localDevelopmentKeyId: string | null;
	localDevelopmentDatabase: boolean;
	supportChat: "off" | "members" | "paid" | "team";
	supportChatInvite: boolean;
	supportChatLocationId: string | null;
	supportChatProviderId: string | null;
	supportChatDailyLimit: number;
	supportChatEmailAway: boolean;
	supportChatWidgetId: string | null;
	railSections: RailSectionId[] | null;
	address: string | null;
	forwardHosts: string[];
	originTrialTokens: string[];
	supportEmail: string | null;
	newsletter: Newsletter | null;
};

type Newsletter = {
	url?: string;
	beehiivPublicationId?: string;
	welcomeAutomationId?: string;
	unpaidAutomationId?: string;
	graceAutomationId?: string;
	failedBillingAutomationId?: string;
	purchaseAutomationId?: string;
};

const NEWSLETTER_FIELDS: { key: keyof Newsletter; label: string; placeholder: string }[] = [
	{ key: "url", label: "Sign-up page", placeholder: "https://list.example.com" },
	{ key: "beehiivPublicationId", label: "BeeHiiv publication id", placeholder: "pub_…" },
	{ key: "welcomeAutomationId", label: "Welcome automation (HighLevel referrals)", placeholder: "aut_…" },
	{ key: "unpaidAutomationId", label: "Unpaid reminder automation", placeholder: "aut_…" },
	{ key: "graceAutomationId", label: "Grace reminder automation", placeholder: "aut_…" },
	{ key: "failedBillingAutomationId", label: "Failed billing automation", placeholder: "aut_…" },
	{ key: "purchaseAutomationId", label: "Thank-you for a purchase (Access has its email)", placeholder: "aut_…" },
];

/** The tokens in the field, each once. */
const pastedTokens = (text: string) => [...new Set(text.split(/[\s,]+/).filter(Boolean))];

type Loaded = { settings: Settings; lanes: string[]; sharedLocationFromEnv: boolean; cloudOnSale?: boolean };

const SITE_GPU_NOW: Record<"everyone" | "entitled" | "nobody", string> = {
	everyone: "Now: everyone sees Cloud GPU; Free accounts spend their cloud credits, and once those are gone see what unlocks it.",
	entitled: "Now: only accounts whose plan includes cloud processing see Cloud GPU.",
	nobody: "Now: nobody sees Cloud GPU. AI images and video run on people's own computer, GPU machine or Hugging Face.",
};

const RAIL_SECTION_LABELS: Record<RailSectionId, string> = {
	training: "Training",
	community: "Community",
	pipelines: "Pipelines",
	livestream: "Livestream",
};

const LANE_LABELS: Record<string, string> = {
	transcribe: "Transcription",
	vision_llm: "Describing video and images",
	vision_index: "Video search index",
	speakers: "Who is talking",
	compare: "Comparing media",
	comfy: "Image and video generation (ComfyUI)",
	blender: "3D (Blender)",
	language: "Writing and translation",
	render: "Video export",
	editor: "Editor in the cloud",
	server: "Other server work",
};

export function SiteSettingsClient() {
	const [loaded, setLoaded] = useState<Loaded | null>(null);
	const [draft, setDraft] = useState<Settings | null>(null);
	const [listed, setListed] = useState("");
	const [forwarded, setForwarded] = useState("");
	const [trialTokens, setTrialTokens] = useState("");
	const [status, setStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
	const [saving, setSaving] = useState(false);
	const [devKey, setDevKey] = useState<{ key: string; expiresAt: string } | null>(null);
	const [devKeyBusy, setDevKeyBusy] = useState(false);
	const [devKeyError, setDevKeyError] = useState<string | null>(null);
	// This site's own plugin directory: what can be approved for cloud render. Null until read; an error says so.
	const [directory, setDirectory] = useState<PluginDirectoryEntry[] | null>(null);
	const [directoryError, setDirectoryError] = useState<string | null>(null);

	async function createDevKey() {
		setDevKeyBusy(true);
		setDevKeyError(null);
		const res = await fetch("/api/site/dev-key", { method: "POST", credentials: "same-origin" });
		const data = (await res.json().catch(() => ({}))) as { key?: string; expiresAt?: string; error?: string };
		if (res.ok && data.key && data.expiresAt) setDevKey({ key: data.key, expiresAt: data.expiresAt });
		else setDevKeyError(data.error ?? `Could not create a key (${res.status}).`);
		setDevKeyBusy(false);
	}

	async function endDevKey() {
		setDevKeyBusy(true);
		setDevKeyError(null);
		const res = await fetch("/api/site/dev-key", { method: "DELETE", credentials: "same-origin" });
		if (res.ok) {
			setDevKey(null);
			setLoaded((l) => (l ? { ...l, settings: { ...l.settings, localDevelopmentKeyId: null } } : l));
		} else {
			const data = (await res.json().catch(() => ({}))) as { error?: string };
			setDevKeyError(data.error ?? `Could not end the key (${res.status}).`);
		}
		setDevKeyBusy(false);
	}

	useEffect(() => {
		void (async () => {
			const res = await fetch("/api/site/settings", { credentials: "same-origin" });
			const data = (await res.json().catch(() => ({}))) as Partial<Loaded> & { error?: string };
			if (!res.ok || !data.settings || !data.lanes) {
				setStatus({ kind: "error", text: data.error ?? `Could not load the settings (${res.status}).` });
				return;
			}
			setLoaded(data as Loaded);
			setDraft(data.settings);
			setListed(data.settings.listedSites.join("\n"));
			setForwarded((data.settings.forwardHosts ?? []).join("\n"));
			setTrialTokens((data.settings.originTrialTokens ?? []).join("\n"));
		})();
		void (async () => {
			try {
				const res = await fetch(PLUGIN_DIRECTORY_PATH, { credentials: "omit", cache: "no-store" });
				const parsed = res.ok ? parsePluginDirectory(await res.text(), window.location.origin) : null;
				if (parsed?.ok) setDirectory(parsed.directory.plugins);
				else setDirectoryError("This site's plugin directory could not be read.");
			} catch {
				setDirectoryError("This site's plugin directory could not be read.");
			}
		})();
	}, []);

	if (!loaded || !draft) {
		return (
			<div className="flex flex-col gap-4 p-6 max-w-3xl">
				<h2 className="text-6 font-bold text-gray-12">Site</h2>
				<p className="text-3 text-gray-11">{status?.text ?? "Loading…"}</p>
			</div>
		);
	}

	const set = <K extends keyof Settings>(key: K, value: Settings[K]) => setDraft({ ...draft, [key]: value });
	const lanesOn = draft.backendLanes ?? loaded.lanes;
	const toggleLane = (lane: string, on: boolean) => {
		const next = on ? [...new Set([...lanesOn, lane])] : lanesOn.filter((l) => l !== lane);
		set("backendLanes", next.length === loaded.lanes.length ? null : next);
	};

	// The rail: every section in the order shown, the ones that are on first.
	const railOn = draft.railSections ?? [...DEFAULT_RAIL_SECTIONS];
	const railRows: RailSectionId[] = [...railOn, ...RAIL_SECTION_IDS.filter((id) => !railOn.includes(id))];
	const setRail = (rows: RailSectionId[], on: RailSectionId[]) => {
		const next = rows.filter((id) => on.includes(id));
		const isDefault = next.length === DEFAULT_RAIL_SECTIONS.length && next.every((id, i) => id === DEFAULT_RAIL_SECTIONS[i]);
		set("railSections", isDefault ? null : next);
	};
	const moveRail = (index: number, by: -1 | 1) => {
		const rows = [...railRows];
		const to = index + by;
		if (to < 0 || to >= rows.length) return;
		[rows[index], rows[to]] = [rows[to], rows[index]];
		setRail(rows, railOn);
	};

	// Plugins approved for cloud render: each one version of a plugin of this site's directory.
	const cloudApproved = draft.pluginCloudRenderPlugins ?? [];
	const approveForCloud = (entry: PluginDirectoryEntry) =>
		set("pluginCloudRenderPlugins", [...cloudApproved.filter((p) => p.id !== entry.id), { id: entry.id, version: entry.version, sha256: entry.sha256 }]);
	const removeFromCloud = (id: string) =>
		set(
			"pluginCloudRenderPlugins",
			cloudApproved.filter((p) => p.id !== id),
		);
	// Only a plugin that draws clips has anything to do in a cloud render.
	const cloudCandidates = (directory ?? []).filter((entry) => cloudRenderCanDraw(entry.permissions));
	const cloudGone = cloudApproved.filter((p) => directory !== null && !cloudCandidates.some((entry) => entry.id === p.id));

	async function save() {
		if (!draft) return;
		setSaving(true);
		setStatus(null);
		// The key's id is the key route's to set; switching local development off ends the key.
		const { localDevelopmentKeyId: _keyId, ...rest } = draft;
		const body: Record<string, unknown> = {
			...rest,
			listedSites: listed
				.split(/[\s,]+/)
				.map((s) => s.trim())
				.filter(Boolean),
			forwardHosts: forwarded
				.split(/[\s,]+/)
				.map((s) => s.trim())
				.filter(Boolean),
			originTrialTokens: pastedTokens(trialTokens),
		};
		// The settings of the search store and of paid workflow runs are set in /admin tabs of their own: sending the copies read when this tab opened would undo a change made there.
		for (const name of ["storeHosting", "storeHostingRates", "storeBilling", "storeUserRates", "storeCreditMicros"]) delete body[name];
		for (const name of ["workflowPaid", "workflowPaidMeter", "workflowPaidMeters", "workflowPaidPrices", "workflowPaidRunMicros", "workflowPaidRunMeter", "workflowPaidAiSteps", "workflowPaidWays", "workflowPaidAccounts", "workflowPaidUnpaidMicros"]) delete body[name];
		if (!draft.localDevelopment) body.localDevelopmentKeyId = null;
		if (!draft.localDevelopment) body.localDevelopmentDatabase = false;
		const res = await fetch("/api/site/settings", {
			method: "PUT",
			credentials: "same-origin",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(body),
		});
		const data = (await res.json().catch(() => ({}))) as { settings?: Settings; error?: string };
		setSaving(false);
		if (!res.ok || !data.settings) {
			setStatus({ kind: "error", text: data.error ?? `Not saved (${res.status}).` });
			return;
		}
		const saved = data.settings;
		setDraft(saved);
		setLoaded((l) => (l ? { ...l, settings: saved } : l));
		if (!saved.localDevelopment) setDevKey(null);
		setListed(saved.listedSites.join("\n"));
		setForwarded((saved.forwardHosts ?? []).join("\n"));
		setTrialTokens((saved.originTrialTokens ?? []).join("\n"));
		setStatus({ kind: "ok", text: "Saved. Every server of this site uses it within 30 seconds." });
	}

	const box = "flex flex-col gap-3 rounded-lg border border-gray-6 p-4";
	const label = "flex items-center gap-2 text-3 text-gray-12";
	const hint = "text-2 text-gray-11";

	return (
		<div className="flex flex-col gap-5 p-6 max-w-3xl">
			<div className="flex flex-col gap-1">
				<h2 className="text-6 font-bold text-gray-12">Site</h2>
				<p className={hint}>
					How this site works for the people who use it. Keys for payments, email and other services are on the Payments &amp; email tab of /admin.
				</p>
			</div>

			<section className={box}>
				<h3 className="text-4 font-semibold text-gray-12">Name</h3>
				<input
					className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3"
					value={draft.name ?? ""}
					placeholder="The app's name"
					maxLength={80}
					onChange={(e) => set("name", e.target.value || null)}
				/>
				<p className={hint}>Shown to people signing in from other sites, and on files kept in this site's storage.</p>
			</section>

			<section className={box}>
				<h3 className="text-4 font-semibold text-gray-12">Address</h3>
				<label className="flex flex-col gap-1 text-3 text-gray-12">
					This site's public address
					<input
						className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3"
						value={draft.address ?? ""}
						placeholder="https://www.example.com"
						onChange={(e) => set("address", e.target.value || null)}
					/>
				</label>
				<p className={hint}>
					Used in links that leave the app: emails, share links, callbacks. PUBLIC_APP_URL comes first where it is set. With neither, a link uses the
					address the site was opened on, and on a server of your own (not AI Studio) sign-in emails carry a code and no link.
				</p>
				<label className="flex flex-col gap-1 text-3 text-gray-12">
					Other domains that forward here
					<textarea
						className="min-h-16 rounded border border-gray-7 bg-gray-1 px-2 py-1 font-mono text-2"
						value={forwarded}
						placeholder={"old-name.example\nwww.old-name.example"}
						onChange={(e) => setForwarded(e.target.value)}
					/>
				</label>
				<p className={hint}>
					One per line. Pages opened on these domains go to the same page on the address above (it must be filled in). Their /api, worker and embed
					addresses keep answering in place, so callbacks registered on an old domain still work.
				</p>
				<label className="flex flex-col gap-1 text-3 text-gray-12">
					Support email
					<input
						className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3"
						type="email"
						value={draft.supportEmail ?? ""}
						placeholder="support@example.com"
						onChange={(e) => set("supportEmail", e.target.value || null)}
					/>
				</label>
				<p className={hint}>Shown where the site tells people who to write to. Empty: no address is shown.</p>
			</section>

			<section className={box}>
				<h3 className="text-4 font-semibold text-gray-12">Chrome trials</h3>
				<label className="flex flex-col gap-1 text-3 text-gray-12">
					Tokens of the trials this site is registered for
					<textarea
						className="min-h-16 break-all rounded border border-gray-7 bg-gray-1 px-2 py-1 font-mono text-2"
						value={trialTokens}
						spellCheck={false}
						onChange={(e) => setTrialTokens(e.target.value)}
					/>
				</label>
				{pastedTokens(trialTokens).map((token) => {
					const { text, works } = aboutOriginTrialToken(token, [draft.address, window.location.origin].filter((a) => a !== null));
					return (
						<p key={token} className={works ? "text-2 text-gray-12" : "text-2 text-red-11"}>
							{text}
						</p>
					);
				})}
				<p className={hint}>
					One per line. Chrome switches on what it is still trying out for the visitors of a site that sends its token. With WebMCP, an AI in Chrome finds the
					editor's tools by itself; the editor still asks the person before the first step. Register this site's address at{" "}
					<a className="underline" href="https://developer.chrome.com/origintrials/" target="_blank" rel="noreferrer">
						developer.chrome.com/origintrials
					</a>{" "}
					and copy the token from there. It is no secret, works on this site alone and ends with the trial.
				</p>
			</section>

			<section className={box}>
				<h3 className="text-4 font-semibold text-gray-12">Newsletter</h3>
				<p className={hint}>
					The site's BeeHiiv newsletter. The API key is on the Payments &amp; email tab of /admin; nothing is sent to BeeHiiv without a publication id here.
				</p>
				{NEWSLETTER_FIELDS.map((field) => (
					<label key={field.key} className="flex flex-col gap-1 text-3 text-gray-12">
						{field.label}
						<input
							className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3"
							value={draft.newsletter?.[field.key] ?? ""}
							placeholder={field.placeholder}
							onChange={(e) => {
								const next: Newsletter = { ...(draft.newsletter ?? {}) };
								if (e.target.value.trim()) next[field.key] = e.target.value.trim();
								else delete next[field.key];
								set("newsletter", Object.keys(next).length ? next : null);
							}}
						/>
					</label>
				))}
			</section>

			<section className={box} data-tutorial="site-access">
				<h3 className="text-4 font-semibold text-gray-12">Who can use this site</h3>
				<label className={label}>
					<input type="checkbox" checked={draft.signups === "open"} onChange={(e) => set("signups", e.target.checked ? "open" : "closed")} />
					Anyone can make an account
				</label>
				<p className={hint}>
					Off: only people who already have an account here (including team seats) and this site's owners can sign in.
				</p>
				<label className={label}>
					<input type="checkbox" checked={draft.guests} onChange={(e) => set("guests", e.target.checked)} />
					People without an account can use the editor as guests
				</label>
				<label className="flex flex-col gap-1 text-3 text-gray-12">
					People signed in from other sites can use this site's backend
					<select
						className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3"
						value={draft.signInFromOtherSites}
						onChange={(e) => set("signInFromOtherSites", e.target.value as Settings["signInFromOtherSites"])}
					>
						<option value="none">No</option>
						<option value="listed">Only from the sites listed below</option>
						<option value="any">From any site</option>
					</select>
				</label>
				{draft.signInFromOtherSites === "listed" ? (
					<textarea
						className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3 font-mono"
						rows={3}
						placeholder={"example.com\nother-editor.com"}
						value={listed}
						onChange={(e) => setListed(e.target.value)}
					/>
				) : null}
				<p className={hint}>Signing in to several sites at once is still being built; this choice applies once it is.</p>
			</section>

			<section className={box}>
				<h3 className="text-4 font-semibold text-gray-12">Editor rail</h3>
				<p className={hint}>
					The sections down the left of the editor, in this order. One is open at a time; people fold and unfold them.
				</p>
				<ul className="flex flex-col gap-1">
					{railRows.map((id, i) => (
						<li key={id} className="flex items-center gap-2">
							<label className={`${label} flex-1`}>
								<input
									type="checkbox"
									checked={railOn.includes(id)}
									onChange={(e) =>
										setRail(railRows, e.target.checked ? [...railOn, id] : railOn.filter((x) => x !== id))
									}
								/>
								{RAIL_SECTION_LABELS[id]}
								{BUILT_RAIL_SECTIONS.has(id) ? null : <span className={hint}>(coming soon: shows once it is built)</span>}
							</label>
							<button
								type="button"
								className="rounded border border-gray-7 px-2 text-3 disabled:opacity-40"
								disabled={i === 0}
								aria-label={`Move ${RAIL_SECTION_LABELS[id]} up`}
								onClick={() => moveRail(i, -1)}
							>
								↑
							</button>
							<button
								type="button"
								className="rounded border border-gray-7 px-2 text-3 disabled:opacity-40"
								disabled={i === railRows.length - 1}
								aria-label={`Move ${RAIL_SECTION_LABELS[id]} down`}
								onClick={() => moveRail(i, 1)}
							>
								↓
							</button>
						</li>
					))}
				</ul>
			</section>

			<section className={box} data-tutorial="site-access">
				<h3 className="text-4 font-semibold text-gray-12">Backend</h3>
				<label className={label}>
					<input type="checkbox" checked={draft.backend} onChange={(e) => set("backend", e.target.checked)} />
					This site runs work on its own machines
				</label>
				<p className={hint}>
					Off: people run everything in their browser, on their own computer with the desktop app, or on machines they connect. This
					site still keeps their accounts and files.
				</p>
				{draft.backend ? (
					<div className="grid grid-cols-1 gap-1 sm:grid-cols-2">
						{loaded.lanes.map((lane) => (
							<label key={lane} className={label}>
								<input type="checkbox" checked={lanesOn.includes(lane)} onChange={(e) => toggleLane(lane, e.target.checked)} />
								{LANE_LABELS[lane] ?? lane}
							</label>
						))}
					</div>
				) : null}
				<label className={label}>
					<input
						type="checkbox"
						checked={draft.freeCloudCredits}
						onChange={(e) => set("freeCloudCredits", e.target.checked)}
						data-testid="free-cloud-credits"
					/>
					Free accounts get monthly cloud credits
				</label>
				<p className={hint}>
					Each month a Free account can start a few tasks on this site's machines (transcription, vision, AI images and video).
					Off: only accounts whose plan includes cloud processing run work here.
				</p>
				<label className={label}>
					Cloud GPU as a place to run AI images and video
					<select
						className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3"
						value={draft.siteGpuChoice}
						onChange={(e) => set("siteGpuChoice", e.target.value as SiteGpuChoice)}
						data-testid="site-gpu-choice"
					>
						<option value="auto">Automatic</option>
						<option value="hide">Hide for everyone</option>
					</select>
				</label>
				<p className={hint}>
					Where people pick where work runs (Run on, Settings → AI Models, and AI agents' runOn). Automatic shows it wherever
					someone could run it here: only while the backend runs image and video generation, then to everyone while a plan with
					cloud processing is on sale or Free accounts get cloud credits, and otherwise only to accounts whose plan has it. The
					same rule decides Cloud beside Transcribe. Hide it when people bring their own Hugging Face, Modal or GPU machine.{" "}
					{
						SITE_GPU_NOW[
							siteGpuOffer(draft.siteGpuChoice, {
								serves: draft.backend && lanesOn.includes(SITE_GPU_LANE),
								sold: Boolean(loaded.cloudOnSale),
								credits: draft.freeCloudCredits,
							})
						]
					}
				</p>
			</section>

			<section className={box}>
				<h3 className="text-4 font-semibold text-gray-12">Shared HighLevel location</h3>
				<input
					className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3 font-mono disabled:opacity-60"
					value={draft.sharedHighLevelLocationId ?? ""}
					placeholder="None"
					disabled={loaded.sharedLocationFromEnv}
					onChange={(e) => set("sharedHighLevelLocationId", e.target.value.trim() || null)}
				/>
				<p className={hint}>
					{loaded.sharedLocationFromEnv
						? "Set by the GHL_SHARED_LOCATION_ID variable, which wins over this field."
						: "A HighLevel location of yours, connected to this site's HighLevel app, that holds My Files and social accounts for people without a HighLevel of their own. Empty: this site keeps no files of its own, so people's uploads and exports are saved only to a folder they choose in their own storage (Settings → Storage connections), and posting needs the person's own HighLevel or posting service."}
				</p>
				<label className={label}>
					<input
						type="checkbox"
						checked={draft.hostedPosting}
						disabled={!draft.sharedHighLevelLocationId && !loaded.sharedLocationFromEnv}
						onChange={(e) => set("hostedPosting", e.target.checked)}
					/>
					Let people connect social accounts on this location and post through it
				</label>
				<p className={hint}>
					Off: people post through their own Upload-Post key or their own HighLevel (Settings → Keys). Accounts already
					connected here stay listed, and posts scheduled earlier can still be taken back.
				</p>
				{draft.hostedPosting ? (
					<>
						<input
							className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3 font-mono"
							value={draft.hostedPostingUserId ?? ""}
							placeholder="Built-in user"
							aria-label="HighLevel user posts are made as"
							onChange={(e) => set("hostedPostingUserId", e.target.value.trim() || null)}
						/>
						<p className={hint}>
							The HighLevel user posts are made as, for example <code>yUCHjdHOW3xf8KJVII2D</code> (HighLevel → Settings →
							My Staff → the user → its id in the page address). Empty: the built-in one.
						</p>
					</>
				) : null}
			</section>

			<section className={box}>
				<h3 className="text-4 font-semibold text-gray-12">Ask our team</h3>
				<p className={hint}>
					When the AI Director cannot answer, people can send the question to you. It arrives in your HighLevel Conversations inbox on
					their contact, and your reply shows in the Director (and by email if they have left). Needs this site's HighLevel app on the
					location below, installed with the conversations permissions.
				</p>
				<label className="flex flex-col gap-1 text-3 text-gray-12">
					Who can ask
					<select
						className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3"
						value={draft.supportChat}
						onChange={(e) => set("supportChat", e.target.value as Settings["supportChat"])}
					>
						<option value="off">Nobody (off)</option>
						<option value="members">Anyone with an account, free plans included</option>
						<option value="paid">People on a paid plan</option>
						<option value="team">People on a Team plan</option>
					</select>
				</label>
				<p className={hint}>
					Guests never send anything to this site: with "Anyone with an account" they are asked to sign up first. Team members count
					as the plan their team holds.
				</p>
				<label className={label}>
					<input
						type="checkbox"
						checked={draft.supportChatInvite}
						disabled={draft.supportChat === "off"}
						onChange={(e) => set("supportChatInvite", e.target.checked)}
					/>
					Show people who cannot ask yet how to (sign up, or upgrade)
				</label>
				<p className={hint}>Off: the button and the Help view are hidden from them.</p>
				{draft.supportChat !== "off" ? (
					<>
						<label className="flex flex-col gap-1 text-3 text-gray-12">
							HighLevel location that receives the questions
							<input
								className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3 font-mono"
								value={draft.supportChatLocationId ?? ""}
								placeholder="The shared location"
								onChange={(e) => set("supportChatLocationId", e.target.value.trim() || null)}
							/>
						</label>
						<label className="flex flex-col gap-1 text-3 text-gray-12">
							Conversation provider id (optional)
							<input
								className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3 font-mono"
								value={draft.supportChatProviderId ?? ""}
								placeholder="None: added as live chat"
								onChange={(e) => set("supportChatProviderId", e.target.value.trim() || null)}
							/>
						</label>
						<p className={hint}>
							From the HighLevel developer portal → this site's app → Conversation providers. Its delivery URL is this site's
							address followed by /api/highlevel-chat/webhook.
						</p>
						<label className={label}>
							<input
								type="checkbox"
								checked={draft.supportChatDailyLimit === 0}
								onChange={(e) => set("supportChatDailyLimit", e.target.checked ? 0 : 10)}
							/>
							Unlimited questions per person
						</label>
						{draft.supportChatDailyLimit > 0 ? (
							<label className="flex flex-col gap-1 text-3 text-gray-12">
								Questions one person can send a day
								<input
									type="number"
									min={1}
									max={100}
									className="w-24 rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3"
									value={draft.supportChatDailyLimit}
									onChange={(e) => set("supportChatDailyLimit", Math.min(100, Math.max(1, Math.round(Number(e.target.value) || 1))))}
								/>
							</label>
						) : null}
						<label className={label}>
							<input
								type="checkbox"
								checked={draft.supportChatEmailAway}
								onChange={(e) => set("supportChatEmailAway", e.target.checked)}
							/>
							Email a reply to the person when their editor has been closed for 2 minutes
						</label>
						<p className={hint}>
							Off: replies wait in the AI Director's Help view until they open it. Replies your team sends by SMS or email reach them
							either way.
						</p>
					</>
				) : null}
				<label className="flex flex-col gap-1 text-3 text-gray-12">
					HighLevel chat widget on the landing page (optional)
					<input
						className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3 font-mono"
						value={draft.supportChatWidgetId ?? ""}
						placeholder="Off"
						aria-describedby="support-chat-widget-hint"
						onChange={(e) => set("supportChatWidgetId", chatWidgetIdFrom(e.target.value) ?? (e.target.value.trim() || null))}
					/>
				</label>
				{draft.supportChatWidgetId && !chatWidgetIdFrom(draft.supportChatWidgetId) ? (
					<p className="text-3 text-red-11" role="alert">
						That is not a widget id. Paste the id, or the whole code from HighLevel.
					</p>
				) : null}
				<p className={hint} id="support-chat-widget-hint">
					For people without an account: HighLevel's own chat bubble on the landing page, while the page is open (never in the editor).
					Their messages go to your HighLevel inbox by HighLevel, not through this site. In HighLevel: Sites → Chat Widget → the widget
					→ Get Code; paste the code or its widget id here.
				</p>
			</section>

			<section className={box}>
				<h3 className="text-4 font-semibold text-gray-12">Hugging Face sign-in</h3>
				<input
					className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3 font-mono"
					value={draft.huggingFaceOAuthClientId ?? ""}
					placeholder="None"
					onChange={(e) => set("huggingFaceOAuthClientId", e.target.value.trim() || null)}
				/>
				<p className={hint}>
					The client id of this site's own OAuth app (huggingface.co → Settings → Connected apps → Developer
					applications, public app, no secret). Its redirect URL is this site's address followed by
					/oauth/hf-callback.html, and its scopes are openid, profile, inference-api, jobs and contribute-repos (asked for only when someone runs work on their own Space). Empty: people
					connect Hugging Face by pasting a token. The HF_OAUTH_CLIENT_ID variable wins over this field.
				</p>
			</section>

			<section className={box}>
				<h3 className="text-4 font-semibold text-gray-12">Other apps</h3>
				<label className={label}>
					<input type="checkbox" checked={draft.hostEditor} onChange={(e) => set("hostEditor", e.target.checked)} />
					Let other apps open this site's editor
				</label>
				<p className={hint}>
					Apps such as the Action Editor plugin for WordPress open the editor at /host/editor for their own users, once a site
					owner connects the app to an account here. Off: those pages are not found, and connected apps cannot open the editor.
				</p>
			</section>

			<section className={box}>
				<h3 className="text-4 font-semibold text-gray-12">Local development</h3>
				<label className={label}>
					<input type="checkbox" checked={draft.localDevelopment} onChange={(e) => set("localDevelopment", e.target.checked)} />
					Let my own computer run the app against this site
				</label>
				<p className={hint}>
					For changing the app's code: a copy of the app on your computer reads and writes this site's data through this site,
					so you never need the database key. Off: no key works. Save, then create a key and put it in your copy's .env.local
					as AE_DEV_SITE_KEY, next to AE_DEV_SITE with this site's address. A key is as powerful as the database key: keep it
					to yourself. It works for 14 days, and creating a new one ends the old one.
				</p>
				<label className={label}>
					<input
						type="checkbox"
						checked={draft.localDevelopment && draft.localDevelopmentDatabase}
						disabled={!draft.localDevelopment}
						onChange={(e) => set("localDevelopmentDatabase", e.target.checked)}
					/>
					Let that key update the database
				</label>
				<p className={hint}>
					For changing the database: pnpm db:push on your computer runs the migrations this site has not run, the way the
					Database page here does. Leave it off unless you are doing that: an update run this way reaches the live database
					before the code that expects it is published.
				</p>
				{loaded?.settings.localDevelopment && (
					<div className="flex flex-col gap-2">
						<div className="flex flex-wrap items-center gap-2">
							<button type="button" className="rounded border border-gray-7 px-3 py-1 text-3 text-gray-12" disabled={devKeyBusy} onClick={() => void createDevKey()}>
								{loaded.settings.localDevelopmentKeyId || devKey ? "Create a new key" : "Create a key"}
							</button>
							{(loaded.settings.localDevelopmentKeyId || devKey) && (
								<button type="button" className="rounded border border-gray-7 px-3 py-1 text-3 text-gray-12" disabled={devKeyBusy} onClick={() => void endDevKey()}>
									End the current key
								</button>
							)}
						</div>
						{devKey && (
							<label className="flex flex-col gap-1 text-3 text-gray-12">
								Your key, shown once (works until {new Date(devKey.expiresAt).toLocaleDateString()})
								<input className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3 font-mono" readOnly value={devKey.key} onFocus={(e) => e.target.select()} />
							</label>
						)}
						{devKeyError && <p role="alert" className="text-3 text-red-11">{devKeyError}</p>}
					</div>
				)}
			</section>

			<section className={box}>
				<h3 className="text-4 font-semibold text-gray-12">Plugins</h3>
				<label className="flex flex-col gap-1 text-3 text-gray-12">
					Who can send plugins to this site's directory
					<select
						className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3"
						value={draft.pluginSubmissions}
						onChange={(e) => set("pluginSubmissions", e.target.value as Settings["pluginSubmissions"])}
					>
						<option value="off">Only you</option>
						<option value="members">People with an account here</option>
						<option value="anyone">Anyone</option>
					</select>
				</label>
				<p className={hint}>
					What others send waits below for your review; what you send is listed at once. The form is at /plugins/submit, and the
					directory at /plugins.
				</p>
				<label className="flex flex-col gap-1 text-3 text-gray-12">
					Plugins that may run with this site's work
					<select
						className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3"
						value={draft.pluginAllow}
						onChange={(e) => set("pluginAllow", e.target.value as Settings["pluginAllow"])}
					>
						<option value="directory">Only this site's directory</option>
						<option value="directory+actioneditor">This site's directory and Action Editor's</option>
						<option value="any">Any plugin the person added</option>
					</select>
				</label>
				<p className={hint}>
					While someone uses this site, the desktop app and the web editor keep other plugins installed but switched off, marked
					"Not allowed". A developer folder someone loads on purpose always runs.
				</p>
				<label className={label}>
					<input type="checkbox" checked={draft.pluginsInBrowser} onChange={(e) => set("pluginsInBrowser", e.target.checked)} />
					Plugins in this site's web editor
				</label>
				<p className={hint}>
					People can add plugins in the editor's Settings → Plugins, from this site's directory or from a file. They are kept in that
					browser and run without internet access or keys; plugins that need those still need the desktop app.
				</p>
				<label className="flex flex-col gap-1 text-3 text-gray-12">
					WebRTC in web editor plugins
					<select
						className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3"
						value={draft.pluginBrowserWebRtc}
						onChange={(e) => set("pluginBrowserWebRtc", e.target.value as Settings["pluginBrowserWebRtc"])}
					>
						<option value="allow">Leave it in</option>
						<option value="remove">Take it out of plugin pages</option>
					</select>
				</label>
				<p className={hint}>
					Browsers cannot yet block WebRTC for a page, so a plugin in the web editor could use it to reach the internet. Taking it out
					makes that much harder but not impossible. For plugins you have reviewed only, choose "Only this site's directory" above.
				</p>
				<label className={label}>
					<input type="checkbox" checked={draft.pluginRenderAnywhere} onChange={(e) => set("pluginRenderAnywhere", e.target.checked)} />
					Require every clip to render anywhere
				</label>
				<p className={hint}>
					{draft.pluginRenderAnywhere
						? "Warning: plugins cannot draw clips on this site, except the ones you approve for cloud render below. Clips another plugin drew before become locked boxes, an export that contains one is refused, saving such a template is answered with a warning, and a template pack that contains one is not accepted. Clip kinds built into the editor are not affected."
						: "Warning: while this is off, a template that contains a plugin's clip renders only where that plugin is running: on a person's computer, or on this site's cloud render machines for a plugin you approve below. Never on ShotStack. Switch it on and only plugins approved for cloud render can draw clips on this site: clips other plugins drew before become locked boxes, and an export that contains one is refused. Clip kinds built into the editor are not affected either way."}
				</p>
				<label className={label}>
					<input type="checkbox" checked={draft.pluginCloudRender === true} onChange={(e) => set("pluginCloudRender", e.target.checked)} />
					Run approved plugins on this site's cloud render machines
				</label>
				<p className={hint}>
					Warning: with this on, the code of each plugin you approve below runs on this site's cloud render machines whenever a template
					that uses its clips is rendered in the cloud. Approve only plugins you trust and have reviewed. Each approval is for one version
					of one plugin, fixed by its file: a new version does not run until you approve it here. There a plugin can only draw its own
					clips and add the looks, animations, transitions and fonts in its plugin.json; it gets no account, network, storage, AI, tool
					server or interface permission, whatever it asks for. ShotStack never runs plugins. With "Require every clip to render
					anywhere" on, an approved plugin still draws clips on this site, because its clips render on your cloud machines too.
				</p>
				{draft.pluginCloudRender ? (
					<div className="flex flex-col gap-2">
						{directoryError ? <p role="alert" className="text-3 text-red-11">{directoryError}</p> : null}
						{directory === null && !directoryError ? <p className={hint}>Reading this site's plugin directory…</p> : null}
						{directory !== null && cloudCandidates.length === 0 ? (
							<p className={hint}>No plugin in this site's directory draws clips. Plugins are listed at /plugins once you approve them below.</p>
						) : null}
						{cloudCandidates.map((entry) => {
							const approved = cloudApproved.find((p) => p.id === entry.id);
							const current = approved?.version === entry.version && approved.sha256 === entry.sha256;
							const dropped = entry.permissions.filter((p) => !(cloudRenderGrants(entry.permissions) as string[]).includes(p));
							return (
								<div key={entry.id} className="flex flex-wrap items-center justify-between gap-2 rounded border border-gray-6 px-3 py-2">
									<div className="flex min-w-0 flex-col">
										<span className="text-3 text-gray-12">
											{entry.name} <span className="text-gray-11">{entry.version}</span>
										</span>
										<span className="text-2 text-gray-11">
											{entry.id} · by {entry.author || "unknown"} · file {entry.sha256.slice(0, 12)}…
										</span>
										<span className="text-2 text-gray-11">
											In a cloud render it gets: {cloudRenderGrants(entry.permissions).join(", ")}.
											{dropped.length > 0 ? ` Not given there: ${dropped.join(", ")}.` : ""}
										</span>
										{approved && !current ? (
											<span className="text-2 text-red-11">
												You approved version {approved.version}. The directory now has {entry.version}, which does not run in the cloud until you
												approve it.
											</span>
										) : null}
									</div>
									<div className="flex gap-2">
										{!current ? (
											<button
												type="button"
												className="rounded border border-gray-7 px-3 py-1 text-3 text-gray-12 disabled:opacity-60"
												disabled={!approved && cloudApproved.length >= CLOUD_RENDER_PLUGINS_MAX}
												onClick={() => approveForCloud(entry)}
											>
												{approved ? `Approve ${entry.version}` : "Approve for cloud render"}
											</button>
										) : (
											<span className="self-center text-3 text-green-11">Approved</span>
										)}
										{approved ? (
											<button type="button" className="rounded border border-gray-7 px-3 py-1 text-3 text-gray-12" onClick={() => removeFromCloud(entry.id)}>
												Remove
											</button>
										) : null}
									</div>
								</div>
							);
						})}
						{cloudGone.map((p) => (
							<div key={p.id} className="flex flex-wrap items-center justify-between gap-2 rounded border border-gray-6 px-3 py-2">
								<span className="text-3 text-gray-11">
									{p.id} {p.version}: approved, but no longer in this site's directory, so it cannot be fetched and does not run.
								</span>
								<button type="button" className="rounded border border-gray-7 px-3 py-1 text-3 text-gray-12" onClick={() => removeFromCloud(p.id)}>
									Remove
								</button>
							</div>
						))}
						<p className={hint}>Approvals take effect when you press Save. Cloud machines pick up a change within about ten minutes.</p>
					</div>
				) : cloudApproved.length > 0 ? (
					<p className={hint}>
						{cloudApproved.length} approved plugin{cloudApproved.length === 1 ? "" : "s"} kept for when this is switched on again; none runs in the cloud
						while it is off.
					</p>
				) : null}
				<p className={hint}>
					Plugins may hide or replace built-in parts of the editor when a person approves it; switching the plugin off restores them.
				</p>
				<label className="flex flex-col gap-1 text-3 text-gray-12">
					Plugins and people's accounts
					<select
						className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-3"
						value={draft.pluginAccountConfirm}
						onChange={(e) => set("pluginAccountConfirm", e.target.value as Settings["pluginAccountConfirm"])}
					>
						<option value="once">Ask once, when a plugin is switched on</option>
						<option value="spend-post">Also ask each time a plugin spends credits or posts</option>
						<option value="every">Ask each time a plugin uses an account</option>
					</select>
				</label>
				<p className={hint}>
					A plugin can ask to read and save a signed-in person's files, spend their cloud credits and post to their social accounts. The
					person always approves those when switching it on; this chooses whether they also confirm each time. Spending and posting cannot
					be undone.
				</p>
			</section>

			<div className="flex items-center gap-3">
				<button
					type="button"
					className="rounded bg-gray-12 px-4 py-2 text-3 font-semibold text-gray-1 disabled:opacity-60"
					disabled={saving}
					onClick={() => void save()}
				>
					{saving ? "Saving…" : "Save"}
				</button>
				{status ? <p className={status.kind === "ok" ? "text-3 text-green-11" : "text-3 text-red-11"}>{status.text}</p> : null}
			</div>

			<SitePluginsReview />
		</div>
	);
}
