"use client";

/**
 * Generate with a connected AI account: a model from `/api/providers/<id>/models`, a form drawn
 * from that model's `fields`, the vendor's own price when it gives one, then the job, which
 * keeps running when the panel is closed (provider-jobs.ts) and lists its files when done.
 *
 * The job runs on the person's own account with the vendor and is billed there; the form says
 * so, and a finished file says when it may not be used to train models.
 */

import { AlertCircle, Loader2, Music, RefreshCw, Sparkles, X } from "lucide-react";
import { useLocale, useTranslations } from "use-intl";
import { type ReactNode, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ProviderBrowseKind, ProviderModel, ProviderModelField } from "@/lib/generators/types";
import { LibraryFilePicker } from "../LibraryFilePicker";
import {
	fetchEstimate,
	fetchModels,
	type ListedProvider,
	ProviderApiError,
	type ProviderEstimate,
	startGeneration,
} from "./provider-api";
import {
	carryFormValues,
	formInput,
	initialFormValues,
	isMediaField,
	listedModels,
	type ProviderFieldIssue,
	type ProviderFormValue,
	type ProviderFormValues,
	validateForm,
} from "./provider-form";
import { type ProviderJob, useProviderJobsStore } from "./provider-jobs";
import { BUTTON_PRIMARY, BUTTON_QUIET, FIELD_CLASS, ProviderAddToTimeline, useProviderLabels } from "./provider-ui";
import { type PickedBrowseItem, ProviderBrowseGrid } from "./ProviderBrowseGrid";

type Picked = { name: string; thumbnailUrl?: string };

function newIdempotencyKey(): string {
	try {
		return crypto.randomUUID();
	} catch {
		return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
	}
}

export function ProviderGenerate({ provider, onNotConnected }: { provider: ListedProvider; onNotConnected?: () => void }) {
	const t = useTranslations("providerPanel");
	const locale = useLocale();
	const { fieldLabel, kindLabel } = useProviderLabels();
	const formId = useId();
	const [models, setModels] = useState<ProviderModel[] | null>(null);
	const [modelsError, setModelsError] = useState<string | null>(null);
	const [reload, setReload] = useState(0);
	const [modelId, setModelId] = useState("");
	const [values, setValues] = useState<ProviderFormValues>({});
	const [picked, setPicked] = useState<Record<string, Picked>>({});
	const [openPicker, setOpenPicker] = useState<string | null>(null);
	const [showIssues, setShowIssues] = useState(false);
	const [estimate, setEstimate] = useState<{ state: "idle" } | { state: "busy" } | { state: "done"; value: ProviderEstimate | null } | { state: "error"; message: string }>({ state: "idle" });
	const [submitting, setSubmitting] = useState(false);
	const [status, setStatus] = useState<{ tone: "ok" | "error"; text: string } | null>(null);
	const idempotencyKey = useRef(newIdempotencyKey());
	const notConnectedRef = useRef(onNotConnected);
	notConnectedRef.current = onNotConnected;

	// biome-ignore lint/correctness/useExhaustiveDependencies: `reload` is the Try again button.
	useEffect(() => {
		const controller = new AbortController();
		setModels(null);
		setModelsError(null);
		fetchModels(provider.id, { signal: controller.signal })
			.then((list) => {
				const listed = listedModels(list);
				setModels(listed);
				setModelId((current) => (listed.some((m) => m.id === current) ? current : (listed[0]?.id ?? "")));
				setValues(initialFormValues(listed[0]?.fields ?? []));
				setPicked({});
			})
			.catch((err: unknown) => {
				if (controller.signal.aborted) return;
				if (err instanceof ProviderApiError && err.notConnected) notConnectedRef.current?.();
				setModelsError(err instanceof Error && err.message ? err.message : t("form.modelsFailed"));
			});
		return () => controller.abort();
	}, [provider.id, reload, t]);

	const model = useMemo(() => models?.find((m) => m.id === modelId) ?? null, [models, modelId]);
	const fields = model?.fields ?? [];
	const issues = useMemo(() => validateForm(fields, values), [fields, values]);

	const chooseModel = (id: string) => {
		const next = models?.find((m) => m.id === id);
		if (!next) return;
		const kept = carryFormValues(fields, values, next.fields);
		setModelId(id);
		setValues(kept);
		setPicked((current) => Object.fromEntries(Object.entries(current).filter(([key]) => kept[key] === values[key] && kept[key])));
		setOpenPicker(null);
		setShowIssues(false);
		setEstimate({ state: "idle" });
		setStatus(null);
	};

	const setValue = (key: string, value: ProviderFormValue) => {
		setValues((current) => ({ ...current, [key]: value }));
		setEstimate({ state: "idle" });
		setStatus(null);
	};

	const issueText = (field: ProviderModelField, issue: ProviderFieldIssue): string => {
		const text = field.type === "text" || field.type === "textarea";
		switch (issue.code) {
			case "required":
				return t(isMediaField(field) || field.type === "browse" ? "form.issue.choose" : "form.issue.required");
			case "number":
				return t("form.issue.number");
			case "min":
				return t(text ? "form.issue.minLength" : "form.issue.min", { min: issue.min });
			case "max":
				return t(text ? "form.issue.maxLength" : "form.issue.max", { max: issue.max });
			default:
				return t("form.issue.option");
		}
	};

	const firstIssueFocus = () => {
		const key = fields.find((f) => issues[f.key])?.key;
		if (!key) return;
		requestAnimationFrame(() => document.getElementById(`${formId}-${key}`)?.focus());
	};

	const checkPrice = async () => {
		if (!model) return;
		if (Object.keys(issues).length > 0) {
			setShowIssues(true);
			firstIssueFocus();
			return;
		}
		setEstimate({ state: "busy" });
		try {
			const value = await fetchEstimate(provider.id, { model: model.id, input: formInput(fields, values) });
			setEstimate({ state: "done", value });
		} catch (err) {
			if (err instanceof ProviderApiError && err.notConnected) notConnectedRef.current?.();
			setEstimate({ state: "error", message: err instanceof Error && err.message ? err.message : t("form.priceFailed") });
		}
	};

	const submit = async () => {
		if (!model || submitting) return;
		if (Object.keys(issues).length > 0) {
			setShowIssues(true);
			setStatus({ tone: "error", text: t("form.fixFirst") });
			firstIssueFocus();
			return;
		}
		setSubmitting(true);
		setStatus(null);
		try {
			const { jobId } = await startGeneration(provider.id, {
				model: model.id,
				input: formInput(fields, values),
				idempotencyKey: idempotencyKey.current,
			});
			useProviderJobsStore.getState().add({
				jobId,
				provider: provider.id,
				providerLabel: provider.label,
				model: model.id,
				modelLabel: model.label || model.id,
				output: model.output,
				trainingExcluded: provider.descriptor.outputPolicy?.trainingExcluded !== false,
			});
			// The next press is a new request, not a repeat of this one.
			idempotencyKey.current = newIdempotencyKey();
			setShowIssues(false);
			setStatus({ tone: "ok", text: t("form.started", { provider: provider.label }) });
		} catch (err) {
			if (err instanceof ProviderApiError && err.notConnected) notConnectedRef.current?.();
			setStatus({ tone: "error", text: err instanceof Error && err.message ? err.message : t("form.startFailed") });
		} finally {
			setSubmitting(false);
		}
	};

	const browseKindOf = (field: ProviderModelField): ProviderBrowseKind => {
		const found = provider.descriptor.browse.find((k) => k.kind === field.browseKind);
		return found ?? { kind: field.browseKind ?? field.key, label: field.label, media: "none", importable: false, pickable: true };
	};

	const control = (field: ProviderModelField) => {
		const id = `${formId}-${field.key}`;
		const label = fieldLabel(field);
		const issue = showIssues ? issues[field.key] : undefined;
		const describedBy = [field.help ? `${id}-help` : "", issue ? `${id}-issue` : ""].filter(Boolean).join(" ") || undefined;
		const common = { id, "aria-invalid": issue ? true : undefined, "aria-describedby": describedBy, "aria-required": field.required || undefined } as const;
		const value = values[field.key];
		const mark = field.required ? (
			<span aria-hidden className="text-red-11">
				{" *"}
			</span>
		) : null;
		const notes = (
			<>
				{field.help ? (
					<p id={`${id}-help`} className="text-11px text-text-secondary">
						{field.help}
					</p>
				) : null}
				{issue ? (
					<p id={`${id}-issue`} className="text-11px text-red-11">
						{issueText(field, issue)}
					</p>
				) : null}
			</>
		);

		if (field.type === "boolean") {
			return (
				<div key={field.key} className="space-y-1">
					<label htmlFor={id} className="flex min-h-6 items-center gap-2 text-2 text-text-primary">
						<input id={id} type="checkbox" checked={value === true} aria-describedby={describedBy} onChange={(e) => setValue(field.key, e.target.checked)} />
						{label}
					</label>
					{notes}
				</div>
			);
		}

		if (isMediaField(field) || field.type === "browse") {
			const chosen = typeof value === "string" && value ? picked[field.key] : undefined;
			const open = openPicker === field.key;
			const kind = field.type === "browse" ? browseKindOf(field) : null;
			return (
				// biome-ignore lint/a11y/useSemanticElements: a fieldset's legend cannot sit beside the buttons as this label does.
				<div key={field.key} role="group" aria-labelledby={`${id}-label`} className="space-y-1.5">
					<p id={`${id}-label`} className="text-1 text-text-secondary">
						{label}
						{mark}
					</p>
					<div className="flex flex-wrap items-center gap-2">
						{chosen?.thumbnailUrl ? (
							<img src={chosen.thumbnailUrl} alt="" referrerPolicy="no-referrer" className="h-9 w-9 shrink-0 rounded object-cover" />
						) : null}
						{typeof value === "string" && value ? (
							<span className="min-w-0 max-w-full truncate text-2 text-text-primary" data-provider-picked={field.key}>
								{chosen?.name ?? value}
							</span>
						) : (
							<span className="text-2 text-text-secondary">{t("form.nothingChosen")}</span>
						)}
						{/* A button takes no aria-required or aria-invalid: the group's label carries the mark, the note the problem. */}
						<button
							id={id}
							aria-describedby={describedBy}
							type="button"
							className={BUTTON_QUIET}
							aria-expanded={open}
							onClick={() => setOpenPicker(open ? null : field.key)}
						>
							{field.type === "browse"
								? t(value ? "form.change" : "form.chooseFromAccount", { provider: provider.label })
								: t(value ? "form.change" : "form.chooseFromLibrary")}
						</button>
						{value && !field.required ? (
							<button
								type="button"
								className={BUTTON_QUIET}
								aria-label={t("named", { action: t("form.remove"), name: label })}
								onClick={() => {
									setValue(field.key, "");
									setPicked(({ [field.key]: _gone, ...rest }) => rest);
								}}
							>
								{t("form.remove")}
							</button>
						) : null}
					</div>
					{notes}
					{open && kind ? (
						<div className="rounded-lg border border-border bg-background-secondary p-2.5" data-provider-picker={field.key}>
							<div className="mb-2 flex items-center justify-between gap-2">
								<p className="text-1 font-semibold text-text-primary">{t("form.pickerTitle", { field: label })}</p>
								<button type="button" className={BUTTON_QUIET} onClick={() => setOpenPicker(null)}>
									<X size={12} aria-hidden />
									{t("form.closePicker")}
								</button>
							</div>
							<ProviderBrowseGrid
								providerId={provider.id}
								providerLabel={provider.label}
								kind={kind}
								kindLabel={kindLabel(provider.id, kind)}
								pickedId={typeof value === "string" ? value : undefined}
								onNotConnected={onNotConnected}
								onPick={(item: PickedBrowseItem) => {
									setValue(field.key, item.id);
									setPicked((current) => ({ ...current, [field.key]: { name: item.name, thumbnailUrl: item.thumbnailUrl } }));
									setOpenPicker(null);
									requestAnimationFrame(() => document.getElementById(id)?.focus());
								}}
							/>
						</div>
					) : null}
					{open && isMediaField(field) ? (
						<LibraryFilePicker
							embedded
							title={t("form.pickerTitle", { field: label })}
							accept={[field.type]}
							multiple={false}
							onClose={() => setOpenPicker(null)}
							onPick={(files) => {
								const first = files[0];
								if (!first?.url) return;
								setValue(field.key, first.url);
								setPicked((current) => ({ ...current, [field.key]: { name: first.name } }));
								setOpenPicker(null);
							}}
						/>
					) : null}
				</div>
			);
		}

		let input: ReactNode;
		if (field.type === "select") {
			input = (
				<select {...common} className={FIELD_CLASS} value={typeof value === "string" ? value : ""} onChange={(e) => setValue(field.key, e.target.value)}>
					{field.required && (field.options ?? []).some((o) => o.value === value) ? null : <option value="">{t("form.selectNone")}</option>}
					{(field.options ?? []).map((option) => (
						<option key={option.value} value={option.value}>
							{option.label || option.value}
						</option>
					))}
				</select>
			);
		} else if (field.type === "number") {
			input = (
				<input
					{...common}
					type="number"
					inputMode="decimal"
					min={field.min}
					max={field.max}
					className={FIELD_CLASS}
					value={value === null || value === undefined ? "" : String(value)}
					onChange={(e) => setValue(field.key, e.target.value === "" ? null : Number.isFinite(e.target.valueAsNumber) ? e.target.valueAsNumber : e.target.value)}
				/>
			);
		} else if (field.type === "textarea") {
			input = (
				<textarea {...common} rows={4} className={FIELD_CLASS} value={typeof value === "string" ? value : ""} onChange={(e) => setValue(field.key, e.target.value)} />
			);
		} else {
			input = (
				<input {...common} type="text" className={FIELD_CLASS} value={typeof value === "string" ? value : String(value ?? "")} onChange={(e) => setValue(field.key, e.target.value)} />
			);
		}
		return (
			<div key={field.key} className="space-y-1">
				<label htmlFor={id} className="block text-1 text-text-secondary">
					{label}
					{mark}
				</label>
				{input}
				{notes}
			</div>
		);
	};

	return (
		<div className="flex min-w-0 flex-col gap-4" data-provider-generate={provider.id}>
			{modelsError ? (
				<div role="alert" className="flex flex-col items-center gap-2 py-8 text-center">
					<p className="max-w-sm text-1 text-red-11">{modelsError}</p>
					<button type="button" className={BUTTON_QUIET} onClick={() => setReload((n) => n + 1)}>
						<RefreshCw size={12} aria-hidden />
						{t("tryAgain")}
					</button>
				</div>
			) : models === null ? (
				<p role="status" className="flex items-center justify-center gap-2 py-10 text-1 text-text-secondary">
					<Loader2 size={14} className="animate-spin" aria-hidden />
					{t("form.loadingModels", { provider: provider.label })}
				</p>
			) : models.length === 0 ? (
				<p className="py-8 text-center text-1 text-text-secondary">{t("form.noModels", { provider: provider.label })}</p>
			) : (
				<form
					className="flex flex-col gap-3"
					noValidate
					onSubmit={(e) => {
						e.preventDefault();
						void submit();
					}}
				>
					<div className="space-y-1">
						<label htmlFor={`${formId}-model`} className="block text-1 text-text-secondary">
							{t("form.model")}
						</label>
						<select id={`${formId}-model`} className={FIELD_CLASS} value={modelId} onChange={(e) => chooseModel(e.target.value)} data-provider-model>
							{models.map((m) => (
								<option key={m.id} value={m.id}>
									{`${m.label || m.id} · ${t(`output.${m.output === "image" || m.output === "audio" ? m.output : "video"}`)}`}
								</option>
							))}
						</select>
						{model?.about ? <p className="text-11px text-text-secondary">{model.about}</p> : null}
					</div>

					{fields.map((field) => control(field))}

					<p className="rounded-lg border border-border bg-background/40 px-2.5 py-2 text-11px leading-relaxed text-text-secondary" data-provider-own-account>
						{t("form.ownAccount", { provider: provider.label })}
					</p>

					<div className="flex flex-wrap items-center gap-2">
						<button type="submit" className={BUTTON_PRIMARY} disabled={submitting} data-provider-submit>
							{submitting ? <Loader2 size={13} className="animate-spin" aria-hidden /> : <Sparkles size={13} aria-hidden />}
							{t(submitting ? "form.starting" : "form.generate", { provider: provider.label })}
						</button>
						<button type="button" className={BUTTON_QUIET} onClick={() => void checkPrice()} disabled={estimate.state === "busy"} data-provider-estimate>
							{estimate.state === "busy" ? <Loader2 size={12} className="animate-spin" aria-hidden /> : null}
							{t("form.checkPrice")}
						</button>
					</div>

					<div role="status" aria-live="polite" className="min-h-4 space-y-1">
						{estimate.state === "done" ? (
							<p className="text-11px text-text-secondary" data-provider-price>
								{estimate.value
									? t("form.price", {
											provider: provider.label,
											amount: estimate.value.amount.toLocaleString(locale, { maximumFractionDigits: 4 }),
											unit: estimate.value.unit,
										})
									: t("form.noPrice", { provider: provider.label })}
							</p>
						) : null}
						{estimate.state === "error" ? <p className="text-11px text-red-11">{estimate.message}</p> : null}
						{status ? (
							<p className={`text-11px ${status.tone === "error" ? "text-red-11" : "text-text-secondary"}`} data-provider-form-status={status.tone}>
								{status.text}
							</p>
						) : null}
					</div>
				</form>
			)}

			<ProviderJobsList providerId={provider.id} />
		</div>
	);
}

/** What this session made with one provider: running jobs with their progress, then their files. */
export function ProviderJobsList({ providerId }: { providerId: string }) {
	const t = useTranslations("providerPanel");
	const all = useProviderJobsStore((s) => s.jobs);
	const dismiss = useProviderJobsStore((s) => s.dismiss);
	const jobs = useMemo(() => all.filter((j) => j.provider === providerId), [all, providerId]);
	if (jobs.length === 0) return null;
	return (
		<section aria-label={t("jobs.heading")} className="space-y-2 border-t border-border pt-3" data-provider-jobs>
			<h3 className="text-1 font-semibold text-text-primary">{t("jobs.heading")}</h3>
			<ul className="flex flex-col gap-2">
				{jobs.map((job) => (
					<JobRow key={job.jobId} job={job} onDismiss={() => dismiss(job.jobId)} />
				))}
			</ul>
		</section>
	);
}

function JobRow({ job, onDismiss }: { job: ProviderJob; onDismiss: () => void }) {
	const t = useTranslations("providerPanel");
	const percent = typeof job.progress === "number" ? Math.round(job.progress * 100) : null;
	return (
		<li className="space-y-2 rounded-lg border border-border bg-background/40 p-2.5" data-provider-job={job.jobId} data-provider-job-status={job.status}>
			<div className="flex items-start justify-between gap-2">
				<div className="min-w-0">
					<p className="truncate text-11px font-semibold text-text-primary">{job.modelLabel}</p>
					<p className="text-11px text-text-secondary" role="status">
						{job.status === "running"
							? percent === null
								? t("jobs.running", { provider: job.providerLabel })
								: t("jobs.runningPct", { provider: job.providerLabel, pct: percent })
							: job.status === "done"
								? t("jobs.done", { count: job.files?.length ?? 0 })
								: t("jobs.failed")}
					</p>
				</div>
				{job.status === "running" ? (
					<Loader2 size={14} className="mt-0.5 shrink-0 animate-spin text-text-secondary" aria-hidden />
				) : (
					<button
						type="button"
						onClick={onDismiss}
						aria-label={t("named", { action: t("jobs.dismiss"), name: job.modelLabel })}
						title={t("jobs.dismiss")}
						className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-background-elevated hover:text-text-primary"
					>
						<X size={13} aria-hidden />
					</button>
				)}
			</div>
			{job.status === "running" ? (
				<div
					role="progressbar"
					aria-label={t("jobs.progress", { name: job.modelLabel })}
					aria-valuemin={0}
					aria-valuemax={100}
					{...(percent === null ? {} : { "aria-valuenow": percent })}
					className="h-1.5 overflow-hidden rounded-full bg-background-elevated"
				>
					<div className={`h-full rounded-full bg-primary ${percent === null ? "w-1/3 animate-pulse" : ""}`} style={percent === null ? undefined : { width: `${percent}%` }} />
				</div>
			) : null}
			{job.status === "error" ? (
				<p className="flex items-start gap-1.5 text-11px text-red-11">
					<AlertCircle size={12} className="mt-0.5 shrink-0" aria-hidden />
					{job.error || t("jobs.failedNoReason", { provider: job.providerLabel })}
				</p>
			) : null}
			{job.status === "done" && (job.files?.length ?? 0) > 0 ? (
				<>
					<ul className="grid grid-cols-1 gap-2 sm:grid-cols-2">
						{(job.files ?? []).map((file) => (
							<li key={file.url} className="flex min-w-0 flex-col gap-1.5 rounded-md border border-border p-2" data-provider-result>
								{file.mediaType === "image" ? (
									<img src={file.url} alt={file.name} loading="lazy" className="max-h-48 w-full rounded object-contain" />
								) : file.mediaType === "video" ? (
									// biome-ignore lint/a11y/useMediaCaption: a generated clip has no caption track.
									<video src={file.url} controls preload="metadata" playsInline aria-label={file.name} className="max-h-48 w-full rounded bg-black" />
								) : (
									<div className="flex items-center gap-2">
										<Music size={14} className="shrink-0 text-text-secondary" aria-hidden />
										{/* biome-ignore lint/a11y/useMediaCaption: a generated sound has no caption track. */}
										<audio src={file.url} controls preload="none" aria-label={file.name} className="h-8 min-w-0 flex-1" />
									</div>
								)}
								<p className="truncate text-11px text-text-primary" title={file.name}>
									{file.name}
								</p>
								<ProviderAddToTimeline file={file} />
							</li>
						))}
					</ul>
					<p className="text-11px text-text-secondary" data-provider-made-with>
						{job.trainingExcluded ? t("jobs.madeWithNoTraining", { provider: job.providerLabel }) : t("jobs.madeWith", { provider: job.providerLabel })}
					</p>
				</>
			) : null}
			{job.status === "done" && (job.files?.length ?? 0) === 0 ? (
				<p className="text-11px text-text-secondary">{t("jobs.noFiles")}</p>
			) : null}
		</li>
	);
}
