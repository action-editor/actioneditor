/**
 * Moving a clip without dragging it: **Move to time…** and **Move to track** in a clip's context
 * menu, which a mouse opens with a right click and the keyboard with
 * Shift+F10 or the Menu key on a focused clip.
 *
 * The menu items only ask; the timeline does the move through the same
 * `handleMoveClip` a drag ends in (`registerClipMover`), so every clip type
 * and the AI Scene rule behave as they do under the pointer. Nothing is drawn
 * with the keyboard timeline switched off.
 */
import { ArrowRightLeft, Clock } from "lucide-react";
import { useTranslations } from "use-intl";
import { useId, useState } from "react";
import { create } from "zustand";
import {
	Button,
	ContextMenuItem,
	ContextMenuSeparator,
	ContextMenuSub,
	ContextMenuSubContent,
	ContextMenuSubTrigger,
	Dialog,
	DialogContent,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@actioneditor/ui";
import { announceEdit } from "./announce";
import { clipElement, parseTimeField, spokenTime, timeFieldText } from "./clip-nav";

type ClipMover = (clipId: string, startTime: number, trackId?: string) => unknown;
let mover: ClipMover | null = null;

/** The timeline's own move, registered while it is mounted. */
export function registerClipMover(fn: ClipMover): () => void {
	mover = fn;
	return () => {
		if (mover === fn) mover = null;
	};
}

interface MoveRequest {
	clipId: string;
	name: string;
	startTime: number;
	/** The clip's own move, for a clip the timeline's mover does not hold (3D). */
	move?: (startTime: number) => void;
}

const useMoveToTime = create<{ request: MoveRequest | null; ask: (request: MoveRequest | null) => void }>((set) => ({
	request: null,
	ask: (request) => set({ request }),
}));

/** Give the focus back to a clip once the menu or dialog over it has gone. */
function refocusClip(clipId: string): void {
	// Two frames: the menu's own focus hand-back runs in the first.
	requestAnimationFrame(() =>
		requestAnimationFrame(() => {
			const root = document.querySelector("[data-timeline-tracks]");
			if (root) clipElement(root, clipId)?.focus();
		}),
	);
}

interface ClipMoveMenuItemsProps {
	clipId: string;
	/** What the clip is called, for the dialog's title and what is read out. */
	name: string;
	startTime: number;
	/** The tracks the clip can go to: same type, not locked, not its own. Omit for a clip that stays on its track. */
	tracks?: readonly { id: string; name: string }[];
	/** Where the group's own separator goes; the menu around it supplies the other side. */
	separator?: "before" | "after" | "none";
	/** The clip's own move in time, in place of the timeline's mover. */
	move?: (startTime: number) => void;
}

export function ClipMoveMenuItems({ clipId, name, startTime, tracks, separator = "before", move }: ClipMoveMenuItemsProps) {
	const ta = useTranslations("timeline.a11y");
	return (
		<>
			{separator === "before" && <ContextMenuSeparator />}
			<ContextMenuItem onClick={() => useMoveToTime.getState().ask({ clipId, name, startTime, move })}>
				<Clock className="mr-2 h-4 w-4" />
				{ta("moveToTime")}
			</ContextMenuItem>
			{tracks && (
				<ContextMenuSub>
					<ContextMenuSubTrigger disabled={tracks.length === 0}>
						<ArrowRightLeft className="mr-2 h-4 w-4" />
						{ta("moveToTrack")}
					</ContextMenuSubTrigger>
					<ContextMenuSubContent>
						{tracks.map((track) => (
							<ContextMenuItem
								key={track.id}
								onClick={() => {
									mover?.(clipId, startTime, track.id);
									announceEdit(ta("movedToTrack", { name, track: track.name }));
									refocusClip(clipId);
								}}
							>
								{track.name}
							</ContextMenuItem>
						))}
					</ContextMenuSubContent>
				</ContextMenuSub>
			)}
			{separator === "after" && <ContextMenuSeparator />}
		</>
	);
}

function MoveToTimeForm({ request, onDone }: { request: MoveRequest; onDone: () => void }) {
	const ta = useTranslations("timeline.a11y");
	const [text, setText] = useState(() => timeFieldText(request.startTime));
	const [invalid, setInvalid] = useState(false);
	const fieldId = useId();
	const hintId = useId();
	return (
		<form
			className="grid gap-4"
			onSubmit={(e) => {
				e.preventDefault();
				const time = parseTimeField(text);
				if (time === null) {
					setInvalid(true);
					return;
				}
				if (request.move) request.move(time);
				else mover?.(request.clipId, time);
				announceEdit(ta("moved", { name: request.name, time: spokenTime(time) }));
				onDone();
			}}
		>
			<DialogHeader>
				<DialogTitle>{ta("moveToTimeTitle", { name: request.name })}</DialogTitle>
			</DialogHeader>
			<div className="grid gap-1.5">
				<label htmlFor={fieldId} className="text-sm font-medium text-text-primary">
					{ta("startTimeLabel")}
				</label>
				<input
					id={fieldId}
					data-move-to-time
					value={text}
					onChange={(e) => {
						setText(e.target.value);
						setInvalid(false);
					}}
					// Typing in the field is typing, not editor shortcuts.
					onKeyDown={(e) => e.stopPropagation()}
					inputMode="decimal"
					autoComplete="off"
					aria-invalid={invalid}
					aria-describedby={hintId}
					className="h-9 rounded-md border border-border bg-background-secondary px-3 font-mono text-sm text-text-primary outline-none focus-visible:border-primary focus-visible:ring-2 focus-visible:ring-primary/40"
				/>
				<p id={hintId} role={invalid ? "alert" : undefined} className={`text-xs ${invalid ? "text-red-11" : "text-text-muted"}`}>
					{ta(invalid ? "startTimeInvalid" : "startTimeHint")}
				</p>
			</div>
			<DialogFooter>
				<Button type="button" variant="outline" onClick={onDone}>
					{ta("cancel")}
				</Button>
				<Button type="submit">{ta("move")}</Button>
			</DialogFooter>
		</form>
	);
}

/** The one Move to time dialog, mounted by the timeline. */
export function MoveToTimeDialog() {
	const request = useMoveToTime((s) => s.request);
	if (!request) return null;
	const close = () => {
		useMoveToTime.getState().ask(null);
		refocusClip(request.clipId);
	};
	return (
		<Dialog open onOpenChange={(open) => !open && close()}>
			<DialogContent
				className="openreel-editor max-w-sm bg-background-secondary border-border text-text-primary"
				// The clip takes the focus back (close); the menu item that opened this is gone.
				aria-describedby={undefined}
				onCloseAutoFocus={(e) => e.preventDefault()}
				onOpenAutoFocus={(e) => {
					e.preventDefault();
					const field = (e.currentTarget as HTMLElement).querySelector<HTMLInputElement>("[data-move-to-time]");
					field?.focus();
					field?.select();
				}}
			>
				<MoveToTimeForm key={request.clipId} request={request} onDone={close} />
			</DialogContent>
		</Dialog>
	);
}
