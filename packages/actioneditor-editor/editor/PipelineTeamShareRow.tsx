"use client";

import { useCallback, useEffect, useState } from "react";
import { Loader2, Users } from "lucide-react";
import { useTranslations } from "use-intl";
import { requestUpgrade } from "@/lib/plan/upgrade-offers";

type TeamRole = "editor" | "viewer";

interface TeamShareState {
	role: TeamRole | null;
	available: boolean;
	seats: number;
}

/**
 * "Share with my team" on a pipeline's share dialog (owner only). On the Team
 * plan it shares with every seat at once, and with seats who join later;
 * without it, it opens the upgrade prompt. `onChanged` reloads the people list.
 */
export function PipelineTeamShareRow({ pipelineId, onChanged }: { pipelineId: string; onChanged: () => void }) {
	const t = useTranslations("editorPanelsB.pipelineTeamShareRow");
	const [state, setState] = useState<TeamShareState | null>(null);
	const [role, setRole] = useState<TeamRole>("editor");
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const load = useCallback(async () => {
		try {
			const res = await fetch(`/api/pipeline-configs/team-share?pipelineId=${encodeURIComponent(pipelineId)}`, {
				credentials: "include",
			});
			if (!res.ok) return;
			const json = (await res.json()) as TeamShareState;
			setState(json);
			if (json.role) setRole(json.role);
		} catch {}
	}, [pipelineId]);

	useEffect(() => {
		void load();
	}, [load]);

	const save = async (next: TeamRole | null) => {
		if (next && !state?.available) {
			requestUpgrade("team_share");
			return;
		}
		setSaving(true);
		setError(null);
		try {
			const res = await fetch("/api/pipeline-configs/team-share", {
				method: "PUT",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ pipelineId, role: next }),
			});
			const json = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error((json as { error?: string }).error ?? t("failed"));
			await load();
			onChanged();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("failed"));
		} finally {
			setSaving(false);
		}
	};

	if (!state) return null;
	const shared = state.role !== null;
	const others = Math.max(0, state.seats - 1);
	const label = shared
		? t("shared", { count: others })
		: state.available
			? t("shareEveryone")
			: t("shareOnTeamPlan");

	return (
		<div className="border-t border-border pt-3">
			<div className="flex items-center justify-between gap-2">
				<span className="flex min-w-0 flex-1 items-center gap-1.5 text-1 font-medium text-text-muted">
					<Users className="h-3.5 w-3.5 shrink-0" />
					{label}
				</span>
				<select
					value={role}
					disabled={saving}
					onChange={(e) => {
						const next = e.target.value as TeamRole;
						setRole(next);
						if (shared) void save(next);
					}}
					className="rounded-lg border border-border bg-background px-2 py-1.5 text-2 text-text-primary"
				>
					<option value="editor">{t("roleEditor")}</option>
					<option value="viewer">{t("roleViewer")}</option>
				</select>
				<button
					type="button"
					disabled={saving}
					onClick={() => void save(shared ? null : role)}
					className="flex items-center gap-1.5 rounded-lg border border-border px-3 py-1.5 text-2 font-medium text-text-primary hover:bg-background-tertiary disabled:opacity-50"
				>
					{saving ? <Loader2 className="h-4 w-4 animate-spin" /> : null}
					{shared ? t("stopSharing") : state.available ? t("shareWithTeam") : t("upgrade")}
				</button>
			</div>
			{error ? <p className="mt-1 text-1 text-red-11">{error}</p> : null}
		</div>
	);
}
