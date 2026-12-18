"use client";

import { useTranslations } from "use-intl";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
	createWpSiteClient,
	parseWpLaunch,
	type WpLaunch,
	type WpMediaItem,
	type WpSession,
} from "@/integrations/wordpress/host/site-client";

/**
 * Stage 0 spike: proves the transport between an editor on this origin and a
 * WordPress site on another. It lists the site's Media Library, reads a
 * file's bytes, and saves a file back, in a window opened from wp-admin or
 * in a frame on a public page. The real editor replaces this component.
 */
export function WpEditorSpike() {
	const t = useTranslations("publicPages.wpEditorSpike");
	const [launch, setLaunch] = useState<WpLaunch | null | undefined>(undefined);
	const [session, setSession] = useState<WpSession | null>(null);
	const [items, setItems] = useState<WpMediaItem[]>([]);
	const [picked, setPicked] = useState<WpMediaItem | null>(null);
	const [log, setLog] = useState<string[]>([]);
	const [busy, setBusy] = useState(false);
	const [testMb, setTestMb] = useState(50);

	const say = useCallback((line: string) => setLog((prev) => [...prev, line]), []);
	const client = useMemo(() => (launch ? createWpSiteClient(launch) : null), [launch]);

	useEffect(() => {
		setLaunch(parseWpLaunch(window.location.hash));
	}, []);

	useEffect(() => {
		if (!client) return;
		let cancelled = false;
		(async () => {
			try {
				const [s, media] = await Promise.all([client.session(), client.media()]);
				if (cancelled) return;
				setSession(s);
				setItems(media);
				setPicked(s.attachment ?? null);
				say(
					t("connected", {
						site: s.site,
						version: s.wordpress,
						user: s.user.name,
						kb: Math.round(s.chunkBytes / 1024),
					}),
				);
				say(
					`This page: ${window.top === window ? "its own window" : "inside a frame"}, crossOriginIsolated=${String(window.crossOriginIsolated)}, opener=${window.opener ? "yes" : "no"}.`,
				);
			} catch (err) {
				if (!cancelled) say(t("unreachable", { error: err instanceof Error ? err.message : String(err) }));
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [client, say, t]);

	const announce = useCallback((item: WpMediaItem) => {
		// A hint only: the site also finds the file by asking its own REST route.
		const message = { type: "actioneditor:exported", attachmentId: item.id, url: item.url };
		try {
			window.opener?.postMessage(message, "*");
			if (window.parent !== window) window.parent.postMessage(message, "*");
		} catch {
			// The opener is gone or isolated: the site's own check covers it.
		}
	}, []);

	const run = useCallback(
		async (label: string, work: () => Promise<void>) => {
			setBusy(true);
			const t0 = performance.now();
			try {
				await work();
				say(t("done", { label, seconds: ((performance.now() - t0) / 1000).toFixed(1) }));
			} catch (err) {
				say(t("failed", { label, error: err instanceof Error ? err.message : String(err) }));
			} finally {
				setBusy(false);
			}
		},
		[say, t],
	);

	const readWhole = () =>
		client &&
		picked &&
		run(t("readLabel", { title: picked.title }), async () => {
			const blob = await client.fileBytes(picked.id);
			say(t("readBytes", { bytes: blob.size, siteBytes: picked.size }));
			const head = await client.fileBytes(picked.id, { start: 0, end: 15 });
			say(t("rangeBytes", { bytes: head.size }));
		});

	const saveCopy = () =>
		client &&
		picked &&
		run(t("saveCopyLabel", { title: picked.title }), async () => {
			const blob = await client.fileBytes(picked.id);
			const ext = picked.url.split(".").pop() ?? "bin";
			const saved = await client.upload(blob, `${picked.title}-edited.${ext}`, { source: picked.id });
			say(t("savedUrl", { id: String(saved.id), url: saved.url }));
			announce(saved);
			setItems(await client.media());
		});

	const saveStamped = () =>
		client &&
		picked &&
		run(t("stampLabel", { title: picked.title }), async () => {
			const bitmap = await createImageBitmap(await client.fileBytes(picked.id));
			const canvas = document.createElement("canvas");
			canvas.width = bitmap.width;
			canvas.height = bitmap.height;
			const ctx = canvas.getContext("2d");
			if (!ctx) throw new Error(t("noCanvas"));
			ctx.drawImage(bitmap, 0, 0);
			const size = Math.max(18, Math.round(bitmap.width / 18));
			ctx.font = `700 ${size}px system-ui, sans-serif`;
			ctx.fillStyle = "rgba(0,0,0,.55)";
			ctx.fillRect(0, bitmap.height - size * 2, bitmap.width, size * 2);
			ctx.fillStyle = "#fff";
			ctx.fillText("Edited in Action Editor", size / 2, bitmap.height - size * 0.65);
			const out = await new Promise<Blob>((resolve, reject) =>
				canvas.toBlob((b) => (b ? resolve(b) : reject(new Error(t("canvasExport")))), "image/png"),
			);
			const saved = await client.upload(out, `${picked.title}-edited.png`, { source: picked.id });
			say(t("savedUrl", { id: String(saved.id), url: saved.url }));
			announce(saved);
			setItems(await client.media());
		});

	const sizeTest = () =>
		client &&
		run(t("uploadLabel", { mb: testMb }), async () => {
			// A valid, tiny MP4 header would not make this more telling: the site checks the name's type.
			const parts: Uint8Array[] = [];
			const one = new Uint8Array(1024 * 1024);
			for (let i = 0; i < testMb; i++) parts.push(one);
			const blob = new Blob(parts as BlobPart[], { type: "video/mp4" });
			let lastTenth = -1;
			const saved = await client.upload(blob, `size-test-${testMb}mb.mp4`, {
				onProgress: (sent, total) => {
					const tenth = Math.floor((sent / total) * 10);
					if (tenth !== lastTenth) {
						lastTenth = tenth;
						say(`  ${tenth * 10}%`);
					}
				},
			});
			say(t("savedSize", { id: String(saved.id), bytes: saved.size }));
			announce(saved);
		});

	if (launch === undefined) return null;
	if (launch === null) {
		return (
			<main className="mx-auto max-w-xl p-8 text-gray-12">
				<h1 className="text-5 font-semibold">{t("openFromWp")}</h1>
				<p className="mt-2 text-2 text-gray-11">
					{t("openFromWpBody")}
				</p>
			</main>
		);
	}

	const button = "rounded bg-gray-3 px-3 py-1.5 text-2 font-medium text-gray-12 disabled:opacity-40";
	return (
		<main className="dark min-h-[100dvh] bg-gray-1 p-6 text-gray-12">
			<h1 className="text-4 font-semibold">{t("title")}</h1>
			<p className="text-2 text-gray-11">{session ? `${session.site} · ${session.user.name}` : launch.site}</p>

			<div className="mt-4 grid gap-6 md:grid-cols-[18rem_1fr]">
				<ul className="max-h-[70dvh] overflow-auto rounded border border-gray-6" data-testid="wp-media-list">
					{items.map((item) => (
						<li key={item.id}>
							<button
								type="button"
								onClick={() => setPicked(item)}
								className={`block w-full px-3 py-2 text-left text-2 ${picked?.id === item.id ? "bg-gray-4" : "hover:bg-gray-3"}`}
							>
								{item.title}
								<span className="block text-1 text-gray-11">
									{item.mime} · {(item.size / 1024 / 1024).toFixed(1)} MB
								</span>
							</button>
						</li>
					))}
					{items.length === 0 && <li className="px-3 py-2 text-2 text-gray-11">{t("noMedia")}</li>}
				</ul>

				<section>
					{picked && client && (
						<div className="mb-4">
							{picked.mime.startsWith("video/") && (
								// biome-ignore lint/a11y/useMediaCaption: a site's own file, shown as it is
								<video src={client.fileUrl(picked.id)} controls className="max-h-[40dvh] rounded" data-testid="wp-preview" />
							)}
							{picked.mime.startsWith("image/") && (
								// biome-ignore lint/performance/noImgElement: another origin's file behind a token
								<img src={client.fileUrl(picked.id)} alt={picked.title} className="max-h-[40dvh] rounded" data-testid="wp-preview" />
							)}
							{picked.mime.startsWith("audio/") && (
								// biome-ignore lint/a11y/useMediaCaption: a site's own file, shown as it is
								<audio src={client.fileUrl(picked.id)} controls data-testid="wp-preview" />
							)}
						</div>
					)}
					<div className="flex flex-wrap items-center gap-2">
						<button type="button" className={button} disabled={busy || !picked} onClick={readWhole}>
							{t("readFile")}
						</button>
						<button type="button" className={button} disabled={busy || !picked} onClick={saveCopy}>
							{t("saveCopy")}
						</button>
						<button
							type="button"
							className={button}
							disabled={busy || !picked?.mime.startsWith("image/")}
							onClick={saveStamped}
						>
							{t("stamp")}
						</button>
						<label className="ml-4 text-2 text-gray-11">
							{t("testFileMb")}{" "}
							<input
								type="number"
								min={1}
								max={2000}
								value={testMb}
								onChange={(e) => setTestMb(Math.max(1, Number(e.target.value) || 1))}
								className="w-20 rounded bg-gray-3 px-2 py-1 text-gray-12"
							/>
						</label>
						<button type="button" className={button} disabled={busy || !client} onClick={sizeTest}>
							{t("upload")}
						</button>
					</div>
					<pre
						className="mt-4 max-h-[36dvh] overflow-auto whitespace-pre-wrap rounded bg-black/40 p-3 text-1 text-gray-11"
						data-testid="wp-log"
					>
						{log.join("\n")}
					</pre>
				</section>
			</div>
		</main>
	);
}
