import { defineBlock } from "./define";

/** A video: a file on this site or an https one, or a YouTube, Vimeo or Loom link. */
export const videoBlock = defineBlock({
	type: "video",
	label: "Video",
	summary: "A video file, or a YouTube, Vimeo or Loom link",
	fields: [
		{ key: "src", label: "Video", kind: "video", help: "A video file (/landing/demo.mp4 or https://…/clip.mp4), or a YouTube, Vimeo or Loom link." },
		{ key: "poster", label: "Picture before it plays", kind: "image", help: "Video files only. A file on this site or an https:// address." },
		{ key: "caption", label: "Caption", kind: "text", max: 240 },
		{
			key: "play",
			label: "Playing",
			kind: "select",
			options: [
				{ value: "press", label: "When pressed" },
				{ value: "loop", label: "On its own, muted, over and over" },
			],
			help: "Video files only.",
		},
	],
	empty: () => ({ src: "", poster: "", caption: "", play: "press" }),
});
