import type { VisionBox } from "./math";

export type VisionIndexStatus = "none" | "running" | "done" | "failed";

export type SourceVisionFileRef = {
	provider: string;
	fileId: string;
	sourceId?: string;
	url?: string;
	name?: string;
	contentType?: string;
	/** A later part of a split upload: part 1's id, whose one trial credit it shares. */
	creditFileId?: string;
};

export type WorkerFaceRow = {
	tSec: number;
	box: VisionBox;
	embedding: number[];
	frameWidth: number;
	frameHeight: number;
};

export type WorkerAppearanceRow = {
	tSec: number;
	box: VisionBox;
	embedding: number[];
};

export type WorkerObjectRow = {
	tSec: number;
	label: string;
	score: number;
	box: VisionBox;
};

/** One on-screen text line, on screen from tSec to tEndSec in one place. */
export type WorkerTextRow = {
	tSec: number;
	tEndSec?: number;
	score: number;
	box: VisionBox;
	frameWidth: number;
	frameHeight: number;
	text?: string;
	textScore?: number;
};

export type WorkerFileIndex = {
	provider: string;
	fileId: string;
	durationSec?: number;
	error?: string;
	faces?: WorkerFaceRow[];
	appearance?: WorkerAppearanceRow[];
	objects?: WorkerObjectRow[];
	text?: WorkerTextRow[];
	/** What made the face vectors (lib/source/vision/shared/models.ts). Absent from a runner older than the change. */
	faceModel?: string;
};

export type WorkerVisionIndexResult = {
	ok: boolean;
	files?: WorkerFileIndex[];
	error?: string;
	/** Frames were already written in slices. The done step only marks the file finished. */
	chunked?: boolean;
	/** Whether the box has face models at all. */
	facesReady?: boolean;
	faceModel?: string;
	dinoReady?: boolean;
	yolosReady?: boolean;
};

/** interrupted: marked running, but no live job holds the file any more. */
export type VisionPassState = "none" | "running" | "done" | "failed" | "skipped" | "interrupted";

export type VisionPasses = {
	/** Faces, objects and text with boxes. */
	index: VisionPassState;
	/** Sentence windows for look-alike search. */
	segments: VisionPassState;
	/** Scene captions. Absent where this file has no separate captions status to act on. */
	captions?: VisionPassState;
	/** Who is talking (voices, their turns and faces). Absent until it has run or been asked for. */
	speakers?: VisionPassState;
};

export type VisionFileStatus = {
	provider: string;
	fileId: string;
	status: VisionIndexStatus;
	/** Sentence-window index. Independent of the face/object status above. */
	segmentStatus: "none" | "running" | "done" | "error";
	labels: string[];
	clusterId: string | null;
	error?: string | null;
	/** Every pass, whoever's job ran it. */
	passes?: VisionPasses;
	/**
	 * A running pass whose job no machine has taken yet, and the kind of machine
	 * it waits for ("a vision machine"): the job queue's own "Waiting on" line
	 * (lib/fleet/lane-liveness.ts queueMachineWait), so the file says it too.
	 */
	waitingOn?: VisionPassWaits;
};

export type VisionPassWaits = Partial<Record<keyof VisionPasses, string>>;

export type AppearsInFile = {
	provider: string;
	fileId: string;
	name?: string;
	url?: string;
	tSec: number;
	score: number;
	kind: "face" | "appearance" | "object" | "folder";
	label?: string;
};
