import { useTranslations } from "use-intl";

export function LocalPrivacyBanner() {
	const t = useTranslations("documentEditor.privacyBanner");
	return (
		<p className="document-banner">
			<strong>{t("badge")}</strong>
			<span>{t("body")}</span>
		</p>
	);
}
