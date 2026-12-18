"use client";

import { useEffect, useRef, useState } from "react";

const INPUT_CLASS =
	"w-full bg-background border border-border rounded-md px-3 py-2 text-2 text-text-primary placeholder:text-text-muted focus:outline-none focus:border-primary/50";

export function CollabField({
	fieldId,
	value,
	onChange,
	readOnly,
	multiline,
}: {
	fieldId: string;
	value: string;
	onChange: (next: string) => void;
	readOnly?: boolean;
	multiline?: boolean;
}) {
	const ref = useRef<HTMLTextAreaElement | HTMLInputElement | null>(null);
	const [local, setLocal] = useState(value);
	useEffect(() => {
		setLocal(value);
	}, [value]);

	const shared = {
		ref: ref as never,
		className: INPUT_CLASS,
		value: local,
		readOnly,
		disabled: readOnly,
		onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
			setLocal(e.target.value);
			onChange(e.target.value);
		},
		"data-collab-field": fieldId,
	};

	return (
		<div className="relative">
			{multiline ? <textarea {...shared} rows={3} /> : <input {...shared} type="text" />}
		</div>
	);
}
