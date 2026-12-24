import assert from "node:assert/strict";
import { test } from "node:test";
import { parseSRT } from "../packages/actioneditor-editor/stores/project/subtitle-helpers";

/** The editor's .srt import: one caption per block, whatever line endings the file was saved with. */

const BLOCKS = ["1", "00:00:01,000 --> 00:00:02,000", "Hello", "", "2", "00:00:03,000 --> 00:00:04,000", "World"];

for (const [name, eol] of [
	["Unix (\\n)", "\n"],
	["Windows (\\r\\n)", "\r\n"],
	["old Mac (\\r)", "\r"],
] as const) {
	test(`a .srt file with ${name} line endings imports one caption per block`, () => {
		const { subtitles, errors } = parseSRT(BLOCKS.join(eol));
		assert.deepEqual(errors, []);
		assert.deepEqual(
			subtitles.map((s) => [s.text, s.startTime, s.endTime]),
			[
				["Hello", 1, 2],
				["World", 3, 4],
			],
		);
	});
}
