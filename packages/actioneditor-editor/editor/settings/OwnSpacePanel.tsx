import React, { useCallback, useEffect, useState } from "react";
import { Check, Copy, ExternalLink, Loader2, Server, Unlink } from "lucide-react";
import { useTranslations } from "use-intl";
import { getEditorHost } from "@/packages/editor-host";
import { Button, Input, Label } from "@actioneditor/ui";
import {
	EDITOR_SPACE_TO_DUPLICATE,
	forgetLinkedSpace,
	type LinkedSpace,
	linkedSpaces,
	newSpaceSetup,
	SPACES_CHANGED,
	type SpaceSetup,
	saveLinkedSpace,
	siteToSetByHand,
	spaceOrigin,
	trustedKeyLine,
	wakeSpace,
} from "@/lib/node-link/browser-spaces";
import { NODE_ID } from "@/lib/node-link/protocol";
import { PEER_WORK, type PeerWork, peerAwake } from "@/lib/node-link/router";
import { DesktopMachinePanel } from "./DesktopMachinePanel";

/**
 * Settings → My GPU → Your own Hugging Face Space, linked from this browser
 * with no account. The Space runs in direct
 * mode and trusts only this browser's key; exports this device cannot encode
 * go there (services/space-render.ts), and so do captions this device cannot
 * hear (services/peer-captions.ts), in the order set under AI Models → Where
 * work runs (settings/MachineRoutes.tsx). "Your machines" lists each linked
 * Space: awake or asleep, and how long its jobs take. Shown where the page has
 * no render machine of ours.
 */

const WORK_TIME: Record<PeerWork, "exportTime" | "gifTime" | "captionsTime" | "narrationTime" | "translationTime"> = {
	export: "exportTime",
	gif: "gifTime",
	captions: "captionsTime",
	narration: "narrationTime",
	translation: "translationTime",
};

export function CopyLine({ label, value }: { label: string; value: string }) {
	const t = useTranslations("ownCloud.direct");
	const [copied, setCopied] = useState(false);
	return (
		<div className="space-y-1">
			<p className="text-11px text-text-muted">{label}</p>
			<div className="flex items-start gap-2">
				<code className="flex-1 min-w-0 break-all rounded bg-background-tertiary px-2 py-1 text-11px">{value}</code>
				<Button
					size="sm"
					variant="outline"
					onClick={() => {
						void navigator.clipboard.writeText(value).then(() => setCopied(true));
					}}
				>
					{copied ? <Check className="w-3 h-3" aria-hidden="true" /> : <Copy className="w-3 h-3" aria-hidden="true" />}
					<span className="ml-1">{copied ? t("copied") : t("copy")}</span>
				</Button>
			</div>
		</div>
	);
}

export function OwnSpacePanel() {
	const t = useTranslations("ownCloud.direct");
	const shown = !getEditorHost().compute.cloud;
	const [spaces, setSpaces] = useState<LinkedSpace[]>([]);
	const [setup, setSetup] = useState<SpaceSetup | null>(null);
	const [address, setAddress] = useState("");
	const [otherId, setOtherId] = useState("");
	const [ownLine, setOwnLine] = useState("");
	const [busy, setBusy] = useState<string | null>(null);
	const [status, setStatus] = useState<Record<string, string>>({});
	const [error, setError] = useState<string | null>(null);

	useEffect(() => {
		if (!shown) return;
		const load = () => setSpaces(linkedSpaces());
		load();
		window.addEventListener(SPACES_CHANGED, load);
		void trustedKeyLine().then(setOwnLine, () => {});
		return () => window.removeEventListener(SPACES_CHANGED, load);
	}, [shown]);

	const check = useCallback(
		async (space: LinkedSpace) => {
			setBusy(space.url);
			setStatus((s) => ({ ...s, [space.url]: t("checking") }));
			try {
				await wakeSpace(space, { onWaiting: (why) => setStatus((s) => ({ ...s, [space.url]: why })) });
				setStatus((s) => ({ ...s, [space.url]: t("ready") }));
			} catch (err) {
				setStatus((s) => ({ ...s, [space.url]: err instanceof Error ? err.message : String(err) }));
			} finally {
				setBusy(null);
			}
		},
		[t],
	);

	const link = useCallback(
		(nodeId: string) => {
			setError(null);
			const url = spaceOrigin(address);
			if (!url) return setError(t("badAddress"));
			if (!NODE_ID.test(nodeId.trim())) return setError(t("badId"));
			const name = new URL(url).hostname.split(".")[0] ?? url;
			const saved = saveLinkedSpace({ url, nodeId: nodeId.trim(), name });
			setSetup(null);
			setAddress("");
			setOtherId("");
			setStatus((s) => ({ ...s, [saved.url]: t("linked") }));
			void check(saved);
		},
		[address, check, t],
	);

	// A Space opens a site on the internet only, never one on this computer.
	const site = siteToSetByHand();
	const editorSite = site?.startsWith("https://") ? site : null;

	// With a render machine of ours, the desktop app can still take this person's work.
	if (!shown)
		return (
			<section className="mt-8 space-y-3">
				<DesktopMachinePanel />
			</section>
		);

	return (
		<section className="mt-8 space-y-3" aria-labelledby="own-space-title">
			<h3 id="own-space-title" className="text-sm font-semibold flex items-center gap-2">
				<Server className="w-4 h-4" aria-hidden="true" /> {t("title")}
			</h3>
			<p className="text-xs text-text-secondary">{t("intro")}</p>
			<p className="text-xs text-text-muted">{t("pro")}</p>
			<DesktopMachinePanel />

			{spaces.length > 0 ? <h4 className="text-xs font-semibold">{t("machinesTitle")}</h4> : null}
			{spaces.map((space) => (
				<div key={space.url} className="rounded border border-border p-3 space-y-1">
					<div className="flex items-center gap-2">
						{space.kind === "desktop" ? (
							<span className="text-xs font-medium flex-1 truncate">{t("desktopApp", { name: space.name })}</span>
						) : (
							<a href={space.url} target="_blank" rel="noreferrer" className="text-xs font-medium text-primary hover:underline flex-1 truncate">
								{space.url}
							</a>
						)}
						<Button size="sm" variant="outline" disabled={busy === space.url} onClick={() => void check(space)}>
							{busy === space.url ? <Loader2 className="w-3 h-3 animate-spin" aria-hidden="true" /> : null}
							<span className={busy === space.url ? "ml-1" : ""}>{t("check")}</span>
						</Button>
						<Button size="sm" variant="ghost" onClick={() => forgetLinkedSpace(space.url)}>
							<Unlink className="w-3 h-3" aria-hidden="true" />
							<span className="ml-1">{t("forget")}</span>
						</Button>
					</div>
					<p className="text-11px text-text-muted">{t(space.kind === "desktop" ? "appId" : "spaceId", { id: space.nodeId })}</p>
					<p className="text-11px text-text-secondary">{peerAwake(space, Date.now()) ? t("awake") : t("asleep")}</p>
					{PEER_WORK.map((work) => {
						const ms = space.msPerJob?.[work];
						return ms ? (
							<p key={work} className="text-11px text-text-muted">
								{t(WORK_TIME[work], { seconds: Math.max(1, Math.round(ms / 1000)) })}
							</p>
						) : null;
					})}
					{status[space.url] ? (
						<p className="text-11px text-text-secondary" role="status">
							{status[space.url]}
						</p>
					) : null}
				</div>
			))}

			<div className="space-y-2">
				<p className="text-xs">{t("step1")}</p>
				<a
					href={`${EDITOR_SPACE_TO_DUPLICATE}?duplicate=true`}
					target="_blank"
					rel="noreferrer"
					className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
				>
					{t("duplicate")} <ExternalLink className="w-3 h-3" aria-hidden="true" />
				</a>
				<p className="text-xs">{t(editorSite ? "step2Site" : "step2")}</p>
				{setup ? (
					<div className="space-y-2">
						<CopyLine label={`${t("variable")}: AE_NODE_MODE`} value="direct" />
						<CopyLine label={`${t("secret")}: AE_NODE_KEY`} value={setup.nodeKey} />
						<CopyLine label={`${t("variable")}: AE_TRUSTED_KEYS`} value={setup.trustedKeys} />
						{editorSite ? <CopyLine label={`${t("variable")}: AE_APP_URL`} value={editorSite} /> : null}
					</div>
				) : (
					<Button
						size="sm"
						disabled={busy === "keys"}
						onClick={() => {
							setBusy("keys");
							void newSpaceSetup()
								.then(setSetup, (err) => setError(err instanceof Error ? err.message : String(err)))
								.finally(() => setBusy(null));
						}}
					>
						{t("makeKeys")}
					</Button>
				)}
				<p className="text-xs">{t("step3")}</p>
				<Label htmlFor="own-space-address" className="text-11px">
					{t("address")}
				</Label>
				<Input
					id="own-space-address"
					value={address}
					placeholder="https://name-space.hf.space"
					onChange={(e: React.ChangeEvent<HTMLInputElement>) => setAddress(e.target.value)}
				/>
				{setup ? (
					<Button size="sm" disabled={!address.trim()} onClick={() => link(setup.spaceNodeId)}>
						{t("link")}
					</Button>
				) : null}
			</div>

			<details className="text-xs">
				<summary className="cursor-pointer text-text-secondary">{t("other")}</summary>
				<div className="mt-2 space-y-2">
					{ownLine ? <CopyLine label={`${t("variable")}: AE_TRUSTED_KEYS`} value={ownLine} /> : null}
					<Label htmlFor="own-space-id" className="text-11px">
						{t("spaceIdLabel")}
					</Label>
					<Input id="own-space-id" value={otherId} onChange={(e: React.ChangeEvent<HTMLInputElement>) => setOtherId(e.target.value)} />
					<Button size="sm" disabled={!address.trim() || !otherId.trim()} onClick={() => link(otherId)}>
						{t("link")}
					</Button>
				</div>
			</details>

			{error ? (
				<p className="text-xs text-red-11" role="alert">
					{error}
				</p>
			) : null}
		</section>
	);
}
