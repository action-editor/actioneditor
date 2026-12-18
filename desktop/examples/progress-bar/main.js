// The progress-bar sample: a kind of clip the plugin draws (`clips.kinds`).
// The editor places, times, saves and undoes the clip and builds its settings
// from "fields" in plugin.json; this page only draws each frame it is asked for.
(async () => {
	const canvas = new OffscreenCanvas(1, 1);

	await actionEditor.clips.onRender("progress", ({ data, localTime, duration, width, height }) => {
		canvas.width = width;
		canvas.height = height;
		const ctx = canvas.getContext("2d");
		ctx.clearRect(0, 0, width, height);

		// The same picture for the same settings and moment: preview and export must match.
		let share = duration > 0 ? Math.min(1, Math.max(0, localTime / duration)) : 1;
		if (data.steps > 0) share = Math.floor(share * data.steps) / data.steps;

		if (data.shape === "ring") {
			const r = Math.max(1, Math.min(width, height) / 2 - Math.max(2, Math.min(width, height) * 0.08));
			const line = Math.max(2, Math.min(width, height) * 0.12);
			ctx.lineWidth = line;
			ctx.lineCap = "round";
			ctx.strokeStyle = data.track;
			ctx.beginPath();
			ctx.arc(width / 2, height / 2, r, 0, Math.PI * 2);
			ctx.stroke();
			if (share > 0) {
				ctx.strokeStyle = data.fill;
				ctx.beginPath();
				ctx.arc(width / 2, height / 2, r, -Math.PI / 2, -Math.PI / 2 + share * Math.PI * 2);
				ctx.stroke();
			}
		} else {
			const radius = height / 2;
			ctx.fillStyle = data.track;
			ctx.beginPath();
			ctx.roundRect(0, 0, width, height, radius);
			ctx.fill();
			if (share > 0) {
				ctx.fillStyle = data.fill;
				ctx.beginPath();
				ctx.roundRect(0, 0, Math.max(height, width * share), height, radius);
				ctx.fill();
			}
		}

		if (data.showPercent) {
			ctx.fillStyle = "#ffffff";
			ctx.font = `600 ${Math.round(Math.min(height * 0.6, width * 0.2))}px system-ui, sans-serif`;
			ctx.textAlign = "center";
			ctx.textBaseline = "middle";
			ctx.fillText(`${Math.round(share * 100)}%`, width / 2, height / 2);
		}
		return canvas;
	});

	actionEditor.log("drawing progress bars");
})();
