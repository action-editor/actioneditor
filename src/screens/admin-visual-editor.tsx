/**
 * The visual editor (Puck, components/pages/puck-page-editor.tsx) in /admin →
 * Pages, for the homepage and site pages, beside the block list editor
 * (components/pages/page-editor.tsx), which stays. A switch chooses between
 * them; it is off until turned on, and this browser remembers the choice.
 * Both edit the same blocks held by the page above them, so switching keeps
 * changes not saved yet.
 *
 * The editor is a separate chunk, loaded the first time it is shown. When it
 * can't load (offline, or a chunk gone after the site was updated) or fails
 * while drawing, a plain message says so and the block list editor is shown.
 */

import { Component, type ReactNode, Suspense, lazy, useCallback, useEffect, useId, useState } from "react";

export const PuckPageEditor = lazy(() => import("@/components/pages/puck-page-editor"));

const CHOICE_KEY = "ae-admin-visual-editor";

/** Whether the visual editor is chosen, remembered in this browser (localStorage). Off until chosen. */
export function useVisualEditorChoice(): [boolean, (on: boolean) => void] {
	const [on, setOn] = useState(false);
	useEffect(() => {
		try {
			setOn(window.localStorage.getItem(CHOICE_KEY) === "on");
		} catch {
			// Storage refused (private mode, a policy): the choice lasts this visit only.
		}
	}, []);
	const choose = useCallback((next: boolean) => {
		setOn(next);
		try {
			window.localStorage.setItem(CHOICE_KEY, next ? "on" : "off");
		} catch {
			// As above.
		}
	}, []);
	return [on, choose];
}

export function VisualSwitch({ on, onChange }: { on: boolean; onChange: (on: boolean) => void }) {
	const helpId = useId();
	return (
		<div className="flex flex-col gap-0.5">
			<label className="flex items-center gap-2 text-2 font-medium">
				<input type="checkbox" role="switch" aria-checked={on} aria-describedby={helpId} checked={on} onChange={(e) => onChange(e.target.checked)} />
				Visual editor
			</label>
			<span id={helpId} className="text-2 text-gray-11">
				Edit on a picture of the page, with drag and drop. Off: the list of blocks. Changes not saved yet are kept either way.
			</span>
		</div>
	);
}

class Boundary extends Component<{ fallback: ReactNode; children: ReactNode }, { failed: boolean }> {
	state = { failed: false };
	static getDerivedStateFromError() {
		return { failed: true };
	}
	componentDidCatch(error: unknown) {
		console.warn("[admin] the visual editor failed; showing the block list instead", error);
	}
	render() {
		if (!this.state.failed) return this.props.children;
		return (
			<>
				<p role="alert" className="mb-2 text-2 text-red-11">
					The visual editor could not load or stopped working (no connection, or the site was just updated). Here is the list of blocks instead;
					reload the page to try the visual editor again. Your changes are kept.
				</p>
				{this.props.fallback}
			</>
		);
	}
}

/** The visual editor when `on`, else `form` (the block list editor); `form` too when the visual editor can't load. */
export function VisualOrForm({ on, visual, form }: { on: boolean; visual: ReactNode; form: ReactNode }) {
	if (!on) return <>{form}</>;
	return (
		<Boundary fallback={form}>
			<Suspense fallback={<p className="text-2 text-gray-11">Loading the visual editor…</p>}>{visual}</Suspense>
		</Boundary>
	);
}
