import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AGENT_GRAPH_NODE_HEIGHT,
  AGENT_GRAPH_NODE_WIDTH,
  agentGraphNodeActivity,
  agentGraphThreadStatus,
  layoutAgentGraph,
  type AgentGraphActivity,
  type AgentGraphEdgeKind,
  type AgentGraphLayoutNode,
  type AgentGraphNode,
} from "@t3tools/client-runtime/state/agent-graph";
import type { ScopedThreadRef, ServerProvider } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import { MaximizeIcon, MessagesSquareIcon, MinusIcon, NetworkIcon, PlusIcon } from "lucide-react";
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
} from "react";

import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { openSideThread, resolveThreadOpenRoute } from "../../lib/sideChatPane";
import { observeResize } from "../../lib/observeResize";
import { cn } from "../../lib/utils";
import { useQuietThreadShell } from "../../state/entities";
import { useEnvironmentProviders } from "../../state/environments";
import { useLinkedThreadOpener } from "../../state/linkedThreadView";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { agentGraphs, threadFamilies } from "../../state/threads";
import { buildThreadRouteParams } from "../../threadRoutes";
import {
  ThreadRelationshipIcon,
  threadRelationshipStatusLabel,
} from "../chat/ThreadRelationshipIcon";
import { Button } from "../ui/button";
import { Empty, EmptyHeader, EmptyMedia, EmptyTitle } from "../ui/empty";

const MIN_SCALE = 0.25;
const MAX_SCALE = 2;
const ZOOM_STEP = 1.25;
/** Room right of the tree for cross edges, which bow out past the last column. */
const CROSS_EDGE_ROOM = 48;
const VIEW_MARGIN = 24;
/** Movement before a press becomes a pan instead of a click on a card. */
const DRAG_THRESHOLD = 4;
const KEY_PAN_STEP = 60;
const MIN_READABLE_SCALE = 0.6;
const LIVE_REFRESH_MS = 3_000;

interface View {
  readonly x: number;
  readonly y: number;
  readonly scale: number;
}

const clampScale = (scale: number) => Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));

/** Scales about a point in viewport coordinates, so the point stays under the cursor. */
function zoomAt(view: View, factor: number, px: number, py: number): View {
  const scale = clampScale(view.scale * factor);
  const ratio = scale / view.scale;
  return { scale, x: px - (px - view.x) * ratio, y: py - (py - view.y) * ratio };
}

const EDGE_LABELS = {
  subagent: msg({ context: "agent graph edge" })`Subagent`,
  native: msg({ context: "agent graph edge" })`Provider subagent`,
  remote: msg({ context: "agent graph edge" })`Delegated to another environment`,
  fork: msg({ context: "agent graph edge" })`Fork`,
  side_chat: msg({ context: "agent graph edge" })`Side chat`,
  workflow_step: msg({ context: "agent graph edge" })`Workflow step`,
  merge_back: msg({ context: "agent graph edge" })`Merged back`,
  provider_handoff: msg({ context: "agent graph edge" })`Provider handoff`,
  subagent_result: msg({ context: "agent graph edge" })`Subagent result`,
  message: msg({ context: "agent graph edge" })`Agent message`,
} satisfies Record<AgentGraphEdgeKind, unknown>;

/** Lineage edges stay quiet; context moving between threads stands out. */
function edgeClassName(kind: AgentGraphEdgeKind): string {
  switch (kind) {
    case "merge_back":
    case "provider_handoff":
    case "subagent_result":
      return "stroke-info";
    case "remote":
      return "stroke-warning";
    case "message":
      return "stroke-success";
    case "side_chat":
      return "stroke-muted-foreground/35";
    default:
      return "stroke-muted-foreground/55";
  }
}

function arrowClassName(kind: AgentGraphEdgeKind): string {
  switch (kind) {
    case "message":
      return "stroke-success";
    case "remote":
      return "stroke-warning";
    default:
      return "stroke-info";
  }
}

function edgeDash(kind: AgentGraphEdgeKind): string | undefined {
  switch (kind) {
    case "fork":
    case "merge_back":
      return "6 4";
    case "message":
      return "4 3";
    case "remote":
    case "provider_handoff":
    case "subagent_result":
      return "2 4";
    default:
      return undefined;
  }
}

export function AgentGraphPanel({ threadRef }: { readonly threadRef: ScopedThreadRef }) {
  const gt = useGT();
  const m = useMessages();
  const graph = useAtomValue(agentGraphs.graphAtom(threadRef.environmentId, threadRef.threadId));
  const providers = useEnvironmentProviders().get(threadRef.environmentId);
  const [view, setView] = useState<View | null>(null);
  const [dragging, setDragging] = useState(false);
  const markerId = useId();
  const [viewport, setViewport] = useState<HTMLDivElement | null>(null);
  const [size, setSize] = useState<{ readonly width: number; readonly height: number } | null>(
    null,
  );
  const dragRef = useRef<{
    readonly pointerId: number;
    readonly startX: number;
    readonly startY: number;
    readonly origin: View;
    moved: boolean;
  } | null>(null);
  const suppressClickRef = useRef(false);
  const live = graph?.live === true;
  const rootThreadId = graph?.rootThreadId ?? null;
  const layout = graph === null ? null : layoutAgentGraph(graph);
  const currentKey = `thread:${threadRef.threadId}`;
  const current = layout?.nodes.find((placed) => placed.node.key === currentKey) ?? null;
  const worldWidth = (layout?.width ?? 0) + CROSS_EDGE_ROOM;
  const worldHeight = layout?.height ?? 0;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the family's rows the shell leaves out (idle subagents) while the graph shows them
  useEffect(
    () => threadFamilies.mount(appAtomRegistry, threadRef.environmentId, threadRef.threadId),
    [threadRef.environmentId, threadRef.threadId],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subagent statuses and progress change mid-run without a shell update, so a visible live graph re-reads them
  useEffect(() => {
    if (!live || rootThreadId === null) return;
    const timer = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      agentGraphs.refreshLinks(appAtomRegistry, threadRef.environmentId, rootThreadId);
    }, LIVE_REFRESH_MS);
    return () => window.clearInterval(timer);
  }, [live, rootThreadId, threadRef.environmentId]);

  const centeredOn = (scale: number): View => {
    const anchor = current ?? layout?.nodes[0] ?? null;
    if (size === null || anchor === null) return { x: VIEW_MARGIN, y: VIEW_MARGIN, scale };
    return {
      scale,
      x: size.width / 2 - (anchor.x + AGENT_GRAPH_NODE_WIDTH / 2) * scale,
      y: Math.min(VIEW_MARGIN, size.height / 3 - anchor.y * scale),
    };
  };
  const fitted = (): View => {
    if (size === null || worldWidth === 0) return centeredOn(1);
    const scale = clampScale(
      Math.min(
        1,
        (size.width - VIEW_MARGIN * 2) / worldWidth,
        (size.height - VIEW_MARGIN * 2) / Math.max(worldHeight, 1),
      ),
    );
    return {
      scale,
      x: (size.width - worldWidth * scale) / 2,
      y: VIEW_MARGIN,
    };
  };

  // Until the user moves the view, it shows the whole family when that stays readable, and
  // otherwise centres the open thread, following the panel as it resizes.
  const fit = fitted();
  const openingView = fit.scale >= MIN_READABLE_SCALE ? fit : centeredOn(1);
  const openingX = openingView.x;
  const openingY = openingView.y;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the opening view centres on the open thread, which needs the viewport's measured size
  useLayoutEffect(() => {
    if (viewport === null) return;
    return observeResize(viewport, (entries) => {
      const entry = entries.at(-1);
      if (entry === undefined) return;
      setSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
  }, [viewport]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- wheel zoom must cancel page scrolling, which React's passive wheel listener cannot
  useEffect(() => {
    if (viewport === null) return;
    const onWheel = (event: WheelEvent) => {
      event.preventDefault();
      const rect = viewport.getBoundingClientRect();
      // Pinch gestures arrive as ctrl+wheel with small deltas, so they get a stronger response.
      const speed = event.ctrlKey ? 0.01 : 0.0015;
      const factor = Math.exp(-event.deltaY * (event.deltaMode === 1 ? 16 : 1) * speed);
      const px = event.clientX - rect.left;
      const py = event.clientY - rect.top;
      setView((previous) =>
        zoomAt(previous ?? { x: openingX, y: openingY, scale: 1 }, factor, px, py),
      );
    };
    viewport.addEventListener("wheel", onWheel, { passive: false });
    return () => viewport.removeEventListener("wheel", onWheel);
  }, [viewport, openingX, openingY]);

  if (graph === null || layout === null) {
    return (
      <Empty>
        <EmptyHeader>
          <EmptyMedia variant="icon">
            <NetworkIcon />
          </EmptyMedia>
          <EmptyTitle>{gt`Loading agents`}</EmptyTitle>
        </EmptyHeader>
      </Empty>
    );
  }

  const shown = view ?? openingView;
  const kinds = [...new Set(layout.edges.map(({ edge }) => edge.kind))];
  const alone = layout.nodes.length <= 1;
  const zoomBy = (factor: number) => {
    if (size === null) return;
    setView(zoomAt(shown, factor, size.width / 2, size.height / 2));
  };

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.button !== 1) return;
    // A pan that ended off its start element fires no click, so its suppression ends here.
    suppressClickRef.current = false;
    dragRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      origin: shown,
      moved: false,
    };
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    const dx = event.clientX - drag.startX;
    const dy = event.clientY - drag.startY;
    if (!drag.moved) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
      drag.moved = true;
      // Captured only once it is a pan, so a plain press still clicks the card under it.
      event.currentTarget.setPointerCapture(event.pointerId);
      setDragging(true);
    }
    setView({ ...drag.origin, x: drag.origin.x + dx, y: drag.origin.y + dy });
  };
  const endDrag = (event: PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (drag === null || drag.pointerId !== event.pointerId) return;
    dragRef.current = null;
    if (drag.moved) {
      suppressClickRef.current = true;
      setDragging(false);
    }
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.target !== event.currentTarget) return;
    const pan = (dx: number, dy: number) => setView({ ...shown, x: shown.x + dx, y: shown.y + dy });
    switch (event.key) {
      case "ArrowLeft":
        pan(KEY_PAN_STEP, 0);
        break;
      case "ArrowRight":
        pan(-KEY_PAN_STEP, 0);
        break;
      case "ArrowUp":
        pan(0, KEY_PAN_STEP);
        break;
      case "ArrowDown":
        pan(0, -KEY_PAN_STEP);
        break;
      case "+":
      case "=":
        zoomBy(ZOOM_STEP);
        break;
      case "-":
        zoomBy(1 / ZOOM_STEP);
        break;
      case "0":
        setView(fitted());
        break;
      default:
        return;
    }
    event.preventDefault();
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b px-3 py-1.5">
        <ul className="flex min-w-0 flex-1 flex-wrap items-center gap-x-3 gap-y-1">
          {kinds.map((kind) => (
            <li key={kind} className="flex items-center gap-1.5 text-2xs text-muted-foreground">
              <svg width="18" height="6" aria-hidden="true" className="shrink-0">
                <line
                  x1="0"
                  y1="3"
                  x2="18"
                  y2="3"
                  strokeWidth="1.5"
                  strokeDasharray={edgeDash(kind)}
                  className={edgeClassName(kind)}
                />
              </svg>
              {m(EDGE_LABELS[kind])}
            </li>
          ))}
        </ul>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Zoom out`}
          disabled={shown.scale <= MIN_SCALE}
          onClick={() => zoomBy(1 / ZOOM_STEP)}
        >
          <MinusIcon />
        </Button>
        <Button
          size="compact"
          variant="ghost"
          aria-label={gt`Reset zoom`}
          onClick={() => setView(centeredOn(1))}
        >
          {`${Math.round(shown.scale * 100)}%`}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Zoom in`}
          disabled={shown.scale >= MAX_SCALE}
          onClick={() => zoomBy(ZOOM_STEP)}
        >
          <PlusIcon />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Fit to view`}
          onClick={() => setView(fitted())}
        >
          <MaximizeIcon />
        </Button>
      </div>
      {graph.truncated ? (
        <p className="shrink-0 border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
          {gt`This family is large, so its oldest provider subagents and transfers are not shown.`}
        </p>
      ) : null}
      <div
        ref={setViewport}
        role="group"
        aria-label={gt`Agent graph. Drag to pan, scroll to zoom.`}
        tabIndex={0}
        className={cn(
          "relative min-h-0 flex-1 touch-none overflow-hidden outline-none select-none",
          "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
          dragging ? "cursor-grabbing" : "cursor-grab",
        )}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        onClickCapture={(event) => {
          if (!suppressClickRef.current) return;
          suppressClickRef.current = false;
          event.preventDefault();
          event.stopPropagation();
        }}
        onDoubleClick={(event) => {
          if (event.target !== event.currentTarget) return;
          const rect = event.currentTarget.getBoundingClientRect();
          setView(zoomAt(shown, ZOOM_STEP, event.clientX - rect.left, event.clientY - rect.top));
        }}
        onKeyDown={onKeyDown}
      >
        <div
          className={cn(
            "pointer-events-none absolute top-0 left-0 origin-top-left",
            size === null && "invisible",
          )}
          style={{
            width: worldWidth,
            height: worldHeight,
            transform: `translate(${shown.x}px, ${shown.y}px) scale(${shown.scale})`,
          }}
        >
          <svg
            width={worldWidth}
            height={worldHeight}
            className="absolute inset-0 overflow-visible"
            aria-hidden="true"
          >
            <defs>
              {kinds.map((kind) => (
                <marker
                  key={kind}
                  id={`${markerId}-${kind}`}
                  viewBox="0 0 10 10"
                  refX="8.5"
                  refY="5"
                  markerWidth="10"
                  markerHeight="10"
                  markerUnits="userSpaceOnUse"
                  orient="auto"
                >
                  <path
                    d="M 2.5 1.5 L 8.5 5 L 2.5 8.5"
                    fill="none"
                    strokeWidth="1.75"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className={arrowClassName(kind)}
                  />
                </marker>
              ))}
            </defs>
            {layout.edges.map(({ edge, path, head }) => (
              <g key={edge.key}>
                <path
                  d={path}
                  fill="none"
                  strokeWidth={edge.tree ? 1.5 : 1.75}
                  strokeLinecap="round"
                  strokeDasharray={edgeDash(edge.kind)}
                  // Hit-tests only the stroke, so its title shows on hover over the open canvas.
                  className={cn("[pointer-events:stroke]", edgeClassName(edge.kind))}
                >
                  <title>
                    {edge.count === undefined || edge.count < 2
                      ? m(EDGE_LABELS[edge.kind])
                      : `${m(EDGE_LABELS[edge.kind])} ×${edge.count}`}
                  </title>
                </path>
                {edge.tree ? null : (
                  <path
                    d={head}
                    fill="none"
                    strokeWidth={1.75}
                    strokeLinecap="round"
                    markerEnd={`url(#${markerId}-${edge.kind})`}
                    className={cn("pointer-events-none", edgeClassName(edge.kind))}
                  />
                )}
              </g>
            ))}
          </svg>
          {layout.nodes.map((placed) => (
            <div
              key={placed.node.key}
              className="pointer-events-auto absolute"
              style={{
                left: placed.x,
                top: placed.y,
                width: AGENT_GRAPH_NODE_WIDTH,
                height: AGENT_GRAPH_NODE_HEIGHT,
              }}
            >
              <AgentGraphNodeCard
                placed={placed}
                threadRef={threadRef}
                current={placed.node.key === currentKey}
                providers={providers}
              />
            </div>
          ))}
        </div>
        {alone ? (
          <p className="pointer-events-none absolute bottom-4 left-4 max-w-xs text-xs text-muted-foreground">
            {gt`This thread has no subagents, forks or side chats yet. They appear here as agents start them.`}
          </p>
        ) : null}
      </div>
    </div>
  );
}

function useActivityLine(activity: AgentGraphActivity | null): string | null {
  const gt = useGT();
  if (activity === null) return null;
  switch (activity.kind) {
    case "command":
      return gt`Running ${{ command: activity.subject }}`;
    case "tool":
      return gt`Using ${{ tool: activity.subject }}`;
    case "file":
      return gt`Editing ${{ file: activity.subject }}`;
    case "subagent":
      return gt`Started ${{ subagent: activity.subject }}`;
    case "text":
      return activity.text;
  }
}

function AgentGraphNodeCard(props: {
  readonly placed: AgentGraphLayoutNode;
  readonly threadRef: ScopedThreadRef;
  readonly current: boolean;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
}) {
  const { node } = props.placed;
  switch (node.kind) {
    case "thread":
      return <ThreadNodeCard {...props} node={node} />;
    case "native":
      return <NativeNodeCard {...props} node={node} />;
    case "remote":
      return <RemoteNodeCard {...props} node={node} />;
    case "outside":
      return <OutsideNodeCard {...props} node={node} />;
  }
}

function NodeCardFrame(props: {
  readonly current?: boolean;
  readonly disabled?: boolean;
  readonly icon: ReactNode;
  readonly title: string;
  readonly detail: string;
  readonly activity?: string | null;
  readonly handlers: Record<string, unknown>;
}) {
  return (
    <button
      type="button"
      aria-current={props.current ? "true" : undefined}
      aria-disabled={props.disabled || undefined}
      className={cn(
        "flex size-full cursor-pointer items-start gap-2 rounded-lg border bg-card px-2.5 py-2 text-left shadow-xs outline-none transition-colors",
        "focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        props.current
          ? "border-primary ring-1 ring-primary ring-inset"
          : props.disabled
            ? "cursor-default opacity-70"
            : "hover:bg-accent/60",
      )}
      {...props.handlers}
    >
      <span className="mt-0.5">{props.icon}</span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-sm font-medium leading-5 text-foreground">
          {props.title}
        </span>
        <span className="block truncate text-2xs leading-4 text-muted-foreground">
          {props.detail}
        </span>
        {props.activity ? (
          <span className="block truncate text-2xs leading-4 text-foreground/70">
            {props.activity}
          </span>
        ) : null}
      </span>
    </button>
  );
}

function ThreadNodeCard(props: {
  readonly node: Extract<AgentGraphNode, { kind: "thread" }>;
  readonly threadRef: ScopedThreadRef;
  readonly current: boolean;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const trigger = useSideThreadTrigger();
  const { thread } = props.node;
  const provider = props.providers?.find((entry) => entry.instanceId === thread.providerInstanceId);
  const needsInput = thread.pendingRuntimeRequest !== null;
  const status = needsInput ? "waiting" : agentGraphThreadStatus(thread, props.node.subagent);
  const activity = useActivityLine(agentGraphNodeActivity(props.node));
  const statusLabel = needsInput ? gt`Needs input` : threadRelationshipStatusLabel(status, m);
  const childRef = scopeThreadRef(props.threadRef.environmentId, thread.id);
  const goTo = (ref: ScopedThreadRef) =>
    void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) });
  // Subagents and side chats open beside the thread, as the relationships menu opens them.
  const opensBeside =
    thread.lineage.relationshipToParent === "subagent" || thread.lineage.sideChat === true;
  const handlers = props.current
    ? {}
    : opensBeside
      ? trigger((intent) =>
          openSideThread({
            threadRef: childRef,
            panelRef: props.threadRef,
            intent,
            navigate: goTo,
          }),
        )
      : { onClick: () => goTo(resolveThreadOpenRoute(childRef, thread)) };
  return (
    <NodeCardFrame
      current={props.current}
      icon={
        <ThreadRelationshipIcon driver={provider?.driver} provider={provider} status={status} />
      }
      title={thread.title}
      detail={`${statusLabel} · ${thread.modelSelection.model}`}
      activity={needsInput ? gt`Waiting for your answer` : activity}
      handlers={handlers}
    />
  );
}

function NativeNodeCard(props: {
  readonly node: Extract<AgentGraphNode, { kind: "native" | "remote" }>;
  readonly threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const { subagent } = props.node;
  const ownerRef = scopeThreadRef(props.threadRef.environmentId, subagent.threadId);
  const statusLabel = threadRelationshipStatusLabel(subagent.status, m);
  const activity = useActivityLine(agentGraphNodeActivity(props.node));
  return (
    <NodeCardFrame
      icon={<ThreadRelationshipIcon driver={subagent.driver} status={subagent.status} />}
      title={subagent.title ?? gt`Subagent`}
      detail={subagent.model === null ? statusLabel : `${statusLabel} · ${subagent.model}`}
      activity={activity}
      // A provider subagent has no thread of its own; its launcher's timeline shows its work.
      handlers={
        ownerRef.threadId === props.threadRef.threadId
          ? {}
          : {
              onClick: () =>
                void navigate({
                  to: "/$environmentId/$threadId",
                  params: buildThreadRouteParams(ownerRef),
                }),
            }
      }
    />
  );
}

function RemoteNodeCard(props: {
  readonly node: Extract<AgentGraphNode, { kind: "native" | "remote" }>;
  readonly threadRef: ScopedThreadRef;
}) {
  const gt = useGT();
  const m = useMessages();
  const trigger = useSideThreadTrigger();
  const { subagent } = props.node;
  const remoteChild = subagent.remoteChild;
  const title = remoteChild?.title ?? subagent.title ?? gt`Subagent`;
  const opener = useLinkedThreadOpener(props.threadRef, remoteChild, title);
  const statusLabel = threadRelationshipStatusLabel(subagent.status, m);
  const activity = useActivityLine(agentGraphNodeActivity(props.node));
  const label = remoteChild?.label ?? "";
  return (
    <NodeCardFrame
      disabled={opener === null}
      icon={<ThreadRelationshipIcon status={subagent.status} />}
      title={title}
      detail={gt`${{ status: statusLabel }} · on ${{ label }}`}
      activity={activity}
      handlers={opener ? trigger(opener.open, { panel: opener.mode === "linked" }) : {}}
    />
  );
}

function OutsideNodeCard(props: {
  readonly node: Extract<AgentGraphNode, { kind: "outside" }>;
  readonly threadRef: ScopedThreadRef;
  readonly providers: ReadonlyArray<ServerProvider> | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigate = useNavigate();
  const ref = scopeThreadRef(props.threadRef.environmentId, props.node.threadId);
  // Shown with its live status when this client has its shell, as most open threads are.
  const shell = useQuietThreadShell(ref);
  const provider = props.providers?.find((entry) => entry.instanceId === shell?.providerInstanceId);
  const status =
    shell === null
      ? null
      : shell.hasPendingUserInput || shell.hasPendingApprovals
        ? "waiting"
        : (shell.runtime?.status ?? null);
  return (
    <NodeCardFrame
      icon={
        <ThreadRelationshipIcon
          driver={provider?.driver}
          provider={provider}
          status={status}
          fallbackIcon={MessagesSquareIcon}
        />
      }
      title={shell?.title ?? props.node.title}
      detail={
        status === null
          ? gt`Another thread`
          : gt`${{ status: threadRelationshipStatusLabel(status, m) }} · another thread`
      }
      handlers={{
        onClick: () =>
          void navigate({ to: "/$environmentId/$threadId", params: buildThreadRouteParams(ref) }),
      }}
    />
  );
}
