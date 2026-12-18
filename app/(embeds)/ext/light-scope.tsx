/**
 * Keeps what it wraps in the light theme. HighLevel is light-only, so the
 * pages shown inside it stay light even when the person chose dark mode; the
 * colours still come from the theme (app/theme), so a rebrand reaches them.
 *
 * It fills the HighLevel layout's scrolling column (src/routes/ext/route.tsx)
 * with the light page background, as a flex column like that column itself, so
 * the page inside lays out as it would without it.
 */
export function LightScope({ children }: { children: React.ReactNode }) {
	return (
		<div
			className="light"
			style={{
				flex: 1,
				display: "flex",
				flexDirection: "column",
				background: "var(--color-page-background)",
				color: "var(--gray-12)",
				colorScheme: "light",
			}}
		>
			{children}
		</div>
	);
}
