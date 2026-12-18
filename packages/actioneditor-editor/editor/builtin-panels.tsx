/**
 * The built-in side panels' `render`s: one registration per panel listed in
 * ./builtin-parts.ts, into ./panel-registry.ts. EditorInterface imports this
 * file for its side effect and draws the panels from the registry.
 *
 * Each `render` returns exactly what EditorInterface used to write inline, so
 * a person with no plugins sees the same page. What a panel needs from the
 * shell (its open flag, its handlers) comes in the context.
 *
 * Host-drawn panels (`render: null`) are the two pipeline drawers and the
 * phone's Review Queue: their JSX closes over a dozen of the shell's own
 * setters each (selection, review item, reload tokens, publish request), and
 * the phone draws them with different handlers. They stay in
 * EditorInterface, gated by the same `panel.<id>` parts.
 *
 * On a phone (`ctx.isMobile`) a sheet's `render` fills the sheet under the
 * shell's heading, an overlay's is wrapped by the shell, and `plugin` places
 * itself. The icons of the phone's rows are PHONE_ICONS.
 *
 * This file reads the list in ./builtin-parts.ts and adds no id of its own
 * but `plugin`. A new built-in panel is a row there first (its header has
 * the steps, docs/PLUGGABLE-SEAMS.md the index); DRAWN below then does not
 * compile until the panel is given a `render` or null.
 */
import { Diamond, Folder, History, ListVideo, SlidersHorizontal } from "lucide-react";
import type { ReactNode } from "react";
import { AudioMixer } from "../audio-mixer";
import { CommunityPanel } from "../community/CommunityPanel";
import { PanelErrorBoundary } from "../ErrorBoundary";
import { TrainingPanel } from "../training/TrainingPanel";
import { BUILTIN_SIDE_PANELS, type BuiltinSidePanelId } from "./builtin-parts";
import { HistoryPanel } from "./inspector/HistoryPanel";
import { InspectorPanel } from "./InspectorPanel";
import { KeyframeEditorPanel } from "./KeyframeEditorPanel";
import { registerSidePanel, type SidePanelContext, type SidePanelPhoneHint } from "./panel-registry";
import { PluginPanel } from "./PluginPanel";

interface Drawn {
	render: (ctx: SidePanelContext) => ReactNode;
	visibleWhen: (ctx: SidePanelContext) => boolean;
}

/** Null: host-drawn. Keyed by every built-in id, so a panel added to the list must be decided here. */
const DRAWN: Record<BuiltinSidePanelId, Drawn | null> = {
	training: {
		visibleWhen: (ctx) => ctx.training.open,
		render: () => <TrainingPanel />,
	},
	community: {
		visibleWhen: (ctx) => ctx.community.open,
		render: () => <CommunityPanel />,
	},
	livestream: null,
	pipeline: null,
	review: null,
	// Inline for narrow/standard; compact uses the drawer at the end of the
	// shell's root, which also covers the timeline (host-drawn there).
	inspector: {
		visibleWhen: (ctx) => !ctx.isCompact && !ctx.mainAreaCovered && ctx.inspector.visible,
		render: (ctx) => (
			<PanelErrorBoundary name="Inspector">
				<InspectorPanel responsiveWidth={ctx.inspector.widthClass} onClose={ctx.inspector.onClose} />
			</PanelErrorBoundary>
		),
	},
	keyframes: {
		visibleWhen: (ctx) => ctx.keyframes.open,
		render: (ctx) => (
			<PanelErrorBoundary name="Keyframe Editor">
				<KeyframeEditorPanel {...ctx.keyframes.props} />
			</PanelErrorBoundary>
		),
	},
	// Participates in the flex layout, so it pushes the content.
	history: {
		visibleWhen: (ctx) => ctx.history.open,
		render: (ctx) =>
			ctx.isMobile ? (
				<PanelErrorBoundary name="History">
					<HistoryPanel />
				</PanelErrorBoundary>
			) : (
			<div
				className={`${ctx.isCompact ? "w-64" : "w-72"} shrink-0 h-full min-h-0 bg-background-secondary border-l border-border flex flex-col animate-in slide-in-from-right duration-200`}
			>
				<div className="flex items-center justify-between p-3 border-b border-border">
					<span className="text-2 font-medium text-text-primary">{ctx.history.title}</span>
					<button
						onClick={ctx.history.onClose}
						className="p-1.5 rounded hover:bg-background-tertiary text-text-muted hover:text-text-primary transition-colors"
					>
						<svg
							width="14"
							height="14"
							viewBox="0 0 24 24"
							fill="none"
							stroke="currentColor"
							strokeWidth="2"
							strokeLinecap="round"
							strokeLinejoin="round"
						>
							<path d="M18 6 6 18" />
							<path d="m6 6 12 12" />
						</svg>
					</button>
				</div>
				<div className="flex-1 overflow-hidden">
					<HistoryPanel />
				</div>
			</div>
			),
	},
	audioMixer: {
		visibleWhen: (ctx) => ctx.audioMixer.visible && !ctx.mainAreaCovered,
		render: (ctx) => (
			<PanelErrorBoundary name="Audio Mixer">
				<AudioMixer visible onClose={ctx.audioMixer.onClose} />
			</PanelErrorBoundary>
		),
	},
};

/** The icon of a panel's row in the phone menu and of its quick button. A sheet without one gets the menu's default. */
const PHONE_ICONS: Partial<Record<BuiltinSidePanelId, NonNullable<SidePanelPhoneHint["icon"]>>> = {
	inspector: SlidersHorizontal,
	history: History,
	pipeline: Folder,
	review: ListVideo,
	keyframes: Diamond,
};

// `replace`: a hot reload runs this file again over a registry that kept its entries.
for (const panel of BUILTIN_SIDE_PANELS) {
	const drawn = DRAWN[panel.id];
	registerSidePanel(
		{
			id: panel.id,
			title: panel.title,
			titleKey: "titleKey" in panel ? panel.titleKey : undefined,
			placement: panel.placement,
			order: panel.order,
			hiddenWith: "hiddenWith" in panel ? panel.hiddenWith : undefined,
			phone: "phone" in panel ? { ...panel.phone, icon: PHONE_ICONS[panel.id] } : undefined,
			render: drawn ? drawn.render : null,
			visibleWhen: drawn?.visibleWhen,
		},
		{ replace: true },
	);
}

/**
 * A desktop plugin's own panel (services/plugins/panel.ts): last on the
 * right, and nothing unless a plugin asked for it. Not a built-in part:
 * `panel.plugin` cannot be hidden (builtin-parts.ts, UNHIDEABLE_PARTS).
 */
registerSidePanel(
	{
		id: "plugin",
		title: "Plugin",
		placement: "right",
		order: 1000,
		// On a phone it lies over the editor's right edge, as wide as the phone.
		phone: { dock: "self" },
		render: (ctx) => (
			<PluginPanel className={ctx.isMobile ? "absolute inset-y-0 right-0 z-20 w-full max-w-sm" : ctx.isCompact ? "w-64" : "w-80"} />
		),
	},
	{ replace: true },
);
