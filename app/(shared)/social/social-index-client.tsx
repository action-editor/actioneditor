"use client";

import { useRouter } from "@/src/web/navigation";
import { useTranslations } from "use-intl";
import { useCallback, useState } from "react";

const SOCIAL_ID_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;

function slugify(raw: string): string {
	return raw
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9-]/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
}

export function SocialIndexClient({
	brand,
	canImport,
}: {
	brand: string;
	canImport: boolean;
}) {
	const t = useTranslations("publicPages.socialIndex");
	const router = useRouter();
	const [raw, setRaw] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [pipelineId, setPipelineId] = useState("");
	const [planName, setPlanName] = useState("");
	const [planSlug, setPlanSlug] = useState("");
	const [pipelineNote, setPipelineNote] = useState<string | null>(null);
	const [pipelineBusy, setPipelineBusy] = useState(false);
	const slug = slugify(raw);
	const isValid = SOCIAL_ID_RE.test(slug);

	const handleSubmit = useCallback(
		(e: React.FormEvent) => {
			e.preventDefault();
			if (!slug) {
				setError(t("enterName"));
				return;
			}
			if (!isValid) {
				setError(t("slugInvalid"));
				return;
			}
			setError(null);
			router.push(`/social/${slug}`);
		},
		[slug, isValid, router, t],
	);

	return (
		<div
			data-social-root
			className="min-h-screen bg-gray-2 flex items-center justify-center p-8"
		>
			<div className="max-w-lg w-full bg-gray-1 rounded-2xl shadow-sm border border-gray-6 p-8">
				<h1 className="text-6 font-bold text-gray-12 mb-2 text-center">
					{brand}
				</h1>
				<p className="text-2 text-gray-11 mb-8 text-center">
					{t("intro")}
				</p>
				<form onSubmit={handleSubmit}>
					<label
						htmlFor="social-slug"
						className="block text-2 font-semibold text-gray-12 mb-2"
					>
						{t("slugLabel")}
					</label>
					<div className="flex items-stretch rounded-lg border border-gray-7 overflow-hidden focus-within:ring-2 focus-within:ring-emerald-8 mb-1">
						<span className="flex items-center bg-gray-3 text-gray-11 text-2 px-3 border-r border-gray-7">
							/social/
						</span>
						<input
							id="social-slug"
							type="text"
							value={raw}
							onChange={(e) => {
								setRaw(e.target.value);
								setError(null);
							}}
							placeholder={t("slugPlaceholder")}
							autoFocus
							autoComplete="off"
							className="flex-1 px-3 py-2 text-2 outline-none bg-gray-1"
						/>
					</div>
					{error ? (
						<p className="text-2 text-red-11 mt-2">{error}</p>
					) : (
						<p className="text-1 text-gray-10 mt-2">
							{slug ? t("opens", { path: `/social/${slug}` }) : t("slugHint")}
						</p>
					)}
					<button
						type="submit"
						className="mt-6 w-full bg-emerald-9 hover:bg-emerald-10 text-white font-semibold py-2.5 rounded-lg"
					>
						{t("openPlan")}
					</button>
				</form>
				{canImport ? (
					<form
						className="mt-8 pt-6 border-t border-gray-5"
						onSubmit={(event) => {
							event.preventDefault();
							const slug = slugify(planSlug);
							if (!pipelineId.trim() || !SOCIAL_ID_RE.test(slug)) {
								setPipelineNote(t("pipelineMissing"));
								return;
							}
							setPipelineBusy(true);
							setPipelineNote(null);
							void fetch("/api/social/from-pipeline", {
								method: "POST",
								headers: { "Content-Type": "application/json" },
								body: JSON.stringify({
									pipelineId: pipelineId.trim(),
									slug,
									title: planName.trim(),
								}),
							})
								.then(async (res) => {
									const body = (await res.json().catch(() => null)) as {
										error?: string;
										slug?: string;
									} | null;
									if (!res.ok || !body?.slug) {
										setPipelineNote(body?.error || t("createFailed"));
										return;
									}
									router.push(`/social/${body.slug}`);
								})
								.catch(() => setPipelineNote(t("createFailed")))
								.finally(() => setPipelineBusy(false));
						}}
					>
						<p className="text-2 font-semibold text-gray-12 mb-1">
							{t("fromPipelineTitle")}
						</p>
						<p className="text-1 text-gray-11 mb-3">
							{t("fromPipelineBody")}
						</p>
						<input
							value={pipelineId}
							onChange={(event) => setPipelineId(event.target.value)}
							placeholder={t("pipelineIdPlaceholder")}
							className="w-full border border-gray-7 rounded-lg px-3 py-2 text-2 mb-2"
						/>
						<input
							value={planName}
							onChange={(event) => setPlanName(event.target.value)}
							placeholder={t("planNamePlaceholder")}
							className="w-full border border-gray-7 rounded-lg px-3 py-2 text-2 mb-2"
						/>
						<div className="flex items-stretch rounded-lg border border-gray-7 overflow-hidden">
							<span className="flex items-center bg-gray-3 text-gray-11 text-2 px-3 border-r border-gray-7">
								/social/
							</span>
							<input
								value={planSlug}
								onChange={(event) => setPlanSlug(event.target.value)}
								placeholder={t("slugPlaceholder")}
								className="flex-1 px-3 py-2 text-2 outline-none"
							/>
						</div>
						<p className="text-1 text-gray-10 mt-2">
							{slugify(planSlug)
								? `URL: /social/${slugify(planSlug)}`
								: t("slugHint")}
						</p>
						{pipelineNote ? (
							<p className="text-2 text-red-11 mt-2">{pipelineNote}</p>
						) : null}
						<button
							type="submit"
							disabled={pipelineBusy}
							className="mt-3 w-full border border-gray-7 font-semibold py-2.5 rounded-lg disabled:opacity-40"
						>
							{t("savePlanLink")}
						</button>
					</form>
				) : null}
			</div>
		</div>
	);
}
