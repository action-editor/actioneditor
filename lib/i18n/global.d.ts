import type en from "./messages/en";
import type { Locale } from "./locales";

// Types every t("…") key against the English messages, so a missing or
// misspelt key fails `tsc`.
declare module "use-intl" {
	interface AppConfig {
		Locale: Locale;
		Messages: typeof en;
	}
}
