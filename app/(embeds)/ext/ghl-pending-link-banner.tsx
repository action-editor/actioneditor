import { useTranslations } from "use-intl";
import type { GhlLocationActivation } from "@/lib/ghl/location-activation";

export function GhlPendingLinkBanner({
	activation,
}: {
	activation: GhlLocationActivation | null | undefined;
}) {
	const t = useTranslations("appPages.ghlPendingLink");
	if (!activation?.needed || !activation.installUrl) return null;
	return (
		<div
			className="light"
			style={{
				fontFamily: "var(--font-ui)",
				margin: "12px 0",
				padding: "12px 14px",
				borderRadius: "var(--radius-5)",
				border: "1px solid var(--amber-8)",
				background: "var(--gray-1)",
				color: "var(--orange-12)",
				fontSize: "var(--font-size-13px)",
			}}
		>
			{t.rich("message", { b: (c) => <strong>{c}</strong> })}
			<div style={{ marginTop: 8 }}>
				<a
					href={activation.installUrl}
					target="_blank"
					rel="noopener noreferrer"
					style={{
						display: "inline-block",
						padding: "8px 12px",
						borderRadius: "var(--radius-4)",
						background: "var(--accent-9)",
						color: "var(--on-solid)",
						fontWeight: 500,
						textDecoration: "none",
					}}
				>
					{t("reauthorize")}
				</a>
			</div>
		</div>
	);
}
