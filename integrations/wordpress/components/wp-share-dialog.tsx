"use client";

import { Loader2, X } from "lucide-react";
import { useTranslations } from "use-intl";
import { useEffect, useId, useState } from "react";
import { getWpHost } from "@/integrations/wordpress/host/host-session";
import type { WpShareAccess, WpShares } from "@/integrations/wordpress/host/site-client";

/** WordPress's own roles, offered even when nothing is shared with them yet. */
const ROLES = ["administrator", "editor", "author", "contributor", "subscriber"];

function roleLabel(role: string): string {
	return role.charAt(0).toUpperCase() + role.slice(1).replace(/_/g, " ");
}

/**
 * Who a site project is shared with: people by name, and whole roles, each
 * "can view" or "can edit". The site keeps it (PUT /projects/{id}/shares
 * replaces every share) and checks that only the owner changes it.
 */
export function WpShareDialog({
	projectId,
	projectName,
	ownerName,
	onClose,
}: {
	projectId: number;
	projectName: string;
	ownerName: string;
	onClose: () => void;
}) {
	const t = useTranslations("publicPages.wpShareDialog");
	const host = getWpHost();
	const [shares, setShares] = useState<WpShares | null>(null);
	const [users, setUsers] = useState<WpShares["users"]>([]);
	const [roles, setRoles] = useState<Record<string, WpShareAccess | "">>({});
	const [search, setSearch] = useState("");
	const [found, setFound] = useState<{ id: number; name: string }[]>([]);
	const [saving, setSaving] = useState(false);
	const [message, setMessage] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const titleId = useId();

	useEffect(() => {
		if (!host) return;
		host.client
			.shares(projectId)
			.then((s) => {
				setShares(s);
				setUsers(s.users);
				setRoles(Object.fromEntries(s.roles.map((r) => [r.role, r.access])));
			})
			.catch((err) => setError(err instanceof Error ? err.message : t("readError")));
	}, [host, projectId, t]);

	useEffect(() => {
		if (!host) return;
		const timer = setTimeout(() => {
			host.client
				.users(search)
				.then(setFound)
				.catch(() => setFound([]));
		}, 250);
		return () => clearTimeout(timer);
	}, [host, search]);

	if (!host) return null;
	const roleNames = [...new Set([...ROLES, ...Object.keys(roles)])];
	const canChange = shares?.canChange !== false;
	const rolePlural = (role: string) =>
		t.has(`rolesPlural.${role}` as never) ? t(`rolesPlural.${role}` as never) : `${roleLabel(role)}s`;
	const roleOne = (role: string) =>
		t.has(`roles.${role}` as never) ? t(`roles.${role}` as never) : roleLabel(role);

	const save = async () => {
		setSaving(true);
		setError(null);
		setMessage(null);
		try {
			const saved = await host.client.setShares(projectId, {
				users: users.map((u) => ({ id: u.id, access: u.access })),
				roles: Object.entries(roles)
					.filter((entry): entry is [string, WpShareAccess] => entry[1] === "viewer" || entry[1] === "editor")
					.map(([role, access]) => ({ role, access })),
			});
			setShares(saved);
			setUsers(saved.users);
			setRoles(Object.fromEntries(saved.roles.map((r) => [r.role, r.access])));
			setMessage(t("saved"));
		} catch (err) {
			setError(err instanceof Error ? err.message : t("saveError"));
		} finally {
			setSaving(false);
		}
	};

	return (
		<div
			role="dialog"
			aria-modal="true"
			aria-labelledby={titleId}
			data-wp-share-dialog
			className="fixed inset-0 z-(--layer-hub) flex items-center justify-center bg-black/60 px-4"
		>
			<div className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-xl border border-border bg-background p-4 shadow-2xl space-y-3 text-text-primary">
				<div className="flex items-start gap-2">
					<h2 id={titleId} className="flex-1 text-2 font-semibold">
						{t("title", { project: projectName, site: host.session.site })}
					</h2>
					<button type="button" onClick={onClose} aria-label={t("close")} className="p-1 text-text-muted hover:text-text-primary">
						<X size={16} />
					</button>
				</div>
				{!shares && !error ? (
					<div className="flex items-center gap-2 text-1 text-text-muted">
						<Loader2 size={12} className="animate-spin" /> {t("loading")}
					</div>
				) : null}
				{shares ? (
					<>
						<section className="space-y-1.5">
							<h3 className="text-11px font-medium uppercase tracking-wider text-text-muted">{t("whoHasAccess")}</h3>
							<ul className="space-y-1 text-1">
								<li className="flex items-center gap-2">
									<span className="flex-1 truncate">{ownerName}</span>
									<span className="text-text-muted">{t("owner")}</span>
								</li>
								{users.map((u) => (
									<li key={u.id} className="flex items-center gap-2" data-wp-share-user={u.id}>
										<span className="flex-1 truncate">{u.name}</span>
										<select
											value={u.access}
											disabled={!canChange}
											aria-label={t("accessFor", { name: u.name })}
											onChange={(e) =>
												setUsers((list) =>
													list.map((x) => (x.id === u.id ? { ...x, access: e.target.value as WpShareAccess } : x)),
												)
											}
											className="rounded border border-border bg-background-secondary px-1 py-0.5 text-1"
										>
											<option value="viewer">{t("canView")}</option>
											<option value="editor">{t("canEdit")}</option>
										</select>
										{canChange ? (
											<button
												type="button"
												onClick={() => setUsers((list) => list.filter((x) => x.id !== u.id))}
												aria-label={t("remove", { name: u.name })}
												className="p-1 text-text-muted hover:text-red-11"
											>
												<X size={12} />
											</button>
										) : null}
									</li>
								))}
							</ul>
						</section>
						{canChange ? (
							<section className="space-y-1.5">
								<h3 className="text-11px font-medium uppercase tracking-wider text-text-muted">{t("addPeople")}</h3>
								<input
									type="search"
									value={search}
									onChange={(e) => setSearch(e.target.value)}
									placeholder={t("searchPlaceholder")}
									aria-label={t("searchLabel")}
									className="w-full rounded-md border border-border bg-background-secondary px-2 py-1.5 text-1"
								/>
								<ul className="max-h-32 overflow-y-auto text-1">
									{found
										.filter((f) => !users.some((u) => u.id === f.id))
										.map((f) => (
											<li key={f.id}>
												<button
													type="button"
													data-wp-share-add={f.id}
													onClick={() => setUsers((list) => [...list, { id: f.id, name: f.name, access: "viewer" }])}
													className="w-full text-left px-2 py-1 rounded hover:bg-background-secondary"
												>
													+ {f.name}
												</button>
											</li>
										))}
								</ul>
							</section>
						) : null}
						<section className="space-y-1.5">
							<h3 className="text-11px font-medium uppercase tracking-wider text-text-muted">{t("everyoneWithRole")}</h3>
							<ul className="space-y-1 text-1">
								{roleNames.map((role) => (
									<li key={role} className="flex items-center gap-2">
										<span className="flex-1">{rolePlural(role)}</span>
										<select
											value={roles[role] ?? ""}
											disabled={!canChange}
											data-wp-share-role={role}
											aria-label={t("accessForRole", { role: roleOne(role) })}
											onChange={(e) => setRoles((r) => ({ ...r, [role]: e.target.value as WpShareAccess | "" }))}
											className="rounded border border-border bg-background-secondary px-1 py-0.5 text-1"
										>
											<option value="">{t("noAccess")}</option>
											<option value="viewer">{t("canView")}</option>
											<option value="editor">{t("canEdit")}</option>
										</select>
									</li>
								))}
							</ul>
						</section>
					</>
				) : null}
				{error ? <p className="text-1 text-red-11">{error}</p> : null}
				{message ? <p className="text-1 text-emerald-11">{message}</p> : null}
				<div className="flex justify-end gap-2">
					<button type="button" onClick={onClose} className="rounded-md px-3 py-1.5 text-1 text-text-muted hover:text-text-primary">
						{t("close")}
					</button>
					{shares && canChange ? (
						<button
							type="button"
							data-wp-share-save
							disabled={saving}
							onClick={() => void save()}
							className="rounded-md bg-primary px-3 py-1.5 text-1 font-semibold text-primary-foreground hover:bg-primary/80 disabled:opacity-60"
						>
							{saving ? t("saving") : t("save")}
						</button>
					) : null}
				</div>
			</div>
		</div>
	);
}
