"use client";

import "@xyflow/react/dist/style.css";
import { Background, Controls, type Edge, Handle, type Node, type NodeProps, Position, ReactFlow } from "@xyflow/react";
import { useTranslations } from "use-intl";
import React, { useEffect, useMemo, useState } from "react";
import { type CardGraph, cardAt, cardTitle, EDGE_LABEL, type GraphNode, graphSignposts, neighbourhood } from "@/lib/cards/graph";
import { clock } from "./CardsExplorer";

type CardData = { node: Extract<GraphNode, { type: "card" }>; focused: boolean; playing: boolean };
type PostData = { node: Extract<GraphNode, { type: "signpost" }>; focused: boolean };

const POST_TONE: Record<string, string> = {
	person: "border-sky-8/50 bg-sky-9/10",
	topic: "border-violet-8/50 bg-violet-9/10",
	product: "border-amber-8/50 bg-amber-9/10",
	logo: "border-amber-8/50 bg-amber-9/10",
	place: "border-emerald-8/50 bg-emerald-9/10",
	object: "border-border bg-background-elevated",
};

const hidden = { opacity: 0, width: 1, height: 1, border: 0 } as const;

function CardNode({ data }: NodeProps<Node<CardData>>) {
	const t = useTranslations("editorDialogs.cardsGraph");
	const { card } = data.node;
	const who = card.signposts.find((s) => s.kind === "person" && s.key.startsWith("avatar:"))?.label ?? (card.speaker != null ? t("speaker", { number: card.speaker + 1 }) : "");
	const text = cardTitle(card);
	return (
		<div
			className={`w-ui-240 cursor-pointer rounded-md border p-2 text-left shadow-sm ${
				data.focused ? "border-primary bg-primary/15" : data.playing ? "border-primary/50 bg-background-secondary" : "border-border bg-background-secondary hover:border-primary/40"
			}`}
		>
			<Handle type="target" position={Position.Left} id="in" style={hidden} />
			<Handle type="source" position={Position.Right} id="out" style={hidden} />
			<Handle type="source" position={Position.Top} id="up" style={hidden} />
			<Handle type="target" position={Position.Top} id="top" style={hidden} />
			<p className="text-10px text-text-muted">
				<span className="tabular-nums">{clock(card.t0)}</span>
				{who ? ` · ${who}` : ""}
				{card.role && card.role !== "other" ? ` · ${card.role}` : ""}
			</p>
			<p className="mt-0.5 text-11px leading-snug text-text-primary">
				{text.slice(0, data.focused ? 260 : 110)}
				{text.length > (data.focused ? 260 : 110) ? "…" : ""}
			</p>
		</div>
	);
}

function PostNode({ data }: NodeProps<Node<PostData>>) {
	const t = useTranslations("editorDialogs.cardsGraph");
	const { post, cards } = data.node;
	return (
		<div className={`cursor-pointer rounded-full border px-2.5 py-1 text-center ${POST_TONE[post.kind] ?? POST_TONE.object} ${data.focused ? "ring-2 ring-primary" : ""}`}>
			<Handle type="target" position={Position.Bottom} id="down" style={hidden} />
			<Handle type="source" position={Position.Bottom} id="cards" style={hidden} />
			<p className="max-w-ui-170 truncate text-11px text-text-primary">{post.label}</p>
			<p className="text-9px text-text-muted">
				{t.has(`kinds.${post.kind}` as never) ? t(`kinds.${post.kind}` as never) : post.kind} · {t("cardCount", { count: cards })}
			</p>
		</div>
	);
}

const NODE_TYPES = { card: CardNode, post: PostNode };

const COL = 330;
const ROW = 118;
const PER_PAGE = 12;

/** Lay one node and what is a step from it: what leads in on the left, what follows on the right, signposts above. */
function layout(graph: CardGraph, focusId: string, page: number, playingId: string | null, edgeLabel: (kind: string) => string): { nodes: Node[]; edges: Edge[]; total: number } {
	const hood = neighbourhood(graph, focusId, { max: PER_PAGE, page });
	if (!hood) return { nodes: [], edges: [], total: 0 };
	const nodes: Node[] = [];
	const edges: Edge[] = [];
	const put = (node: GraphNode, x: number, y: number, focused = false) => {
		if (nodes.some((n) => n.id === node.id)) return false;
		nodes.push(
			node.type === "card"
				? { id: node.id, type: "card", position: { x, y }, data: { node, focused, playing: node.id === playingId }, draggable: false }
				: { id: node.id, type: "post", position: { x, y }, data: { node, focused }, draggable: false },
		);
		return true;
	};
	const labelled = (kind: string) => (EDGE_LABEL[kind] ? { label: edgeLabel(kind), labelStyle: { fontSize: "var(--font-size-0)" }, labelBgPadding: [4, 2] as [number, number] } : {});

	// The canvas is wide and short, so a node's neighbours spread sideways: two to a column, further columns further out.
	const STACK = 2;
	const column = (count: number, i: number, side: -1 | 1) => {
		const col = Math.floor(i / STACK);
		const inCol = Math.min(STACK, count - col * STACK);
		return { x: side * COL * (col + 1), y: ((i % STACK) - (inCol - 1) / 2) * ROW };
	};
	if (hood.focus.type === "card") {
		put(hood.focus, 0, 0, true);
		hood.before.forEach((n, i) => {
			const at = column(hood.before.length, i, -1);
			if (!put(n.node, at.x, at.y)) return;
			edges.push({ id: `${n.node.id}>${focusId}:${n.edge.kind}`, source: n.node.id, target: focusId, sourceHandle: "out", targetHandle: "in", ...labelled(n.edge.kind), animated: n.edge.kind !== "next" });
		});
		hood.after.forEach((n, i) => {
			const at = column(hood.after.length, i, 1);
			if (!put(n.node, at.x, at.y)) return;
			edges.push({ id: `${focusId}>${n.node.id}:${n.edge.kind}`, source: focusId, target: n.node.id, sourceHandle: "out", targetHandle: "in", ...labelled(n.edge.kind), animated: n.edge.kind !== "next" });
		});
		const lift = Math.max(hood.before.length, hood.after.length) > 1 ? 135 : 78;
		hood.posts.forEach((n, i) => {
			const x = 120 + (i - (hood.posts.length - 1) / 2) * 172 - 80;
			if (!put(n.node, x, -lift)) return;
			edges.push({ id: `${focusId}^${n.node.id}`, source: focusId, target: n.node.id, sourceHandle: "up", targetHandle: "down", style: { strokeDasharray: "4 4" } });
		});
		return { nodes, edges, total: 0 };
	}
	put(hood.focus, 0, 0, true);
	const perRow = 6;
	hood.cards.forEach((n, i) => {
		const row = Math.floor(i / perRow);
		const inRow = Math.min(perRow, hood.cards.length - row * perRow);
		const x = 60 + ((i % perRow) - (inRow - 1) / 2) * 262 - 120;
		if (!put(n.node, x, 84 + row * ROW)) return;
		edges.push({ id: `${focusId}v${n.node.id}`, source: focusId, target: n.node.id, sourceHandle: "cards", targetHandle: "top", style: { strokeDasharray: "4 4" } });
	});
	return { nodes, edges, total: hood.total };
}

/**
 * One node of the video's cards with what is a step away. Clicking a card
 * moves there and seeks the video; clicking a signpost shows its cards.
 */
export default function CardsGraph({
	graph,
	focusId,
	onFocus,
	timeSec,
	onSeek,
	onPlayRange,
}: {
	graph: CardGraph;
	focusId: string | null;
	onFocus: (id: string) => void;
	timeSec: number;
	onSeek: (sec: number) => void;
	onPlayRange: (t0: number, t1: number) => void;
}) {
	const t = useTranslations("editorDialogs.cardsGraph");
	const [trail, setTrail] = useState<string[]>([]);
	const [page, setPage] = useState(0);
	const playingId = cardAt(graph, timeSec);
	const current = focusId && graph.nodes.has(focusId) ? focusId : playingId;
	const dark = typeof document !== "undefined" && document.documentElement.classList.contains("dark");

	// biome-ignore lint/correctness/useExhaustiveDependencies: a new node starts from its first page
	useEffect(() => setPage(0), [current]);

	const view = useMemo(
		() =>
			current
				? layout(graph, current, page, playingId, (kind) => (t.has(`edges.${kind}` as never) ? t(`edges.${kind}` as never) : EDGE_LABEL[kind]))
				: { nodes: [], edges: [], total: 0 },
		[graph, current, page, playingId, t],
	);
	const posts = useMemo(() => graphSignposts(graph).slice(0, 14), [graph]);
	const focusNode = current ? graph.nodes.get(current) : undefined;

	const go = (id: string) => {
		if (id === current) return;
		if (current) setTrail((prev) => [...prev.filter((x) => x !== current), current].slice(-6));
		onFocus(id);
		const node = graph.nodes.get(id);
		if (node?.type === "card") onSeek(node.card.t0);
	};
	const back = () => {
		const last = trail[trail.length - 1];
		if (!last) return;
		setTrail((prev) => prev.slice(0, -1));
		onFocus(last);
	};
	const name = (id: string) => {
		const node = graph.nodes.get(id);
		if (!node) return "";
		return node.type === "card" ? clock(node.card.t0) : node.post.label;
	};

	if (!current) return null;
	const pages = Math.ceil(view.total / PER_PAGE);
	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="flex flex-wrap items-center gap-1 border-b border-border px-4 py-1.5 text-10px">
				<button type="button" disabled={trail.length === 0} onClick={back} className="rounded border border-border px-1.5 py-0.5 text-text-secondary enabled:hover:text-text-primary disabled:opacity-40">
					{t("back")}
				</button>
				{trail.slice(-4).map((id) => (
					<button key={id} type="button" onClick={() => go(id)} className="max-w-ui-90 truncate text-text-muted hover:text-text-primary">
						{name(id)} ›
					</button>
				))}
				<span className="max-w-ui-140 truncate text-text-primary">{name(current)}</span>
				{playingId && playingId !== current ? (
					<button type="button" onClick={() => go(playingId)} className="ml-auto rounded border border-border px-1.5 py-0.5 text-text-secondary hover:text-text-primary">
						{t("goToPlaying")}
					</button>
				) : null}
				{focusNode?.type === "card" ? (
					<button
						type="button"
						onClick={() => onPlayRange(focusNode.card.t0, focusNode.card.t1)}
						className={`${playingId && playingId !== current ? "" : "ml-auto "}rounded border border-primary/40 bg-primary/15 px-1.5 py-0.5 text-text-primary`}
					>
						{t("playCard")}
					</button>
				) : null}
			</div>
			<div className="flex flex-wrap items-center gap-1 border-b border-border px-4 py-1 text-10px">
				<span className="text-text-muted">{t("startFrom")}</span>
				{posts.map((p) => (
					<button
						key={p.id}
						type="button"
						onClick={() => go(p.id)}
						className={`rounded-full border px-1.5 py-0.5 ${p.id === current ? "border-primary text-primary" : "border-border text-text-secondary hover:text-text-primary"}`}
					>
						{p.post.label}
					</button>
				))}
			</div>
			<div className="relative min-h-0 flex-1">
				<ReactFlow
					key={`${current}:${page}`}
					nodes={view.nodes}
					edges={view.edges}
					nodeTypes={NODE_TYPES}
					onNodeClick={(_, node) => go(node.id)}
					fitView
					fitViewOptions={{ padding: 0.08, maxZoom: 1 }}
					minZoom={0.25}
					maxZoom={1.5}
					nodesDraggable={false}
					nodesConnectable={false}
					elementsSelectable={false}
					proOptions={{ hideAttribution: false }}
					colorMode={dark ? "dark" : "light"}
					style={{ background: "transparent" }}
				>
					<Background gap={24} size={1} />
					<Controls showInteractive={false} />
				</ReactFlow>
			</div>
			{pages > 1 ? (
				<div className="flex items-center justify-center gap-2 border-t border-border px-4 py-1 text-10px text-text-muted">
					<button type="button" disabled={page === 0} onClick={() => setPage((p) => p - 1)} className="rounded border border-border px-1.5 py-0.5 enabled:hover:text-text-primary disabled:opacity-40">
						{t("earlier")}
					</button>
					<span>
						{t("range", { from: page * PER_PAGE + 1, to: Math.min(view.total, (page + 1) * PER_PAGE), total: view.total })}
					</span>
					<button type="button" disabled={page >= pages - 1} onClick={() => setPage((p) => p + 1)} className="rounded border border-border px-1.5 py-0.5 enabled:hover:text-text-primary disabled:opacity-40">
						{t("later")}
					</button>
				</div>
			) : null}
		</div>
	);
}
