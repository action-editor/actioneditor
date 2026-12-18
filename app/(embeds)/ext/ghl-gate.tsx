import Link from "@/src/web/link";
import { useTranslations } from "use-intl";
import { plansOnSale } from "@/lib/plan/tiers";
// The gate also renders in the browser: the link helper comes from the file
// with no server code in it, and the session file gives only a type.
import type { GhlEditorSessionReason } from "@/lib/ghl/editor-session";
import { ghlContextQs } from "@/lib/ghl/ext-helpers";
import { LightScope } from "@/app/(embeds)/ext/light-scope";

const box: React.CSSProperties = {
	fontFamily: "var(--font-ui)",
	maxWidth: 640,
	margin: "40px auto",
	padding: 24,
	border: "1px solid var(--gray-5)",
	borderRadius: "var(--radius-5)",
	background: "var(--gray-1)",
};
const title: React.CSSProperties = { fontSize: "var(--font-size-5)", fontWeight: 700, margin: 0, color: "var(--gray-12)" };
const body: React.CSSProperties = { fontSize: "var(--font-size-2)", color: "var(--gray-12)", marginTop: 12 };
const btn: React.CSSProperties = {
	display: "inline-block",
	marginTop: 16,
	marginRight: 10,
	padding: "10px 18px",
	borderRadius: "var(--radius-4)",
	background: "var(--accent-9)",
	color: "var(--on-solid)",
	fontSize: "var(--font-size-2)",
	fontWeight: 500,
	textDecoration: "none",
};

type GhlGateProps = {
	reason: GhlEditorSessionReason;
	locationId?: string;
	companyId?: string;
};

export function GhlGate(props: GhlGateProps) {
	return (
		<LightScope>
			<GhlGateBody {...props} />
		</LightScope>
	);
}

function GhlGateBody({ reason, locationId, companyId }: GhlGateProps) {
	const t = useTranslations("publicPages.extGhlGate");
	const settingsHref = `/ext/settings${ghlContextQs({
		location_id: locationId,
		company_id: companyId,
	})}`;

	if (reason === "no_cookie") {
		return (
			<div style={box}>
				<h1 style={title}>{t("signInTitle")}</h1>
				<p style={body}>{t("signInBody")}</p>
				<Link href={settingsHref} style={btn}>
					{t("openSettings")}
				</Link>
			</div>
		);
	}

	if (reason === "forbidden_location") {
		return (
			<div style={box}>
				<h1 style={title}>{t("notLinkedTitle")}</h1>
				<p style={body}>{t("notLinkedBody")}</p>
				<Link href={settingsHref} style={btn}>
					{t("openSettings")}
				</Link>
			</div>
		);
	}

	return (
		<div style={box}>
			<h1 style={title}>{t("noAccessTitle")}</h1>
			<p style={body}>{t(plansOnSale() ? "noAccessBody" : "noAccessBodyNoPlans")}</p>
			{/* Nothing on sale since 2026-12-11 (lib/plan/tiers.ts UPGRADE_TIERS): no plans to see. */}
			{plansOnSale() ? (
				<a href="/upgrade" style={btn}>
					{t("seePlans")}
				</a>
			) : null}
			<Link href={settingsHref} style={{ ...btn, background: "var(--gray-12)" }}>
				{t("openSettings")}
			</Link>
		</div>
	);
}
