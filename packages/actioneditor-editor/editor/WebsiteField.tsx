"use client";

import { Input } from "@actioneditor/ui";
import { useEffect, useId, useImperativeHandle, useState } from "react";
import { useTranslations } from "use-intl";
import { loadBusiness, saveBusiness, WebsiteRefused } from "@/lib/business/client";

export interface WebsiteFieldHandle {
	/** Saves the address when it was changed. False when it needs the person first. */
	save(): Promise<boolean>;
}

/** The person's website, and what is done with it. */
export function WebsiteField({ ref }: { ref?: React.Ref<WebsiteFieldHandle> }) {
	const t = useTranslations("business.website");
	const id = useId();
	const [kept, setKept] = useState("");
	const [text, setText] = useState("");
	const [lookedUp, setLookedUp] = useState(false);
	const [problem, setProblem] = useState<"wrong" | "failed" | null>(null);

	useEffect(() => {
		let gone = false;
		loadBusiness()
			.then(({ profile, canLookUp }) => {
				if (gone) return;
				setKept(profile.website);
				setText((typed) => typed || profile.website);
				setLookedUp(canLookUp);
			})
			.catch(() => undefined);
		return () => {
			gone = true;
		};
	}, []);

	const save = async (): Promise<boolean> => {
		setProblem(null);
		if (text.trim() === kept) return true;
		try {
			const { profile } = await saveBusiness({ website: text.trim() });
			setKept(profile.website);
			setText(profile.website);
			return true;
		} catch (e) {
			setProblem(e instanceof WebsiteRefused ? "wrong" : "failed");
			return false;
		}
	};
	useImperativeHandle(ref, () => ({ save }));

	return (
		<div className="flex flex-col gap-1">
			<label htmlFor={id} className="text-2 text-text-primary">
				{t("label")}
			</label>
			<Input
				id={id}
				type="text"
				inputMode="url"
				autoComplete="url"
				autoCapitalize="none"
				spellCheck={false}
				placeholder="example.com"
				value={text}
				aria-invalid={problem === "wrong" || undefined}
				aria-describedby={problem ? `${id}-problem` : lookedUp ? `${id}-about` : undefined}
				onChange={(e) => {
					setText(e.target.value);
					setProblem(null);
				}}
			/>
			{problem ? (
				<p id={`${id}-problem`} role="alert" className="text-1 text-red-11">
					{t(problem)}
				</p>
			) : null}
			{lookedUp ? (
				<p id={`${id}-about`} className="text-1 text-text-secondary">
					{t("about")}
				</p>
			) : null}
		</div>
	);
}
