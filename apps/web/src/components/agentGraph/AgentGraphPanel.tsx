import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AGENT_GRAPH_NODE_HEIGHT,
  AGENT_GRAPH_NODE_WIDTH,
  layoutAgentGraph,
  type AgentGraphEdgeKind,
  type AgentGraphLayoutNode,
  type AgentGraphNode,
} from "@t3tools/client-runtime/state/agent-graph";
import type { ScopedThreadRef, ServerProvider } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { msg, useGT, useMessages } from "gt-react";
import { MessagesSquareIcon, MinusIcon, NetworkIcon, PlusIcon } from "lucide-react";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

import { useSideThreadTrigger } from "../../hooks/useSideThreadTrigger";
import { openSideThread, resolveThreadOpenRoute } from "../../lib/sideChatPane";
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

const ZOOM_STEPS = [0.5, 0.67, 0.8, 1, 1.25] as const;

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
      return "fill-success";
    case "remote":
      return "fill-warning";
    default:
      return "fill-info";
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
  const [zoomIndex, setZoomIndex] = useState(ZOOM_STEPS.indexOf(1));
  const markerId = useId();
  const currentNodeRef = useRef<HTMLDivElement>(null);
  const hasGraph = graph !== null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- holds the family's rows the shell leaves out (idle subagents) while the graph shows them
  useEffect(
    () => threadFamilies.mount(appAtomRegistry, threadRef.environmentId, threadRef.threadId),
    [threadRef.environmentId, threadRef.threadId],
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- scrolls the DOM to the open thread once its node exists
  useEffect(() => {
    if (hasGraph) currentNodeRef.current?.scrollIntoView({ block: "nearest", inline: "center" });
  }, [hasGraph]);

  if (graph === null) {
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

  const layout = layoutAgentGraph(graph);
  const scale = ZOOM_STEPS[zoomIndex] ?? 1;
  const currentKey = `thread:${threadRef.threadId}`;
  const kinds = [...new Set(layout.edges.map(({ edge }) => edge.kind))];
  const alone = layout.nodes.length <= 1;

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
          disabled={zoomIndex === 0}
          onClick={() => setZoomIndex((index) => Math.max(0, index - 1))}
        >
          <MinusIcon />
        </Button>
        <Button
          size="compact"
          variant="ghost"
          aria-label={gt`Reset zoom`}
          onClick={() => setZoomIndex(ZOOM_STEPS.indexOf(1))}
        >
          {`${Math.round(scale * 100)}%`}
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label={gt`Zoom in`}
          disabled={zoomIndex === ZOOM_STEPS.length - 1}
          onClick={() => setZoomIndex((index) => Math.min(ZOOM_STEPS.length - 1, index + 1))}
        >
          <PlusIcon />
        </Button>
      </div>
      {graph.truncated ? (
        <p className="shrink-0 border-b bg-muted/40 px-3 py-1.5 text-xs text-muted-foreground">
          {gt`This family is large, so its oldest provider subagents and transfers are not shown.`}
        </p>
      ) : null}
      <div className="min-h-0 flex-1 overflow-auto p-4">
        <div
          className="relative"
          style={{ width: layout.width * scale + 48, height: layout.height * scale }}
        >
          <div
            className="absolute top-0 left-0 origin-top-left"
            style={{ width: layout.width + 48, height: layout.height, scale }}
          >
            <svg
              width={layout.width + 48}
              height={layout.height}
              className="absolute inset-0 overflow-visible"
              aria-hidden="true"
            >
              <defs>
                {kinds.map((kind) => (
                  <marker
                    key={kind}
                    id={`${markerId}-${kind}`}
                    viewBox="0 0 8 8"
                    refX="7"
                    refY="4"
                    markerWidth="6"
                    markerHeight="6"
                    orient="auto-start-reverse"
                  >
                    <path d="M 0 0 L 8 4 L 0 8 z" className={arrowClassName(kind)} />
                  </marker>
                ))}
              </defs>
              {layout.edges.map(({ edge, path, towardStart }) => (
                <path
                  key={edge.key}
                  d={path}
                  fill="none"
                  strokeWidth={edge.tree ? 1.5 : 1.75}
                  strokeDasharray={edgeDash(edge.kind)}
                  markerStart={
                    !edge.tree && towardStart ? `url(#${markerId}-${edge.kind})` : undefined
                  }
                  markerEnd={
                    !edge.tree && !towardStart ? `url(#${markerId}-${edge.kind})` : undefined
                  }
                  className={edgeClassName(edge.kind)}
                >
                  <title>
                    {edge.count === undefined || edge.count < 2
                      ? m(EDGE_LABELS[edge.kind])
                      : `${m(EDGE_LABELS[edge.kind])} ×${edge.count}`}
                  </title>
                </path>
              ))}
            </svg>
            {layout.nodes.map((placed) => (
              <div
                key={placed.node.key}
                ref={placed.node.key === currentKey ? currentNodeRef : undefined}
                className="absolute"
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
        </div>
        {alone ? (
          <p className="mt-4 max-w-xs text-xs text-muted-foreground">
            {gt`This thread has no subagents, forks or side chats yet. They appear here as agents start them.`}
          </p>
        ) : null}
      </div>
    </div>
  );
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
  readonly handlers: Record<string, unknown>;
}) {
  return (
    <button
      type="button"
      aria-current={props.current ? "true" : undefined}
      aria-disabled={props.disabled || undefined}
      className={cn(
        "flex size-full items-start gap-2 rounded-lg border bg-card px-2.5 py-2 text-left shadow-xs outline-none transition-colors",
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
  const status = needsInput ? "waiting" : (thread.activityRunStatus ?? thread.status);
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
  return (
    <NodeCardFrame
      icon={<ThreadRelationshipIcon driver={subagent.driver} status={subagent.status} />}
      title={subagent.title ?? gt`Subagent`}
      detail={subagent.model === null ? statusLabel : `${statusLabel} · ${subagent.model}`}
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
  const label = remoteChild?.label ?? "";
  return (
    <NodeCardFrame
      disabled={opener === null}
      icon={<ThreadRelationshipIcon status={subagent.status} />}
      title={title}
      detail={gt`${{ status: statusLabel }} · on ${{ label }}`}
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
