"use client";

import { useState } from "react";
import type { PluginSubmitPageData } from "@/lib/site/plugin-directory-page";

/**
 * `/plugins/submit`: send an .aeplugin to this site's directory.
 * The file goes straight to the
 * site's storage through a signed address, then the server checks it the way
 * the desktop app does (app/api/site/plugins/submit/route.ts).
 */
export function PluginSubmitView({ data }: { data: PluginSubmitPageData }) {
	const { text } = data;
	const [file, setFile] = useState<File | null>(null);
	const [note, setNote] = useState("");
	const [busy, setBusy] = useState(false);
	const [result, setResult] = useState<{ ok: boolean; text: string } | null>(null);
	// A new key empties the file picker after a send.
	const [picker, setPicker] = useState(0);

	async function send() {
		if (!file) return;
		setBusy(true);
		setResult(null);
		const post = async (body: unknown) => {
			const res = await fetch("/api/site/plugins/submit", {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
			const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
			if (!res.ok) throw new Error(typeof json.error === "string" ? json.error : text.failed);
			return json;
		};
		try {
			const start = await post({ step: "start", size: file.size });
			const put = await fetch(String(start.uploadUrl), { method: "PUT", headers: { "Content-Type": "application/zip" }, body: file });
			if (!put.ok) throw new Error(text.failed);
			const done = await post({ step: "finish", path: start.path, note });
			const words = done.review === "approved" ? text.listed : text.sent;
			setResult({ ok: true, text: words.replace("{name}", String(done.name)).replace("{version}", String(done.version)) });
			setFile(null);
			setNote("");
			setPicker((n) => n + 1);
		} catch (err) {
			setResult({ ok: false, text: err instanceof Error && err.message ? err.message : text.failed });
		} finally {
			setBusy(false);
		}
	}

	return (
		<main className="min-h-screen bg-gray-2 text-gray-12">
			<div className="mx-auto max-w-2xl px-6 py-12">
				<h1 className="text-3xl font-semibold">{text.title}</h1>
				{data.access === "closed" ? (
					<p className="mt-4 text-gray-11">{text.closed}</p>
				) : data.access === "signIn" ? (
					<p className="mt-4 text-gray-11">
						{text.signIn}{" "}
						<a href="/login?next=/plugins/submit" className="underline">
							{text.signInLink}
						</a>
					</p>
				) : (
					<>
						<p className="mt-3 text-gray-11">{text.intro}</p>
						{data.access === "owner" && <p className="mt-2 text-gray-11">{text.introOwner}</p>}
						<form
							className="mt-8 flex flex-col gap-4"
							onSubmit={(e) => {
								e.preventDefault();
								void send();
							}}
						>
							<label className="flex flex-col gap-1 text-sm font-medium">
								{text.file}
								<input
									key={picker}
									type="file"
									accept=".aeplugin,application/zip"
									required
									disabled={busy}
									onChange={(e) => setFile(e.target.files?.[0] ?? null)}
									className="text-sm"
									data-plugin-submit-file
								/>
							</label>
							<label className="flex flex-col gap-1 text-sm font-medium">
								{text.note}
								<textarea
									rows={3}
									maxLength={1000}
									disabled={busy}
									value={note}
									onChange={(e) => setNote(e.target.value)}
									className="rounded-md border border-gray-7 bg-gray-1 px-3 py-2 text-sm font-normal"
								/>
							</label>
							<div>
								<button
									type="submit"
									disabled={!file || busy}
									className="rounded-md bg-accent-9 px-4 py-2 text-sm font-medium text-white hover:bg-accent-10 disabled:opacity-60"
									data-plugin-submit-send
								>
									{busy ? text.sending : text.send}
								</button>
							</div>
							<output aria-live="polite" className={result?.ok === false ? "text-sm text-red-11" : "text-sm text-green-11"}>
								{result?.text ?? ""}
							</output>
						</form>
					</>
				)}
				<p className="mt-10 flex flex-wrap gap-6 text-sm">
					<a href="/plugins" className="underline">
						{text.back}
					</a>
					<a href="/plugins/docs" className="underline">
						{text.how}
					</a>
				</p>
			</div>
		</main>
	);
}
