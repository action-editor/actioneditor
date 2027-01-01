/** Browser bundle entry for the object window of an object that has two 3D models. */
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import messages from "../../lib/i18n/messages/en";
import { ObjectEditorDialog } from "../../packages/actioneditor-editor/editor/ObjectEditorDialog";

const saved: Array<{ modelUrl?: string; photos?: Array<{ url: string; kind?: string }> }> = [];

function open() {
	const real = window.fetch;
	window.fetch = (input, init) => {
		if (init?.method === "PATCH" && String(input).includes("/api/objects/cup")) {
			saved.push(JSON.parse(String(init.body)));
			return Promise.resolve(Response.json({ ok: true }));
		}
		return String(input).startsWith("/api/") ? Promise.resolve(Response.json({ objects: [], jobs: [] })) : real(input, init);
	};
	const object = {
		id: "cup", name: "Cup", videos: [], modelUrl: "https://files.test/old.glb", generationPrompts: [], platformName: null, platformUrl: null, price: null,
		salesDescription: null, shared: false, role: "owner", createdAt: "", updatedAt: "",
		photos: [{ url: "https://files.test/new.glb", name: "New model", kind: "model" as const }],
	};
	const host = document.createElement("div");
	document.body.append(host);
	createRoot(host).render(
		createElement(IntlProvider, { locale: "en", messages, timeZone: "UTC" } as never, createElement(ObjectEditorDialog, { object, onClose: () => {}, onSaved: () => {} })),
	);
}

const api = { open, saved: () => saved };
declare global {
	interface Window {
		__object: typeof api;
	}
}
window.__object = api;
