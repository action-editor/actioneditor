"use client";

export function ModalTabs<T extends string>({
	label,
	tabs,
	value,
	onChange,
	tourPrefix,
}: {
	label: string;
	tabs: ReadonlyArray<{ id: T; label: string }>;
	value: T;
	onChange: (id: T) => void;
	tourPrefix: string;
}) {
	return (
		<div role="tablist" aria-label={label} className="flex gap-1 p-1 bg-muted rounded-md">
			{tabs.map((tab) => (
				<button
					key={tab.id}
					type="button"
					role="tab"
					aria-selected={value === tab.id}
					data-tour={`${tourPrefix}-${tab.id}`}
					onClick={() => onChange(tab.id)}
					className={`flex-1 px-3 py-1.5 text-2 font-medium rounded-sm transition-colors ${
						value === tab.id
							? "bg-background text-foreground shadow-sm"
							: "text-muted-foreground hover:text-foreground"
					}`}
				>
					{tab.label}
				</button>
			))}
		</div>
	);
}
