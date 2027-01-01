/** Browser bundle entry for the room tour: the page itself, in a room of four walls, and where its camera is. */
import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { PerspectiveCamera, Vector3 } from "three";
import { IntlProvider } from "use-intl";
import { SetTourClient } from "../../app/(shared)/set/[setId]/set-tour-client";
import messages from "../../lib/i18n/messages/en";

const wall = (color: string) => {
	const canvas = document.createElement("canvas");
	[canvas.width, canvas.height] = [64, 32];
	const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;
	ctx.fillStyle = color;
	ctx.fillRect(0, 0, 64, 32);
	return canvas.toDataURL("image/png");
};

let camera: PerspectiveCamera | null = null;
const update = PerspectiveCamera.prototype.updateMatrixWorld;
PerspectiveCamera.prototype.updateMatrixWorld = function (force) {
	camera = this;
	update.call(this, force);
};

function open() {
	const room = {
		id: "hall",
		name: "Hall",
		kind: "room",
		storey: 0,
		originMeters: { x: 0, y: 0, z: 0 },
		sizeMeters: { x: 20, y: 3, z: 20 },
		photos: [["PosZ", "#ff0000"], ["NegZ", "#00ff00"], ["PosX", "#0000ff"], ["NegX", "#ffff00"]].map(([face, color]) => ({ url: wall(color), face })),
		glbUrl: null,
		portals: [],
	};
	const real = window.fetch;
	window.fetch = (input, init) =>
		String(input).includes("/api/sets/")
			? Promise.resolve(Response.json({ ok: true, id: "s", name: "S", rooms: [room], startRoomId: "hall", walkerUrl: null, ready: true }))
			: real(input, init);
	const host = document.createElement("div");
	host.style.cssText = "position:fixed;inset:0";
	document.body.append(host);
	createRoot(host).render(createElement(IntlProvider, { locale: "en", messages, timeZone: "UTC" } as never, createElement(SetTourClient, { setId: "s" })));
}

/** Where the camera stands and looks, on the floor's plan. */
function view() {
	if (!camera) return null;
	const at = camera.getWorldPosition(new Vector3());
	const to = camera.getWorldDirection(new Vector3());
	return { x: at.x, z: at.z, toX: to.x, toZ: to.z };
}

const api = { open, view };
declare global {
	interface Window {
		__tour: typeof api;
	}
}
window.__tour = api;
