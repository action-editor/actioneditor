"use client";

import { useCallback, useEffect, useState } from "react";
import type { ReviewAction } from "@/lib/site/plugin-review";
import type { ReviewPlugin, ReviewVersion } from "@/lib/site/plugin-review-server";

/**
 * The owner's plugin review: the
 * queue of what people sent, what each version asks for and what changed
 * since the last approved one, and Approve / Reject / Unlist / Block. Reads
 * and writes `/api/site/plugins/review`. English only, like the rest of the
 * owner page.
 */

type Loaded = { plugins: ReviewPlugin[]; waiting: number };

const box = "flex flex-col gap-3 rounded-lg border border-gray-6 p-4";
const hint = "text-2 text-gray-11";
const button = "rounded border border-gray-7 px-2 py-1 text-2 text-gray-12 disabled:opacity-60";

function megabytes(bytes: number): string {
	return bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** What the manifest adds to the editor and where its secrets may go, for the reviewer (lib/desktop/plugin-manifest.ts). */
function contributions(manifest: Record<string, unknown> | null): string[] {
	const out: string[] = [];
	const labels = (value: unknown, pick: (v: Record<string, unknown>) => unknown) =>
		Array.isArray(value) ? value.map((v) => (v && typeof v === "object" ? String(pick(v as Record<string, unknown>) ?? "") : "")).filter(Boolean) : [];
	const c = (manifest?.contributes ?? {}) as Record<string, unknown>;
	const add = (label: string, names: string[]) => {
		if (names.length) out.push(`${label}: ${names.join(", ")}`);
	};
	add("Commands", labels(c.commands, (v) => v.label));
	add("Clip kinds", labels(c.clipKinds, (v) => v.label));
	add("Send to", labels(c.exportDestinations, (v) => v.label));
	add("Tool servers", labels(c.mcpServers, (v) => v.url));
	if (c.panel && typeof c.panel === "object") add("Side panel", [String((c.panel as { label?: unknown }).label ?? "")]);
	add(
		"Secrets",
		labels(manifest?.secrets, (v) => `${String(v.name)} (sent to ${Array.isArray(v.sendTo) ? v.sendTo.join(", ") : "?"})`),
	);
	return out;
}

function Diff({ version }: { version: ReviewVersion }) {
	const d = version.diff;
	if (!d) return null;
	if (d.first) return <p className={hint}>The first version of this plugin sent here.</p>;
	const lines: string[] = [];
	if (d.permissionsAdded.length) lines.push(`Now also asks for: ${d.permissionsAdded.join(", ")}`);
	if (d.permissionsRemoved.length) lines.push(`No longer asks for: ${d.permissionsRemoved.join(", ")}`);
	if (d.filesAdded.length) lines.push(`New files: ${d.filesAdded.join(", ")}`);
	if (d.filesRemoved.length) lines.push(`Removed files: ${d.filesRemoved.join(", ")}`);
	if (d.filesResized.length) lines.push(`Changed size: ${d.filesResized.join(", ")}`);
	if (!lines.length) lines.push("Same permissions and files as the last approved version. A file of the same size may still have changed.");
	return (
		<ul className="list-disc pl-5 text-2 text-gray-12" data-plugin-diff>
			{lines.map((line) => (
				<li key={line}>{line}</li>
			))}
		</ul>
	);
}

export function SitePluginsReview() {
	const [loaded, setLoaded] = useState<Loaded | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState<string | null>(null);
	const [notes, setNotes] = useState<Record<string, string>>({});

	const load = useCallback(async () => {
		const res = await fetch("/api/site/plugins/review", { credentials: "same-origin" });
		const data = (await res.json().catch(() => ({}))) as Partial<Loaded> & { error?: string };
		if (!res.ok || !data.plugins) {
			setError(data.error ?? `Could not load the plugins (${res.status}).`);
			return;
		}
		setError(null);
		setLoaded(data as Loaded);
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	async function act(id: string, action: ReviewAction, version?: string) {
		const key = `${id}@${version ?? ""}`;
		setBusy(`${key}:${action}`);
		const res = await fetch("/api/site/plugins/review", {
			method: "POST",
			credentials: "same-origin",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ id, version, action, note: notes[key] ?? "" }),
		});
		const data = (await res.json().catch(() => ({}))) as { error?: string };
		setBusy(null);
		if (!res.ok) {
			setError(data.error ?? `Not saved (${res.status}).`);
			return;
		}
		setNotes((n) => ({ ...n, [key]: "" }));
		await load();
	}

	async function openFile(id: string, version: string) {
		const res = await fetch(`/api/site/plugins/review?id=${encodeURIComponent(id)}&version=${encodeURIComponent(version)}`, { credentials: "same-origin" });
		const data = (await res.json().catch(() => ({}))) as { url?: string; error?: string };
		if (data.url) window.location.assign(data.url);
		else setError(data.error ?? "The file could not be fetched.");
	}

	return (
		<section className={box} data-site-plugins-review>
			<h3 className="text-4 font-semibold text-gray-12">Plugin directory{loaded?.waiting ? ` (${loaded.waiting} waiting)` : ""}</h3>
			<p className={hint}>
				Read a plugin's code before you approve it: Download gives you the file, a zip you can open. Approving fixes that exact file by its
				hash; a new version comes back here. Blocking takes the plugin out of the directory and puts it on this site's block list.
			</p>
			{error ? <p className="text-3 text-red-11">{error}</p> : null}
			{!loaded ? <p className={hint}>Loading…</p> : null}
			{loaded && !loaded.plugins.length ? <p className={hint}>Nothing has been sent yet.</p> : null}
			{loaded?.plugins.map((plugin) => (
				<div key={plugin.id} className="flex flex-col gap-2 rounded border border-gray-6 p-3" data-review-plugin={plugin.id}>
					<div className="flex flex-wrap items-center gap-2">
						<strong className="text-3 text-gray-12">{plugin.name}</strong>
						<span className={hint}>
							{plugin.id} · by {plugin.author} · {plugin.status}
							{plugin.statusReason ? ` (${plugin.statusReason})` : ""}
						</span>
						<span className="ml-auto flex gap-1">
							{plugin.status !== "listed" ? (
								<button type="button" className={button} disabled={busy !== null} onClick={() => void act(plugin.id, plugin.status === "blocked" ? "unblock" : "list")}>
									{plugin.status === "blocked" ? "Unblock" : "List"}
								</button>
							) : (
								<button type="button" className={button} disabled={busy !== null} onClick={() => void act(plugin.id, "unlist")}>
									Unlist
								</button>
							)}
							{plugin.status !== "blocked" ? (
								<button type="button" className={button} disabled={busy !== null} onClick={() => void act(plugin.id, "block")}>
									Block
								</button>
							) : null}
						</span>
					</div>
					{plugin.status !== "blocked" ? (
						<input
							className="rounded border border-gray-7 bg-gray-1 px-2 py-1 text-2"
							placeholder="Reason, for Block"
							aria-label={`Reason for blocking ${plugin.name}`}
							value={notes[`${plugin.id}@`] ?? ""}
							onChange={(e) => setNotes((n) => ({ ...n, [`${plugin.id}@`]: e.target.value }))}
						/>
					) : null}
					{plugin.versions.map((v) => {
						const key = `${plugin.id}@${v.version}`;
						return (
							<div key={v.version} className="flex flex-col gap-1 border-t border-gray-5 pt-2" data-review-version={v.version} data-review-state={v.review}>
								<div className="flex flex-wrap items-center gap-2 text-2 text-gray-12">
									<span className="font-semibold">{v.version}</span>
									<span>{v.review}</span>
									<span className={hint}>
										{megabytes(v.sizeBytes)} · sent {new Date(v.submittedAt).toLocaleString()}
									</span>
									<button type="button" className={`${button} ml-auto`} onClick={() => void openFile(plugin.id, v.version)}>
										Download
									</button>
								</div>
								<p className="text-2 text-gray-12">Asks for: {v.permissions.length ? v.permissions.join(", ") : "nothing"}</p>
								{contributions(v.manifest).map((line) => (
									<p key={line} className="text-2 text-gray-12">
										{line}
									</p>
								))}
								<p className={hint}>
									{v.files.length} files · sha256 <code className="break-all">{v.sha256}</code>
								</p>
								{v.note ? <p className="text-2 text-gray-12">Their note: {v.note}</p> : null}
								{v.reviewNotes ? <p className={hint}>Review: {v.reviewNotes}</p> : null}
								<Diff version={v} />
								{v.review === "submitted" ? (
									<div className="flex flex-wrap items-center gap-2">
										<input
											className="min-w-48 flex-1 rounded border border-gray-7 bg-gray-1 px-2 py-1 text-2"
											placeholder="Note (needed to reject)"
											aria-label={`Note on ${plugin.name} ${v.version}`}
											value={notes[key] ?? ""}
											onChange={(e) => setNotes((n) => ({ ...n, [key]: e.target.value }))}
										/>
										<button type="button" className={button} disabled={busy !== null} onClick={() => void act(plugin.id, "approve", v.version)}>
											Approve
										</button>
										<button type="button" className={button} disabled={busy !== null} onClick={() => void act(plugin.id, "reject", v.version)}>
											Reject
										</button>
									</div>
								) : null}
							</div>
						);
					})}
				</div>
			))}
		</section>
	);
}
