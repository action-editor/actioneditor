// The clip-list sample: a side panel that lists the clips in the open project,
// adds a text clip, and puts a file from the project's library on the
// timeline. It runs in a closed frame inside the editor; `actionEditor` is all
// it has.
(async () => {
	const list = document.getElementById("clips");
	const count = document.getElementById("count");
	const note = document.getElementById("note");
	const add = document.getElementById("add");
	const place = document.getElementById("place");
	const bad = document.getElementById("bad");

	const seconds = (value) => `${Math.round(value * 10) / 10} s`;

	// Needs "project.read": the open project, as the AI in the editor sees it.
	async function refresh() {
		const state = await actionEditor.project.state();
		const clips = state.tracks.flatMap((track) => track.clips.map((clip) => ({ ...clip, track: track.type })));
		clips.sort((a, b) => a.start - b.start);
		count.textContent = clips.length === 1 ? "1 clip" : `${clips.length} clips`;
		list.replaceChildren(
			...clips.map((clip) => {
				const row = document.createElement("li");
				row.textContent = clip.text || `${clip.kind} clip`;
				const when = document.createElement("small");
				when.textContent = `${clip.track} track, ${seconds(clip.start)} to ${seconds(clip.start + clip.duration)}`;
				row.append(when);
				return row;
			}),
		);
	}

	// Needs "project.write": one of the editor's own tools, as one undo step.
	add.addEventListener("click", async () => {
		add.disabled = true;
		note.textContent = "";
		try {
			const made = await actionEditor.editor.call("editor_add_text", { text: "Added by Clip list", duration: 3 });
			note.textContent = `Added a text clip at ${seconds(made.start ?? 0)}. Undo takes it back.`;
		} catch (err) {
			note.textContent = err.message;
		}
		add.disabled = false;
	});

	// Needs "media.read" for the list and "project.write" for the clip. A file is
	// placed by the id `media.list()` gives (or `media.add()` returns), never by
	// an address: `kind` and `mediaId`, and optionally start, duration,
	// trimStart, trackId, x, y, scale, opacity, fit, fadeIn and fadeOut.
	place.addEventListener("click", async () => {
		place.disabled = true;
		note.textContent = "";
		try {
			const files = await actionEditor.media.list();
			const file = files.find((entry) => ["video", "image", "audio"].includes(entry.kind));
			if (!file) {
				note.textContent = "The project's library has no video, picture or sound yet. Add one, then try again.";
			} else {
				const made = await actionEditor.editor.call("editor_add_media", { kind: file.kind, mediaId: file.id, start: 0 });
				note.textContent = `${file.name} is on the timeline at ${seconds(made.start)}, ${seconds(made.duration)} long. Undo takes it back.`;
			}
		} catch (err) {
			note.textContent = err.message;
		}
		place.disabled = false;
	});

	// What a plugin is told when the id is not a file in the open project:
	// the call is rejected, and the project and its undo history are untouched.
	bad.addEventListener("click", async () => {
		note.textContent = "";
		try {
			await actionEditor.editor.call("editor_add_media", { kind: "video", mediaId: "not-a-file-in-this-project" });
			note.textContent = "The editor placed a file that is not there. That is a bug.";
		} catch (err) {
			note.textContent = `Refused (${err.code}): ${err.message}`;
		}
	});

	// Needs "ui.panel": this page, shown in the editor's side panel.
	await actionEditor.commands.register("show", "Show the clip list", async () => {
		await refresh();
		await actionEditor.ui.showPanel();
	});

	await actionEditor.project.onChange(() => refresh().catch((err) => actionEditor.log.error("could not list the clips:", err)));
	await refresh();
})().catch((err) => actionEditor.log.error("clip-list could not start:", err));
