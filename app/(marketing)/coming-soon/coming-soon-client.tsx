"use client";

import { publicSite } from "@/lib/site/public-site";
import { useTranslations } from "use-intl";
import { useState, type FormEvent } from "react";

export function ComingSoonClient() {
	const t = useTranslations("publicPages.comingSoon");
	const [email, setEmail] = useState("");
	const [submitted, setSubmitted] = useState(false);

	const handleSubmit = (e: FormEvent) => {
		e.preventDefault();
		if (!email.trim()) return;
		// For now, just show confirmation — wire up to a real backend later
		setSubmitted(true);
	};

	return (
		<div className="cs-page dark">
			{/* Background effects */}
			<div className="cs-bg-glow" />
			<div className="cs-noise" />

			<div className="cs-content">
				{/* Brand */}
				<div className="cs-brand">
					<span className="cs-brand-dot" />
					Content Rewards<span className="cs-brand-accent">AI</span>
				</div>

				{/* Badge */}
				<div className="cs-badge">
					<span className="cs-badge-dot" />
					{t("badge")}
				</div>

				{/* Headline */}
				<h1 className="cs-headline">
					{t.rich("headline", {
						accent: (chunks) => <span className="cs-headline-gradient">{chunks}</span>,
					})}
				</h1>

				{/* Subtext */}
				<p className="cs-subtext">
					{t("subtext")}
				</p>

				{/* Email signup */}
				{!submitted ? (
					<>
						<form className="cs-form" onSubmit={handleSubmit}>
							<input
								type="email"
								className="cs-input"
								placeholder={t("emailPlaceholder")}
								aria-label={t("emailPlaceholder")}
								value={email}
								onChange={(e) => setEmail(e.target.value)}
								required
								id="cs-email-input"
							/>
							<button type="submit" className="cs-submit" id="cs-notify-btn">
								{t("notifyMe")}
							</button>
						</form>
						<p className="cs-form-hint">{t("formHint")}</p>
					</>
				) : (
					<div className="cs-form-hint cs-form-hint-done">
						✓ {t("onTheList")}
					</div>
				)}

				{/* Feature teasers */}
				<div className="cs-features">
					<div className="cs-feature">
						<div className="cs-feature-icon">🎬</div>
						<div className="cs-feature-title">{t("feature1Title")}</div>
						<div className="cs-feature-desc">{t("feature1Desc")}</div>
					</div>
					<div className="cs-feature">
						<div className="cs-feature-icon">💰</div>
						<div className="cs-feature-title">{t("feature2Title")}</div>
						<div className="cs-feature-desc">{t("feature2Desc")}</div>
					</div>
					<div className="cs-feature">
						<div className="cs-feature-icon">🚀</div>
						<div className="cs-feature-title">{t("feature3Title")}</div>
						<div className="cs-feature-desc">{t("feature3Desc")}</div>
					</div>
				</div>
			</div>

			{/* Footer */}
			<footer className="cs-footer">
				<p>© {new Date().getFullYear()} {publicSite().name}.</p>
				{publicSite().supportEmail ? (
					<p style={{ marginTop: '0.25rem' }}>
						<a href={`mailto:${publicSite().supportEmail}`}>{publicSite().supportEmail}</a>
					</p>
				) : null}
			</footer>
		</div>
	);
}
