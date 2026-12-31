import { useCallback, useEffect, useState } from "react";
import type { AdminFailedJob, AdminMachine } from "@/lib/fleet/admin-machines";
import { CARD, CODE, MUTED, SECONDARY } from "@/src/screens/install-setup";

/**
 * Admin → Machines: which machines are held from a kind of work and why,
 * which are unhealthy, the jobs machines failed in the last 24 hours, and
 * whether idle machines may rest (lib/fleet/quiet.ts). A hold stays until it
 * is cleared here (lib/fleet/lane-holds.ts). In English, like the Site panel.
 */

const LANE_LABELS: Record<string, string> = {
	transcribe: "Transcription",
	vision_llm: "Describing video and images",
	vision_index: "Video search index",
	speakers: "Who is talking",
	compare: "Comparing media",
	comfy: "Image and video generation",
	blender: "3D (Blender)",
	language: "Writing and translation",
	render: "Video export",
	editor: "Editor in the cloud",
	server: "Other server work",
};

const REASONS: Record<string, string> = {
	stalled: "stopped working on a job while still answering",
	step_stuck: "kept checking in, but its step never moved",
	failed_in_a_row: "failed 3 jobs of this kind in a row",
};

/** A machine whose status says ready but that has not reported for this long is shown as not seen lately. */
const SEEN_LATELY_MS = 10 * 60_000;

function statusOf(m: AdminMachine): string {
	const seen = m.lastSeenAt ? new Date(m.lastSeenAt).getTime() : 0;
	if (m.status !== "unhealthy" && (!seen || Date.now() - seen > SEEN_LATELY_MS)) return "not seen lately";
	return m.status ?? "unknown";
}

function ago(iso: string | null | number): string {
	if (iso == null || iso === 0) return "never";
	const t = typeof iso === "number" ? iso : new Date(iso).getTime();
	if (!Number.isFinite(t)) return "unknown";
	const s = Math.max(0, Math.round((Date.now() - t) / 1000));
	if (s < 120) return `${s} s ago`;
	if (s < 7200) return `${Math.round(s / 60)} min ago`;
	if (s < 172800) return `${Math.round(s / 3600)} h ago`;
	return `${Math.round(s / 86400)} days ago`;
}

export function MachinesSection() {
	const [data, setData] = useState<{ machines: AdminMachine[]; failedJobs: AdminFailedJob[]; quiet: boolean } | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState<string | null>(null);

	const load = useCallback(async () => {
		const res = await fetch("/api/setup/machines", { credentials: "same-origin" });
		const body = (await res.json().catch(() => ({}))) as { machines?: AdminMachine[]; failedJobs?: AdminFailedJob[]; quiet?: boolean; error?: string };
		if (!res.ok || !body.machines) {
			setError(body.error ?? `Could not load the machines (${res.status}).`);
			return;
		}
		setError(null);
		setData({ machines: body.machines, failedJobs: body.failedJobs ?? [], quiet: body.quiet !== false });
	}, []);

	useEffect(() => {
		void load();
		const id = setInterval(() => void load(), 15_000);
		return () => clearInterval(id);
	}, [load]);

	const clear = async (instanceId: string, lane: string | null) => {
		setBusy(`${instanceId}:${lane ?? "*"}`);
		const res = await fetch("/api/setup/machines", {
			method: "POST",
			credentials: "same-origin",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ instanceId, lane }),
		});
		setBusy(null);
		if (!res.ok) setError(`Could not clear it (${res.status}).`);
		await load();
	};

	const setQuiet = async (quiet: boolean) => {
		setBusy("quiet");
		const res = await fetch("/api/setup/machines", {
			method: "POST",
			credentials: "same-origin",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ quiet }),
		});
		const { error: refused } = (await res.json().catch(() => ({}))) as { error?: string };
		setBusy(null);
		setError(res.ok ? null : (refused ?? `Could not save it (${res.status}).`));
		if (res.ok) setData((was) => was && { ...was, quiet });
	};

	if (error && !data) return <p className={`mt-6 ${CARD} ${MUTED}`}>{error}</p>;
	if (!data) return <p className={`mt-6 ${MUTED}`}>Loading…</p>;
	const troubled = data.machines.filter((m) => m.holds.length || m.status === "unhealthy" || Object.keys(m.failures).length);
	const rest = data.machines.filter((m) => !troubled.includes(m));

	return (
		<div className="mt-6 space-y-6">
			{error && <p className="text-2 text-red-11">{error}</p>}
			<section className={CARD}>
				<h2 className="text-4 font-semibold text-gray-12">Stuck or failing machines</h2>
				<p className={`mt-1 ${MUTED}`}>
					A machine that stops working on a job while it still answers, keeps checking in on a step that never moves,
					or fails three jobs of one kind in a row is not given that kind of work again until you clear it here. It
					still takes its other work. A person&apos;s own machine gets that kind of work again by itself after half
					an hour. A machine that does not answer at all is marked unhealthy and gets no work.
				</p>
				{troubled.length === 0 ? (
					<p className={`mt-3 ${MUTED}`}>None held, unhealthy or failing.</p>
				) : (
					<ul className="mt-3 space-y-3">
						{troubled.map((m) => (
							<li key={m.instanceId} className="rounded-md border border-gray-a4 p-3">
								<div className="flex flex-wrap items-center gap-2 text-2">
									<code className={CODE}>{m.instanceId}</code>
									<span className={m.status === "unhealthy" ? "text-red-11" : "text-gray-11"}>{statusOf(m)}</span>
									{m.gpuModel && <span className="text-gray-11">{m.gpuModel}</span>}
									<span className="text-gray-11">seen {ago(m.lastSeenAt)}</span>
								</div>
								{m.status === "unhealthy" && m.notes && <p className={`mt-1 ${MUTED}`}>{m.notes}</p>}
								{m.holds.map((h) => (
									<div key={h.lane} className="mt-2 flex flex-wrap items-start justify-between gap-2">
										<div className="min-w-0 text-2">
											<p className="text-amber-11">
												Held from {LANE_LABELS[h.lane] ?? h.lane}: {REASONS[h.reason] ?? h.reason} ({ago(h.at)})
											</p>
											{h.detail && <p className={`mt-0.5 ${MUTED}`}>{h.detail}</p>}
											{h.jobId && (
												<p className={`mt-0.5 ${MUTED}`}>
													Job <code className={CODE}>{h.jobId}</code>
													{h.tool ? ` (${h.tool})` : ""}
												</p>
											)}
										</div>
										<button
											type="button"
											className={SECONDARY}
											disabled={busy != null}
											onClick={() => void clear(m.instanceId, h.lane)}
										>
											{busy === `${m.instanceId}:${h.lane}` ? "Clearing…" : "Fixed: give it this work again"}
										</button>
									</div>
								))}
								{Object.entries(m.failures).map(([lane, n]) => (
									<p key={lane} className={`mt-1 ${MUTED}`}>
										{LANE_LABELS[lane] ?? lane}: {n} failed in a row (held at 3)
									</p>
								))}
							</li>
						))}
					</ul>
				)}
			</section>

			<section className={CARD}>
				<h2 className="text-4 font-semibold text-gray-12">Failed jobs on machines, last 24 hours</h2>
				{data.failedJobs.length === 0 ? (
					<p className={`mt-3 ${MUTED}`}>None.</p>
				) : (
					<ul className="mt-3 space-y-2">
						{data.failedJobs.map((j) => (
							<li key={j.id} className="text-2">
								<div className="flex flex-wrap items-center gap-2">
									<span className="font-medium text-gray-12">{j.tool}</span>
									<code className={CODE}>{j.machine}</code>
									<span className="text-gray-11">{ago(j.at)}</span>
								</div>
								{j.error && <p className={`mt-0.5 break-words ${MUTED}`}>{j.error}</p>}
							</li>
						))}
					</ul>
				)}
			</section>

			<section className={CARD}>
				<h2 className="text-4 font-semibold text-gray-12">Idle machines</h2>
				<label className="mt-3 flex items-start gap-2 text-2">
					<input type="checkbox" className="mt-1" checked={data.quiet} disabled={busy != null} onChange={(e) => void setQuiet(e.target.checked)} />
					<span>
						<span className="font-medium text-gray-12">Let idle machines rest</span>
						<span className={`block ${MUTED}`}>
							A machine with nothing to do sends nothing for five minutes at a time, or for one minute when this
							site cannot call it, and is called when there is work for it. When this is off, every machine asks
							for work every 15 seconds; one that rests starts to within five minutes. Turn it off if machines
							miss work, and five minutes before you put back an older version of this site that does not have
							this switch: that version takes a resting machine for dead and can end its rental.
						</span>
					</span>
				</label>
			</section>

			{rest.length > 0 && (
				<section className={CARD}>
					<h2 className="text-4 font-semibold text-gray-12">Other machines</h2>
					<ul className="mt-3 space-y-1">
						{rest.map((m) => (
							<li key={m.instanceId} className="flex flex-wrap items-center gap-2 text-2">
								<code className={CODE}>{m.instanceId}</code>
								<span className="text-gray-11">{statusOf(m)}</span>
								{m.gpuModel && <span className="text-gray-11">{m.gpuModel}</span>}
								<span className="text-gray-11">seen {ago(m.lastSeenAt)}</span>
							</li>
						))}
					</ul>
				</section>
			)}
		</div>
	);
}
