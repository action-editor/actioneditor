"use client";
/**
 * A seed box: blank draws a new random take each time, a number repeats one (lib/image/seed.ts).
 * Shared by Generate Image, the video window's Storyline and Street Interview, so a person, the AI
 * chat or an MCP caller reads the same thing everywhere. The window says what the seed does there
 * (`hint`) and, when it knows, the seed its last result was drawn with (`last`).
 */
import { useTranslations } from "use-intl";
import { SEED_MAX, seedFromText } from "@/lib/image/seed";

export function SeedField({
	id,
	value,
	onChange,
	hint,
	last,
	lastLabel,
}: {
	/** Unique on the page: the hint is tied to the box by it. */
	id: string;
	value: string;
	onChange: (next: string) => void;
	hint: string;
	last?: number | null;
	/** "Last picture: {seed}" or the window's own words. */
	lastLabel?: string;
}) {
	const t = useTranslations("generate.image.seed");
	const { wrong } = seedFromText(value);
	return (
		<div className="space-y-1.5">
			<div className="flex items-center gap-2">
				<input
					id={id}
					type="text"
					inputMode="numeric"
					autoComplete="off"
					value={value}
					onChange={(e) => onChange(e.target.value)}
					placeholder={t("random")}
					aria-label={t("title")}
					aria-invalid={wrong}
					aria-describedby={`${id}-hint`}
					className="w-36 text-12px px-2 py-1 rounded border border-border bg-background text-text-primary tabular-nums"
				/>
				{value ? (
					<button
						type="button"
						onClick={() => onChange("")}
						className="rounded border border-border px-2 py-1 text-11px text-text-primary"
					>
						{t("useRandom")}
					</button>
				) : null}
			</div>
			<p id={`${id}-hint`} className={`text-10px leading-relaxed ${wrong ? "text-red-11" : "text-text-muted"}`}>
				{wrong ? t("wrong", { max: String(SEED_MAX) }) : hint}
			</p>
			{last && String(last) !== value.trim() ? (
				<div className="flex items-center gap-2">
					<span className="text-10px text-text-muted tabular-nums">{lastLabel ?? t("last", { seed: String(last) })}</span>
					<button
						type="button"
						onClick={() => onChange(String(last))}
						className="rounded border border-border px-2 py-0.5 text-10px text-text-primary"
					>
						{t("useLast")}
					</button>
				</div>
			) : null}
		</div>
	);
}

/** The collapsed line's text: the seed, or "Random". */
export function useSeedSummary(value: string): { text: string; wrong: boolean } {
	const t = useTranslations("generate.image.seed");
	const { wrong } = seedFromText(value);
	return { text: value.trim() || t("random"), wrong };
}
