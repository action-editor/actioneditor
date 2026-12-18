// The hello sample: a command, a toast, a saved value and a read of the project.
// It runs in a closed frame inside the editor; `actionEditor` is all it has.
(async () => {
	const info = await actionEditor.info();
	actionEditor.log(`${info.plugin.name} ${info.plugin.version} started in ${info.app.name} ${info.app.version}`);

	await actionEditor.commands.register("count-clips", "Count the clips", async () => {
		// Needs "project.read". Without it this call is rejected with code "refused".
		const state = await actionEditor.project.state();
		const clips = state.tracks.reduce((count, track) => count + track.clips.length, 0);

		// Saved by the app for this plugin alone, and still there after a restart.
		const runs = ((await actionEditor.storage.get("runs")) || 0) + 1;
		await actionEditor.storage.set("runs", runs);

		await actionEditor.ui.toast(`${clips} ${clips === 1 ? "clip" : "clips"} in this project. Counted ${runs} ${runs === 1 ? "time" : "times"}.`);
		actionEditor.log(`counted ${clips} clips (run ${runs})`);
	});

	await actionEditor.project.onChange(() => actionEditor.log("the project changed"));
})().catch((err) => actionEditor.log.error("hello could not start:", err));
