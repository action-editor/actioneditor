/**
 * The two pages the AWS editor server draws itself: sign-in, and the machine's
 * settings (password, trusted certificate, how to connect the AI machine).
 * Everything else is the editor. Both are in the editor's languages
 * (page-text.ts: the browser's Accept-Language, or the picker's ae_lang
 * cookie) and follow the device's light or dark setting.
 */

import { STANDALONE_DARK as D, STANDALONE_FONT, STANDALONE_LIGHT as L, STANDALONE_MONO, STANDALONE_RADIUS, type StandaloneColors } from "../../../lib/theme/standalone-page";
import { PAGE_LANGS, type PageLang, t } from "./page-text";

const esc = (text: string): string =>
	text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);

const vars = (c: StandaloneColors): string =>
	`--page:${c.page};--surface:${c.surface};--raised:${c.surfaceRaised};--line:${c.border};--line-strong:${c.borderStrong};--ink:${c.text};--muted:${c.muted};--link:${c.accentText};--brand:${c.brand};--on-brand:${c.onBrand};--bad:${c.danger}`;

const CSS = `
:root{color-scheme:light dark;font-family:${STANDALONE_FONT};${vars(L)}}
@media (prefers-color-scheme:dark){:root{${vars(D)}}}
body{margin:0;background:var(--page);color:var(--ink);display:flex;justify-content:center}
main{width:100%;max-width:560px;padding:40px 20px}
h1{font-size:22px;margin:0 0 16px}h2{font-size:16px;margin:28px 0 8px}
p,li{color:var(--muted);line-height:1.5;font-size:14px}
label{display:block;font-size:13px;margin:12px 0 4px;color:var(--muted)}
input[type=password],input[type=text]{width:100%;box-sizing:border-box;padding:10px;border-radius:${STANDALONE_RADIUS.field};border:1px solid var(--line-strong);background:var(--page);color:var(--ink)}
button{margin-top:14px;padding:10px 16px;border-radius:${STANDALONE_RADIUS.field};border:0;background:var(--brand);color:var(--on-brand);font:inherit;font-weight:600;cursor:pointer}
button:hover{filter:brightness(1.08)}
button.ghost{background:transparent;color:var(--ink);border:1px solid var(--line-strong)}
:focus-visible{outline:2px solid var(--brand);outline-offset:2px}
.box{background:var(--surface);border:1px solid var(--line);border-radius:${STANDALONE_RADIUS.card};padding:16px 18px;margin-top:16px}
.msg{background:var(--raised);border-radius:${STANDALONE_RADIUS.field};padding:10px 12px;color:var(--ink)}
.err{color:var(--bad)}.mono{font-family:${STANDALONE_MONO}}
a{color:var(--link)}
.lang{display:flex;justify-content:flex-end;gap:6px;align-items:center;font-size:13px}
.lang label{margin:0}.lang select{font:inherit;background:var(--page);color:var(--ink);border:1px solid var(--line-strong);border-radius:6px;padding:2px 6px}
`;

/** The language picker: sets the ae_lang cookie and reloads (without JavaScript the browser's language stays). */
function picker(lang: PageLang): string {
	const options = Object.entries(PAGE_LANGS)
		.map(([code, name]) => `<option value="${code}"${code === lang ? " selected" : ""}>${esc(name)}</option>`)
		.join("");
	return `<p class="lang"><label for="ae-lang">${t(lang, "Language")}</label><select id="ae-lang" onchange="document.cookie='ae_lang='+this.value+';path=/;max-age=31536000;samesite=lax';location.reload()">${options}</select></p>`;
}

function shell(lang: PageLang, title: string, body: string): string {
	return `<!doctype html><html lang="${lang}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)}</title>
<style>${CSS}</style></head><body><main>${picker(lang)}${body}</main></body></html>`;
}

export function loginPage(opts: { lang: PageLang; error: string; firstPasswordFile: boolean }): string {
	const { lang } = opts;
	return shell(
		lang,
		t(lang, "Action Editor — sign in"),
		`<h1>Action Editor</h1>
<form method="post" action="/__ae/login">
<label for="password">${opts.firstPasswordFile ? t(lang, "Instance ID (first sign-in) or password") : t(lang, "Password")}</label>
<input id="password" name="password" type="password" autocomplete="current-password" autofocus>
<button type="submit">${t(lang, "Sign in")}</button>
</form>
${opts.error ? `<p class="err" role="alert">${esc(t(lang, opts.error))}</p>` : ""}
${
	opts.firstPasswordFile
		? `<p>${t(lang, `First sign-in: enter this machine's <strong>instance ID</strong>. It is in the EC2 console's list of instances and starts with <span class="mono">i-</span>. You will choose your own password next. (The first password in the EC2 system log, on the line "Action Editor first password", works too.)`)}</p>`
		: ""
}`,
	);
}

interface ConnectionRow {
	provider: string;
	label: string;
	ready: boolean;
	detail: string;
}

function connectionsBlock(lang: PageLang, rows: ConnectionRow[]): string {
	const row = (provider: string) => rows.find((r) => r.provider === provider) || { provider, label: provider, ready: false, detail: "" };
	const status = (r: ConnectionRow) =>
		r.ready
			? `<p>${r.detail ? t(lang, "Connected: {detail}.", { detail: esc(r.detail) }) : t(lang, "Connected.")}</p><form method="post" action="/__ae/connect/disconnect"><input type="hidden" name="provider" value="${esc(r.provider)}"><button class="ghost" type="submit">${t(lang, "Disconnect")}</button></form>`
			: "";
	const ae = row("actioneditor");
	const ghl = row("highlevel");
	const s3 = row("s3");
	return `<div class="box" id="connections"><h2 style="margin-top:0">${t(lang, "Save to your accounts")}</h2>
<p>${t(lang, "Connect where exports can be saved. Each is optional and works without the others; secrets stay on this machine.")}</p>
<h2>${t(lang, "Action Editor account")}</h2>
${ae.ready ? status(ae) : `<p>${t(lang, "Sign in on actioneditor.com and approve this machine. Saved files go into your account’s library, and from there wherever your account stores them (for example your HighLevel location).")}</p><form method="post" action="/__ae/connect/actioneditor"><button type="submit">${t(lang, "Sign in with Action Editor")}</button></form>`}
<h2>HighLevel</h2>
${ghl.ready ? status(ghl) : `<p>${t(lang, "In the sub-account: Settings → Private Integrations → create one with the Medias scope, and copy its token. The location ID is in Settings → Business Profile.")}</p>
<form method="post" action="/__ae/connect/highlevel"><label for="ghl-token">${t(lang, "Private Integration token")}</label><input id="ghl-token" type="password" name="token" autocomplete="off">
<label for="ghl-location">${t(lang, "Location ID")}</label><input id="ghl-location" type="text" name="locationId" autocomplete="off"><label for="ghl-folder">${t(lang, "Media folder ID (optional)")}</label><input id="ghl-folder" type="text" name="folderId" autocomplete="off"><button type="submit">${t(lang, "Connect HighLevel")}</button></form>`}
<h2>Amazon S3</h2>
${s3.ready ? status(s3) : `<p>${t(lang, "Leave the keys empty to use this instance’s IAM role (attach one that may s3:PutObject to the bucket), or give an access key.")}</p>
<form method="post" action="/__ae/connect/s3"><label for="s3-bucket">${t(lang, "Bucket")}</label><input id="s3-bucket" type="text" name="bucket" autocomplete="off"><label for="s3-region">${t(lang, "Region")}</label><input id="s3-region" type="text" name="region" value="us-east-1" autocomplete="off">
<label for="s3-prefix">${t(lang, "Folder in the bucket (optional)")}</label><input id="s3-prefix" type="text" name="prefix" autocomplete="off"><label for="s3-key">${t(lang, "Access key ID (optional)")}</label><input id="s3-key" type="text" name="accessKeyId" autocomplete="off"><label for="s3-secret">${t(lang, "Secret access key (optional)")}</label><input id="s3-secret" type="password" name="secretAccessKey" autocomplete="off"><button type="submit">${t(lang, "Connect S3")}</button></form>`}
</div>`;
}

export function settingsPage(opts: {
	lang: PageLang;
	connections: ConnectionRow[];
	mustChange: boolean;
	address: string;
	message: string;
	tls: { trusted: boolean; staging: boolean; ip: string; daysLeft: number; busy: boolean; error: string; terms: string };
}): string {
	const { tls, lang } = opts;
	const tlsLine = tls.busy
		? t(lang, "Requesting a certificate…")
		: tls.trusted
			? t(lang, "Trusted certificate for {ip}{staging}, {days} days left. It renews by itself.", {
					ip: esc(tls.ip),
					staging: tls.staging ? t(lang, " (Let’s Encrypt staging: not trusted by browsers)") : "",
					days: String(tls.daysLeft),
				})
			: t(lang, "Now: a self-signed certificate (the browser warns).{failed}", { failed: tls.error ? t(lang, " Last try failed: {error}", { error: esc(tls.error) }) : "" });
	const message = opts.message ? `<p class="msg" role="status">${esc(t(lang, opts.message))}</p>` : "";
	const passwordForm = `<form method="post" action="/__ae/password">
${opts.mustChange ? "" : `<label for="current">${t(lang, "Current password")}</label><input id="current" name="current" type="password" autocomplete="current-password">`}
<label for="next">${t(lang, "New password (12 characters or more)")}</label><input id="next" name="next" type="password" autocomplete="new-password">
<label for="confirm">${t(lang, "New password again")}</label><input id="confirm" name="confirm" type="password" autocomplete="new-password">
<button type="submit">${opts.mustChange ? t(lang, "Set password and open the editor") : t(lang, "Change password")}</button></form>`;
	if (opts.mustChange) {
		return shell(
			lang,
			t(lang, "Action Editor — new password"),
			`<h1>${t(lang, "Choose your password")}</h1>
<p>${t(lang, "Choose the password you will use from now on. The instance ID and the first password stop working once it is set.")}</p>
${message}
${passwordForm}`,
		);
	}
	return shell(
		lang,
		t(lang, "Action Editor — this machine"),
		`<h1>${t(lang, "This machine")}</h1>
${message}
<p><a href="/guest">${t(lang, "Open the editor")}</a></p>
<div class="box"><h2 style="margin-top:0">${t(lang, "Projects")}</h2>
<p>${t(lang, `Projects and their media are kept on this machine’s disk, in <span class="mono">/var/lib/ae-editor/projects</span>, and open from any browser you sign in with. Back them up with an EBS snapshot.`)}</p></div>
<div class="box"><h2 style="margin-top:0">${t(lang, "Images and video on your AI machine")}</h2>
<p>${t(lang, "Rent the AI Generation Machine as well and this editor sends it image, video, narration and 3D jobs directly; nothing goes through actioneditor.com.")}</p>
<ol><li>${t(lang, "On the AI machine’s panel, click <b>Get a trusted certificate</b>, then create an MCP key under <b>Direct access</b>.")}</li>
<li>${t(lang, "In this editor, open Settings → <b>My GPU</b> and paste the AI machine’s address (https://its public IP) and the key.")}</li></ol></div>
<div class="box"><h2 style="margin-top:0">${t(lang, "Certificate")}</h2>
<p>${t(lang, "Address:")} <span class="mono">${esc(opts.address)}</span></p>
<p>${tlsLine}</p>
<p>${t(lang, `The button asks Let’s Encrypt for a free certificate for this machine’s public IP address. It lasts six days and renews by itself. Let’s Encrypt checks that the address answers on TCP port 80, so allow port 80 from anywhere (0.0.0.0/0) in the security group; this machine answers only that check there. By clicking you accept the <a href="{terms}" target="_blank" rel="noopener">Let’s Encrypt Subscriber Agreement</a>.`, { terms: esc(tls.terms) })}</p>
<form method="post" action="/__ae/tls/trusted"><input type="hidden" name="acceptTerms" value="yes"><button type="submit"${tls.busy ? " disabled" : ""}>${tls.trusted ? t(lang, "Get a new certificate now") : t(lang, "Get a trusted certificate")}</button></form>
${tls.trusted ? `<form method="post" action="/__ae/tls/self-signed"><button class="ghost" type="submit">${t(lang, "Back to self-signed")}</button></form>` : ""}
</div>
${connectionsBlock(lang, opts.connections)}
<div class="box"><h2 style="margin-top:0">${t(lang, "Password")}</h2>${passwordForm}</div>
<form method="post" action="/__ae/logout"><button class="ghost" type="submit">${t(lang, "Sign out")}</button></form>`,
	);
}
