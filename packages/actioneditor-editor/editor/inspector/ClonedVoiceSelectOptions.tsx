"use client";

import { useTranslations } from "use-intl";
import React, { useEffect } from "react";
import { useClonedVoicesStore } from "../../stores/cloned-voices-store";

/** Renders `<option>` groups for owned/shared clones inside a `<select>`. */
export function ClonedVoiceSelectOptions() {
	const t = useTranslations("inspector.clonedVoiceSelectOptions");
	const { voices, loaded, fetchVoices } = useClonedVoicesStore();

	useEffect(() => {
		if (!loaded) void fetchVoices();
	}, [loaded, fetchVoices]);

	const owned = voices.filter((v) => !v.shared);
	const shared = voices.filter((v) => v.shared);

	return (
		<>
			{owned.length > 0 ? (
				<optgroup label={t("myClonedVoices")}>
					{owned.map((v) => (
						<option key={v.id} value={v.id}>
							{v.name}
						</option>
					))}
				</optgroup>
			) : null}
			{shared.length > 0 ? (
				<optgroup label={t("sharedWithYou")}>
					{shared.map((v) => (
						<option key={v.id} value={v.id}>
							{v.name}
						</option>
					))}
				</optgroup>
			) : null}
		</>
	);
}
