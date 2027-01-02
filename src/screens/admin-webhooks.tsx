import { useCallback, useEffect, useState } from "react";
import type { ActionModule, ModuleVariable, TriggerModule, WorkflowModules } from "@/integrations/highlevel-workflows/modules";
import { CARD, CODE, LINK, MUTED, SECONDARY } from "@/src/screens/install-setup";

/**
 * Admin → Webhooks: how this site's HighLevel workflow triggers and actions
 * are set up (integrations/highlevel-workflows), who does what, and every
 * entry to make in the marketplace app's developer portal, with copy buttons.
 * Data from /api/setup/webhooks. In English, like the Machines panel.
 */

interface WebhooksView {
	site: string;
	secretSet: boolean;
	appIdSet: boolean;
	modules: WorkflowModules;
	recentRefused: Array<{ key: string; locationId: string | null; error: string | null; createdAt: string }>;
	runs24h: { ok: number; failed: number };
}

const PORTAL = "https://marketplace.gohighlevel.com";

export function Copy({ text, label = "Copy" }: { text: string; label?: string }) {
	const [done, setDone] = useState(false);
	return (
		<button
			type="button"
			className={`${SECONDARY} shrink-0 !px-2 !py-0.5 !text-1`}
			onClick={() => {
				void navigator.clipboard.writeText(text).then(() => {
					setDone(true);
					setTimeout(() => setDone(false), 1500);
				});
			}}
		>
			{done ? "Copied" : label}
		</button>
	);
}

function Row({ label, value }: { label: string; value: string }) {
	return (
		<div className="flex flex-wrap items-center gap-2 text-2">
			<span className="w-32 shrink-0 text-gray-11">{label}</span>
			<code className={`${CODE} min-w-0 break-all`}>{value}</code>
			<Copy text={value} />
		</div>
	);
}

function JsonBlock({ label, value }: { label: string; value: unknown }) {
	const text = JSON.stringify(value, null, 2);
	return (
		<div className="text-2">
			<div className="flex items-center gap-2">
				<span className="text-gray-11">{label}</span>
				<Copy text={text} />
			</div>
			<pre className="mt-1 max-h-60 overflow-auto rounded-md bg-gray-a3 p-2 font-mono text-1 text-gray-12">{text}</pre>
		</div>
	);
}

function Choices({ options, url, shows }: { options?: { label: string; value: string }[]; url?: string; shows?: string[] }) {
	if (url)
		return (
			<span>
				It shows {shows?.join(", ")}. URL: <code className={CODE}>{url}</code> <Copy text={url} /> Add the header here too.
			</span>
		);
	if (options?.length)
		return (
			<span>
				Constants: {options.map((o) => `${o.label} = ${o.value}`).join(", ")}{" "}
				<Copy text={options.map((o) => `${o.label}\t${o.value}`).join("\n")} />
			</span>
		);
	return null;
}

function Variables({ variables }: { variables: ModuleVariable[] }) {
	return (
		<div className="text-2">
			<p className="text-gray-11">Custom variables (what later steps of a workflow can use: name, reference, type)</p>
			<ul className="mt-1 list-disc space-y-1 pl-5">
				{variables.map((v) => (
					<li key={v.reference}>
						“{v.name}”, <code className={CODE}>{v.reference}</code>, {v.type}
					</li>
				))}
			</ul>
		</div>
	);
}

function TriggerEntry({ t, header }: { t: TriggerModule; header: string }) {
	return (
		<details className="rounded-md border border-gray-a4 p-3">
			<summary className="cursor-pointer text-2 font-medium text-gray-12">
				{t.name} <span className="font-normal text-gray-11">({t.key})</span>
			</summary>
			<div className="mt-3 space-y-2">
				<Row label="Name" value={t.name} />
				<Row label="Key" value={t.key} />
				<Row label="Short description" value={t.description} />
				<JsonBlock label="Trigger data (sample payload)" value={t.samplePayload} />
				<Variables variables={t.variables} />
				{t.filters.length > 0 && (
					<div className="text-2">
						<p className="text-gray-11">Filters (Manage filters → Add; Reference = the payload field)</p>
						<ul className="mt-1 list-disc space-y-1 pl-5">
							{t.filters.map((f) => (
								<li key={f.field}>
									<code className={CODE}>{f.field}</code> “{f.title}”, {f.type}. <Choices {...f} />
								</li>
							))}
						</ul>
					</div>
				)}
				<Row label="Subscription URL" value={t.subscriptionUrl} />
				<Row label="Header label" value={header} />
				<p className={MUTED}>Header value: your GHL_WORKFLOW_ACTION_SECRET (paste it yourself).</p>
			</div>
		</details>
	);
}

function ActionEntry({ a, header }: { a: ActionModule; header: string }) {
	return (
		<details className="rounded-md border border-gray-a4 p-3">
			<summary className="cursor-pointer text-2 font-medium text-gray-12">
				{a.name} <span className="font-normal text-gray-11">({a.key})</span>
				{a.pauseExecution && <span className="ml-2 text-1 text-amber-11">Pause execution on</span>}
			</summary>
			<div className="mt-3 space-y-2">
				<Row label="Name" value={a.name} />
				<Row label="Key" value={a.key} />
				<Row label="Short description" value={a.description} />
				<div className="text-2">
					<p className="text-gray-11">Fields (Manage fields → Add; Reference key exactly as shown)</p>
					<ul className="mt-1 list-disc space-y-1 pl-5">
						{a.fields.map((f) => (
							<li key={f.referenceKey}>
								<code className={CODE}>{f.referenceKey}</code> “{f.label}”, {f.type}
								{f.required ? ", required" : ""}. <Choices {...f} />
								{f.help && <span className="text-gray-11"> {f.help}</span>}
							</li>
						))}
					</ul>
				</div>
				<p className="text-2">
					<span className="text-gray-11">Branches: turn on Allow branches and add predefined branches named exactly </span>
					{a.branches.map((b) => `“${b.name}”`).join(", ")}
					<span className="text-gray-11">. HighLevel gives each an id of its own; this site answers with the id of the branch by that name.</span>
				</p>
				<Row label="URL (POST)" value={a.url} />
				<Row label="Header label" value={header} />
				<p className={MUTED}>Header value: your GHL_WORKFLOW_ACTION_SECRET (paste it yourself). Body: Default.</p>
				{a.pauseExecution && (
					<p className={MUTED}>
						Turn Pause execution on: the job takes minutes, so the contact waits at this step until the site calls
						HighLevel's resume address with the result.
					</p>
				)}
				<JsonBlock label="Response data (sample)" value={a.sampleResponse} />
				<Variables variables={a.variables} />
			</div>
		</details>
	);
}

function GenerateSecret() {
	const [value, setValue] = useState<string | null>(null);
	return (
		<div className="mt-2 flex flex-wrap items-center gap-2">
			<button
				type="button"
				className={SECONDARY}
				onClick={() => {
					const bytes = crypto.getRandomValues(new Uint8Array(32));
					setValue(Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join(""));
				}}
			>
				Make a new value
			</button>
			{value && (
				<>
					<code className={`${CODE} break-all text-1`}>{value}</code>
					<Copy text={value} />
				</>
			)}
			<span className={MUTED}>Made in this browser, never sent anywhere. Set it once, then paste the same value into every module.</span>
		</div>
	);
}

export function WebhooksSection() {
	const [data, setData] = useState<WebhooksView | null>(null);
	const [error, setError] = useState<string | null>(null);

	const load = useCallback(async () => {
		const res = await fetch("/api/setup/webhooks", { credentials: "same-origin" });
		const body = (await res.json().catch(() => ({}))) as Partial<WebhooksView> & { error?: string };
		if (!res.ok || !body.modules) {
			setError(body.error ?? `Could not load the workflow setup (${res.status}).`);
			return;
		}
		setError(null);
		setData(body as WebhooksView);
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	if (error && !data) return <p className={`mt-6 ${CARD} ${MUTED}`}>{error}</p>;
	if (!data) return <p className={`mt-6 ${MUTED}`}>Loading…</p>;
	const { modules } = data;
	const ok = (b: boolean) => (b ? <span className="text-green-11">set</span> : <span className="text-amber-11">not set</span>);

	return (
		<div className="mt-6 space-y-6">
			<section className={CARD}>
				<h2 className="text-4 font-semibold text-gray-12">HighLevel workflow triggers and actions</h2>
				<p className={`mt-1 ${MUTED}`}>
					{modules.triggers.length} triggers (for example “Render finished”) and {modules.actions.length} actions (for
					example “Render a template”) that HighLevel sub-accounts use in their own workflows. They belong to this site's
					HighLevel marketplace app and call this site at <code className={CODE}>{data.site}</code>.
				</p>
				<ul className="mt-3 space-y-1 text-2">
					<li>
						<code className={CODE}>GHL_WORKFLOW_ACTION_SECRET</code>: {ok(data.secretSet)}
						{!data.secretSet && <span className="text-gray-11"> (the triggers and actions are off until it is)</span>}
					</li>
					<li>
						<code className={CODE}>GHL_CLIENT_ID</code> (this site's marketplace app): {ok(data.appIdSet)}
					</li>
					<li>
						Runs in the last 24 hours: {data.runs24h.ok} done or waiting, {data.runs24h.failed} failed
					</li>
				</ul>
			</section>

			<section className={CARD}>
				<h2 className="text-4 font-semibold text-gray-12">Who does what</h2>
				<ul className={`mt-2 list-disc space-y-1.5 pl-5 ${MUTED}`}>
					<li>
						<strong className="text-gray-12">You, once for this site:</strong> make the secret, register the{" "}
						{modules.triggers.length + modules.actions.length} entries below in your marketplace app, and submit them for
						HighLevel's review. The secret goes into each entry's header; HighLevel sends it on every call, for every
						install.
					</li>
					<li>
						<strong className="text-gray-12">Each sub-account (white-label agencies included):</strong> install your app
						and turn on HighLevel's “Workflow LC Premium Triggers &amp; Actions” (HighLevel charges per run). Then they
						pick the steps in their workflows. They never see or enter a key: each call names its location, and this
						site matches it to the connected Action Editor account.
					</li>
					<li>
						<strong className="text-gray-12">Another site (its own AI Studio install):</strong> it has its own
						marketplace app (its own <code className={CODE}>GHL_CLIENT_ID</code>), so its owner registers its own
						entries pointing at its own address, from this same page on that site. Entries registered for another site
						call that site, which does not know your locations and refuses them.
					</li>
				</ul>
			</section>

			<section className={CARD}>
				<h2 className="text-4 font-semibold text-gray-12">Set up</h2>
				<ol className={`mt-2 list-decimal space-y-3 pl-5 ${MUTED}`}>
					<li>
						<span className="text-gray-12">Make the secret</span> and set it as{" "}
						<code className={CODE}>GHL_WORKFLOW_ACTION_SECRET</code> in this site's settings (AI Studio: Settings →
						Secrets; elsewhere: the host's environment variables), then publish. It is also the on switch: unset, the
						addresses refuse every call and nothing runs.
						<GenerateSecret />
					</li>
					<li>
						<span className="text-gray-12">Add the scopes</span> <code className={CODE}>workflows.readonly</code> and <code className={CODE}>workflows.write</code> to your
						app's scopes in{" "}
						<a className={LINK} href={`${PORTAL}/apps`} target="_blank" rel="noreferrer">
							the developer portal
						</a>
						. Locations installed before must uninstall and reinstall to get the steps. Only for paid workflow runs, also
						add <code className={CODE}>charges.readonly</code> and <code className={CODE}>charges.write</code>, before you save a
						meter under Paid workflow runs: from then on this site's install link asks for both, and HighLevel refuses a
						link that names a scope the app does not have. A live version's scopes cannot be changed: make a new version
						with both, and when it is live put its id in <code className={CODE}>GHL_APP_VERSION_ID</code> (Keys tab) before
						you save a meter.
					</li>
					<li>
						<span className="text-gray-12">Register every entry below</span> in the portal under Modules → Workflows
						(Triggers tab, Actions tab → Create). Copy each value as shown: the keys are permanent once approved. In
						each, add the header <code className={CODE}>{modules.header}</code> and paste your secret as its value.
						Actions: turn on Allow branches and add the three predefined branches by the names listed (the names are how this site finds them), and Body “Default”.
						Both: paste the sample, then add the custom variables listed, or later steps of a workflow cannot use those values. An entry's field of the type
						DYNAMIC holds its lists (templates, pipelines, accounts): HighLevel says which location asks only for that type, and takes one per entry.
					</li>
					<li>
						<span className="text-gray-12">Submit each entry for review.</span> HighLevel shows them to sub-accounts
						only once approved, your own included: there is no draft preview in the workflow builder. The portal's
						“Test your request” button sends no location, so this site refuses it; that is expected.
					</li>
					<li>
						<span className="text-gray-12">Check a real run.</span> After approval, add “Render finished” and “Get
						account status” to a workflow on a sub-account that has your app. Runs show on the Workflows card of Action Editor's
						settings page inside that sub-account, and refused calls show below with the headers they carried.
					</li>
				</ol>
			</section>

			<section className={CARD}>
				<h2 className="text-4 font-semibold text-gray-12">Why a header and not a signature</h2>
				<p className={`mt-1 ${MUTED}`}>
					HighLevel signs its app webhooks (<code className={CODE}>X-GHL-Signature</code>), but not its calls to
					workflow triggers and actions: its docs describe only headers you add, and its test calls arrive unsigned
					(checked December 2026). This site accepts the header only: HighLevel signs for every marketplace app
					with the same key, so a signature alone cannot say a call was meant for this site, and a signed call
					without the header is refused and listed above. To change the secret, set the new value here and in
					every entry's header; calls carrying the old one are refused in between.
				</p>
			</section>

			<section className={CARD}>
				<h2 className="text-4 font-semibold text-gray-12">Not registered yet</h2>
				<p className={`mt-1 ${MUTED}`}>
					Until the entries are approved, sub-accounts cannot use them. HighLevel's own Inbound Webhook trigger and
					Custom Webhook action need no registration, but this site does not offer webhook addresses for them yet.
				</p>
			</section>

			<section className={CARD}>
				<div className="flex items-center justify-between gap-2">
					<h2 className="text-4 font-semibold text-gray-12">Refused calls</h2>
					<button type="button" className={SECONDARY} onClick={() => void load()}>
						Refresh
					</button>
				</div>
				<p className={`mt-1 ${MUTED}`}>
					Calls without the secret header or a valid signature that named a connected location. Header names only,
					never their values.
				</p>
				{data.recentRefused.length === 0 ? (
					<p className={`mt-3 ${MUTED}`}>None.</p>
				) : (
					<ul className="mt-3 space-y-2">
						{data.recentRefused.map((r) => (
							<li key={`${r.createdAt}-${r.key}`} className="text-2">
								<span className="text-gray-12">{r.key}</span>{" "}
								<span className="text-gray-11">
									{new Date(r.createdAt).toLocaleString()} {r.locationId ? `· ${r.locationId}` : ""}
								</span>
								{r.error && <p className={`mt-0.5 break-words ${MUTED}`}>{r.error}</p>}
							</li>
						))}
					</ul>
				)}
			</section>

			<section className={CARD}>
				<div className="flex flex-wrap items-center justify-between gap-2">
					<h2 className="text-4 font-semibold text-gray-12">Triggers ({modules.triggers.length})</h2>
					<Copy text={JSON.stringify(modules, null, 2)} label="Copy everything as JSON" />
				</div>
				<p className={`mt-1 ${MUTED}`}>
					Every trigger uses the same subscription URL: HighLevel calls it when a workflow using the trigger is
					published or removed.
				</p>
				<div className="mt-3 space-y-2">
					{modules.triggers.map((t) => (
						<TriggerEntry key={t.key} t={t} header={modules.header} />
					))}
				</div>
			</section>

			<section className={CARD}>
				<h2 className="text-4 font-semibold text-gray-12">Actions ({modules.actions.length})</h2>
				<div className="mt-3 space-y-2">
					{modules.actions.map((a) => (
						<ActionEntry key={a.key} a={a} header={modules.header} />
					))}
				</div>
			</section>
		</div>
	);
}
