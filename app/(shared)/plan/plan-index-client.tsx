"use client";

import { useRouter } from "@/src/web/navigation";
import { useTranslations } from "use-intl";
import { useCallback, useState } from "react";

const PLAN_ID_RE = /^[a-z0-9][a-z0-9-]{2,63}$/;

function slugify(raw: string): string {
	return raw
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9-]/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
}

export function PlanIndexClient({ brand }: { brand: string }) {
	const t = useTranslations("publicPages.planIndex");
	const router = useRouter();
	const [raw, setRaw] = useState("");
	const [error, setError] = useState<string | null>(null);

	const slug = slugify(raw);
	const isValid = PLAN_ID_RE.test(slug);

	const handleSubmit = useCallback(
		(e: React.FormEvent) => {
			e.preventDefault();
			if (!slug) {
				setError(t("errorEmpty"));
				return;
			}
			if (!isValid) {
				setError(t("errorInvalid"));
				return;
			}
			setError(null);
			router.push(`/plan/${slug}`);
		},
		[slug, isValid, router, t],
	);

	return (
		<div
			data-plan-root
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
						htmlFor="plan-slug"
						className="block text-2 font-semibold text-gray-12 mb-2"
					>
						{t("slugLabel")}
					</label>

					<div className="flex items-stretch gap-0 rounded-lg border border-gray-7 overflow-hidden focus-within:ring-2 focus-within:ring-emerald-8 focus-within:border-emerald-8 transition-shadow mb-1">
						<span className="flex items-center bg-gray-3 text-gray-11 text-2 px-3 select-none border-r border-gray-7 whitespace-nowrap">
							/plan/
						</span>
						<input
							id="plan-slug"
							type="text"
							value={raw}
							onChange={(e) => {
								setRaw(e.target.value);
								setError(null);
							}}
							placeholder="summer-campaign"
							autoFocus
							autoComplete="off"
							spellCheck={false}
							className="flex-1 min-w-0 px-3 py-3 text-2 text-gray-12 bg-gray-1 outline-none"
						/>
					</div>

					{raw && slug && slug !== raw.toLowerCase().trim() && (
						<p className="text-1 text-gray-10 mb-2">
							{t("savedAs")}{" "}
							<span className="font-mono text-gray-11">
								{slug}
							</span>
						</p>
					)}

					{error && (
						<p className="text-1 text-red-11 mb-2">{error}</p>
					)}

					<button
						type="submit"
						disabled={!slug}
						className="mt-4 w-full rounded-lg bg-emerald-9 hover:bg-emerald-10 disabled:opacity-50 disabled:cursor-not-allowed text-white px-5 py-3 text-2 font-semibold transition-colors"
					>
						{t("submit")}
					</button>
				</form>
			</div>
		</div>
	);
}
