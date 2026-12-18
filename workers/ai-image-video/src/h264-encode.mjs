/**
 * H.264 on our GPU workers comes from the GPU's own encoder (h264_nvenc),
 * whose maker licenses it. Our FFmpeg (scripts/desktop/ffmpeg-lgpl, target
 * linux-x64-server) has no software H.264 encoder: x264 is GPL, and OpenH264
 * built by anyone but Cisco carries no patent licence.
 *
 * `crf` keeps the meaning callers gave it with x264: NVENC's constant-quality
 * level (-cq) is on the same 0–51 scale, lower is better.
 */

/**
 * NVENC refuses frames outside these sizes (measured on an RTX 3060 and 3090,
 * 2026-11-28: 145 wide or 49 tall fails, 146×50 works; 4096 tall works, 4098
 * fails). x264 had no such limits, so a tiny face crop or still that used to
 * encode would now fail.
 */
export const NVENC_MIN_WIDTH = 146;
export const NVENC_MIN_HEIGHT = 50;
export const NVENC_MAX_SIDE = 4096;

/**
 * The size nvencFitFilter() gives a w×h frame: unchanged (made even) when
 * NVENC takes it, else enlarged or shrunk just enough, keeping its shape.
 */
export function nvencFitSize(width, height) {
	const up = Math.max(NVENC_MIN_WIDTH / width, NVENC_MIN_HEIGHT / height);
	const down = Math.min(NVENC_MAX_SIDE / width, NVENC_MAX_SIDE / height);
	if (up > 1) return { width: Math.ceil((width * up) / 2) * 2, height: Math.ceil((height * up) / 2) * 2 };
	if (down < 1) return { width: Math.trunc((width * down) / 2) * 2, height: Math.trunc((height * down) / 2) * 2 };
	return { width: Math.trunc(width / 2) * 2, height: Math.trunc(height / 2) * 2 };
}

/** The same as an FFmpeg scale filter, for the end of a -vf chain. */
export function nvencFitFilter() {
	const up = `max(${NVENC_MIN_WIDTH}/iw,${NVENC_MIN_HEIGHT}/ih)`;
	const down = `min(${NVENC_MAX_SIDE}/iw,${NVENC_MAX_SIDE}/ih)`;
	const side = (d) => `if(gt(${up},1),ceil(${d}*${up}/2)*2,if(lt(${down},1),trunc(${d}*${down}/2)*2,trunc(${d}/2)*2))`;
	return `scale=w='${side("iw")}':h='${side("ih")}'`;
}

/** A -vf chain with the NVENC fit at its end; an empty chain is the fit alone. */
export function withNvencFit(chain) {
	return chain ? `${chain},${nvencFitFilter()}` : nvencFitFilter();
}

/**
 * A -filter_complex graph with the NVENC fit on its video output. With `label`
 * the fit reads that labelled output and writes `[<label>nv]`, which the caller
 * maps instead; without one the graph's last chain must be the unlabelled video
 * output, and the fit is added to its end.
 */
export function withNvencFitGraph(graph, label) {
	if (!label) return graph ? `${graph},${nvencFitFilter()}` : nvencFitFilter();
	return `${graph};[${label}]${nvencFitFilter()}[${label}nv]`;
}

/**
 * Files: constant quality, high-quality tuning. EC_H264_ARGS (a JSON list of
 * FFmpeg arguments) replaces NVENC where it is not there: the desktop app runs
 * this code with the encoder its computer has (desktop/src/comfy-jobs-host.ts),
 * at a fixed bitrate, so `crf` does not apply there.
 */
export function h264Args({ crf = 18 } = {}) {
	const custom = h264Override();
	if (custom) return custom;
	return ["-c:v", "h264_nvenc", "-preset", "p5", "-tune", "hq", "-rc", "vbr", "-cq", String(crf), "-b:v", "0"];
}

function h264Override() {
	const raw = String(process.env.EC_H264_ARGS ?? "").trim();
	if (!raw) return null;
	try {
		const list = JSON.parse(raw);
		return Array.isArray(list) && list.length && list.every((a) => typeof a === "string") ? list : null;
	} catch {
		return null;
	}
}

/** A live stream: low latency, with a ceiling so the RTMP link keeps up. */
export function h264LiveArgs() {
	return [
		"-c:v",
		"h264_nvenc",
		"-preset",
		"p4",
		"-tune",
		"ll",
		"-rc",
		"vbr",
		"-cq",
		"23",
		"-b:v",
		"0",
		"-maxrate",
		"8M",
		"-bufsize",
		"16M",
	];
}
