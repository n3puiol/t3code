import { msg } from "gt-i18n";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type EnvironmentId,
  type OrchestrationV2ContextTransferType,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamilyLinkActivity,
  type OrchestrationV2ThreadFamilyLinks,
  type OrchestrationV2ThreadFamilyLinkSubagent,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom, type AtomRegistry } from "effect/reactivity";

import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as EnvironmentRegistry from "../connection/registry.ts";
import { translatableMessage } from "../errors/translatable.ts";
import { EnvironmentRpcUnavailableError, request } from "../rpc/client.ts";
import { arrayElementsEqual } from "./entities.ts";
import { createEnvironmentQueryAtomFamily, selectEnvironmentQueryData } from "./runtime.ts";

export type AgentGraphTreeEdgeKind =
  | "subagent"
  | "fork"
  | "side_chat"
  | "workflow_step"
  | "native"
  | "remote";
export type AgentGraphEdgeKind =
  | AgentGraphTreeEdgeKind
  | Exclude<OrchestrationV2ContextTransferType, "fork" | "subagent_spawn">
  | "message";

export type AgentGraphNode =
  | {
      readonly key: string;
      readonly kind: "thread";
      readonly parentKey: string | null;
      readonly createdAtMs: number;
      readonly thread: OrchestrationV2ThreadShell;
      /** The subagent record this thread mirrors, whose status and progress stand for it. */
      readonly subagent: OrchestrationV2ThreadFamilyLinkSubagent | null;
      readonly latestStep: OrchestrationV2ThreadFamilyLinkActivity | null;
    }
  | {
      readonly key: string;
      readonly kind: "native" | "remote";
      readonly parentKey: string;
      readonly createdAtMs: number;
      readonly subagent: OrchestrationV2ThreadFamilyLinkSubagent;
    }
  | {
      /** A thread of another family that an agent here messaged, or that messaged one here. */
      readonly key: string;
      readonly kind: "outside";
      readonly parentKey: null;
      readonly createdAtMs: number;
      readonly threadId: ThreadId;
      readonly title: string;
    };

export interface AgentGraphEdge {
  readonly key: string;
  readonly kind: AgentGraphEdgeKind;
  readonly from: string;
  readonly to: string;
  /** Tree edges place nodes; the rest are drawn over the tree and never move it. */
  readonly tree: boolean;
  readonly status: string | null;
  /** How many messages a `message` edge stands for. */
  readonly count?: number;
}

export interface AgentGraph {
  readonly rootThreadId: ThreadId;
  readonly nodes: ReadonlyArray<AgentGraphNode>;
  readonly edges: ReadonlyArray<AgentGraphEdge>;
  readonly truncated: boolean;
  /** Some agent is at work, so statuses and progress lines keep changing. */
  readonly live: boolean;
}

const agentGraphThreadKey = (threadId: ThreadId) => `thread:${threadId}`;
const subagentKey = (id: string) => `subagent:${id}`;

const millis = (value: DateTime.Utc | null | undefined) =>
  value === null || value === undefined ? 0 : DateTime.toEpochMillis(value);

const ACTIVE_SUBAGENT_STATUSES = new Set(["pending", "running", "waiting"]);

/** A thread's run status, or for a thread that mirrors a subagent, the subagent's. */
export function agentGraphThreadStatus(
  thread: OrchestrationV2ThreadShell,
  subagent: OrchestrationV2ThreadFamilyLinkSubagent | null,
): string {
  if (thread.activityRunStatus) return thread.activityRunStatus;
  // A provider subagent's mirror thread never runs itself, so it stays idle throughout.
  if (subagent !== null && thread.status === "idle") return subagent.status;
  return thread.status;
}

const oneLine = (text: string | undefined | null) => {
  const line = text?.replace(/\s+/g, " ").trim().slice(0, 200) ?? "";
  return line.length === 0 ? null : line;
};

export type AgentGraphActivity =
  | {
      readonly kind: "command" | "tool" | "file" | "subagent";
      /** The command, tool, file or subagent the step names, for "Running …" style copy. */
      readonly subject: string;
    }
  | {
      /** Text that reads on its own: a thought, a reply, or a provider's progress line. */
      readonly kind: "text";
      readonly text: string;
    };

function stepActivity(step: OrchestrationV2ThreadFamilyLinkActivity): AgentGraphActivity | null {
  const text = oneLine(step.text);
  if (text === null) return null;
  switch (step.type) {
    case "command_execution":
      return { kind: "command", subject: text };
    case "dynamic_tool":
      // MCP tools arrive as mcp__<server>__<tool>; the tool alone reads best.
      return { kind: "tool", subject: text.split("__").at(-1) ?? text };
    case "file_change":
      return { kind: "file", subject: text.split("/").at(-1) ?? text };
    case "subagent":
      return { kind: "subagent", subject: text };
    case "reasoning":
    case "assistant_message":
      return { kind: "text", text };
  }
}

const textActivity = (text: string | undefined | null): AgentGraphActivity | null => {
  const line = oneLine(text);
  return line === null ? null : { kind: "text", text: line };
};

/** What the agent is doing now, or once it stops, the last thing it said. */
export function agentGraphNodeActivity(node: AgentGraphNode): AgentGraphActivity | null {
  switch (node.kind) {
    case "thread": {
      const status = agentGraphThreadStatus(node.thread, node.subagent);
      if (ACTIVE_SUBAGENT_STATUSES.has(status)) {
        return (
          (node.latestStep === null ? null : stepActivity(node.latestStep)) ??
          textActivity(node.subagent?.progress)
        );
      }
      return node.latestStep?.type === "assistant_message"
        ? stepActivity(node.latestStep)
        : textActivity(node.thread.latestVisibleMessage?.text);
    }
    case "native":
    case "remote":
      return ACTIVE_SUBAGENT_STATUSES.has(node.subagent.status)
        ? textActivity(node.subagent.progress)
        : null;
    case "outside":
      return null;
  }
}

function treeEdgeKind(thread: OrchestrationV2ThreadShell): AgentGraphTreeEdgeKind {
  if (thread.lineage.workflowStep === true) return "workflow_step";
  if (thread.lineage.sideChat === true) return "side_chat";
  return thread.lineage.relationshipToParent === "subagent" ? "subagent" : "fork";
}

/**
 * One family as a forest: threads hang from their lineage parent, detached subagents from the
 * subagent or thread that launched them, and transfers and agent messages become cross edges. A
 * node whose parent is not in the family (archived, or outside the read) starts its own tree, as
 * does each thread outside the family that messaged it or that it messaged.
 */
export function buildAgentGraph(input: {
  readonly rootThreadId: ThreadId;
  readonly threads: ReadonlyArray<OrchestrationV2ThreadShell>;
  readonly links: OrchestrationV2ThreadFamilyLinks | null;
}): AgentGraph {
  const nodes: AgentGraphNode[] = [];
  const edges: AgentGraphEdge[] = [];
  const keys = new Set(input.threads.map((thread) => agentGraphThreadKey(thread.id)));
  // A subagent with a thread in the family is that thread's node; the rest get nodes of their own.
  const mirrored = new Map<ThreadId, OrchestrationV2ThreadFamilyLinkSubagent>();
  const subagents: OrchestrationV2ThreadFamilyLinkSubagent[] = [];
  for (const subagent of input.links?.subagents ?? []) {
    if (subagent.childThreadId === undefined) subagents.push(subagent);
    else if (keys.has(agentGraphThreadKey(subagent.childThreadId))) {
      // Newest first, so a relaunched child keeps its latest record.
      if (!mirrored.has(subagent.childThreadId)) mirrored.set(subagent.childThreadId, subagent);
    }
  }
  for (const subagent of subagents) keys.add(subagentKey(subagent.id));
  const latestSteps = new Map(
    (input.links?.activities ?? []).map((step) => [step.threadId, step] as const),
  );

  for (const thread of input.threads) {
    const key = agentGraphThreadKey(thread.id);
    const parentThreadId =
      thread.forkedFrom?.type === "run"
        ? thread.forkedFrom.threadId
        : thread.lineage.parentThreadId;
    const parentKey = parentThreadId === null ? null : agentGraphThreadKey(parentThreadId);
    const placed = parentKey !== null && keys.has(parentKey) ? parentKey : null;
    const subagent = mirrored.get(thread.id) ?? null;
    nodes.push({
      key,
      kind: "thread",
      parentKey: placed,
      createdAtMs: millis(thread.createdAt),
      thread,
      subagent,
      latestStep: latestSteps.get(thread.id) ?? null,
    });
    if (placed !== null) {
      edges.push({
        key: `${placed}>${key}`,
        kind: treeEdgeKind(thread),
        from: placed,
        to: key,
        tree: true,
        status: agentGraphThreadStatus(thread, subagent),
      });
    }
  }

  for (const subagent of subagents) {
    const key = subagentKey(subagent.id);
    const nested = subagentKey(subagent.parentNodeId);
    const parentKey =
      nested !== key && keys.has(nested) ? nested : agentGraphThreadKey(subagent.threadId);
    if (!keys.has(parentKey)) continue;
    const kind = subagent.remoteChild === undefined ? "native" : "remote";
    nodes.push({
      key,
      kind,
      parentKey,
      createdAtMs: millis(subagent.startedAt),
      subagent,
    });
    edges.push({
      key: `${parentKey}>${key}`,
      kind,
      from: parentKey,
      to: key,
      tree: true,
      status: subagent.status,
    });
  }

  // Outside threads start their own trees, after the family's.
  for (const outside of input.links?.outsideThreads ?? []) {
    const key = agentGraphThreadKey(outside.threadId);
    if (keys.has(key)) continue;
    keys.add(key);
    nodes.push({
      key,
      kind: "outside",
      parentKey: null,
      createdAtMs: Number.MAX_SAFE_INTEGER,
      threadId: outside.threadId,
      title: outside.title,
    });
  }

  const placedKeys = new Set(nodes.map((node) => node.key));
  const seenTransfers = new Set<string>();
  // Newest first, so a repeated hand-off keeps its latest status.
  for (const transfer of input.links?.transfers ?? []) {
    if (transfer.type === "fork" || transfer.type === "subagent_spawn") continue;
    const from = agentGraphThreadKey(transfer.sourceThreadId);
    const to = agentGraphThreadKey(transfer.targetThreadId);
    const key = `${from}>${to}:${transfer.type}`;
    if (!placedKeys.has(from) || !placedKeys.has(to) || seenTransfers.has(key)) continue;
    seenTransfers.add(key);
    edges.push({ key, kind: transfer.type, from, to, tree: false, status: transfer.status });
  }
  for (const link of input.links?.messages ?? []) {
    const from = agentGraphThreadKey(link.senderThreadId);
    const to = agentGraphThreadKey(link.targetThreadId);
    if (!placedKeys.has(from) || !placedKeys.has(to)) continue;
    edges.push({
      key: `${from}>${to}:message`,
      kind: "message",
      from,
      to,
      tree: false,
      status: null,
      count: link.count,
    });
  }

  const live = nodes.some((node) =>
    node.kind === "thread"
      ? node.thread.activeRunId !== null ||
        (node.thread.runningSubagentCount ?? 0) > 0 ||
        ACTIVE_SUBAGENT_STATUSES.has(agentGraphThreadStatus(node.thread, node.subagent))
      : node.kind !== "outside" && ACTIVE_SUBAGENT_STATUSES.has(node.subagent.status),
  );
  return {
    rootThreadId: input.rootThreadId,
    nodes,
    edges,
    truncated: input.links?.truncated ?? false,
    live,
  };
}

export const AGENT_GRAPH_NODE_WIDTH = 220;
export const AGENT_GRAPH_NODE_HEIGHT = 82;
const COLUMN_GAP = 24;
const ROW_GAP = 56;
const LANE_GAP = 10;
/** Edges stop short of the cards so arrowheads stay clear of their borders. */
const EDGE_INSET = 4;
/** Every edge leaves and meets a card along a straight run, which an arrowhead sits on. */
const EDGE_STUB = 10;

export interface AgentGraphLayoutNode {
  readonly node: AgentGraphNode;
  readonly x: number;
  readonly y: number;
  readonly depth: number;
}

export interface AgentGraphLayoutEdge {
  readonly edge: AgentGraphEdge;
  /** An SVG path in the layout's coordinates, always drawn from parent to child for tree pairs. */
  readonly path: string;
  /**
   * A cross edge between a parent and its child follows their tree edge instead of a curve of its
   * own; `towardStart` says it points from the child back to the parent.
   */
  readonly towardStart: boolean;
  /**
   * The straight run at the end the edge points to, drawn toward the card it reaches. A dashed
   * edge can end in a gap, so its arrowhead goes on this solid run instead.
   */
  readonly head: string;
}

export interface AgentGraphLayout {
  readonly nodes: ReadonlyArray<AgentGraphLayoutNode>;
  readonly edges: ReadonlyArray<AgentGraphLayoutEdge>;
  readonly width: number;
  readonly height: number;
}

const byAge = (left: AgentGraphNode, right: AgentGraphNode) =>
  left.createdAtMs - right.createdAtMs ||
  (left.key < right.key ? -1 : left.key > right.key ? 1 : 0);

/**
 * Top-down tidy tree: leaves take consecutive columns in age order and each parent centres over
 * its children. Cross edges bow out to the right so they never cross a node's box.
 */
export function layoutAgentGraph(graph: AgentGraph): AgentGraphLayout {
  const children = new Map<string | null, AgentGraphNode[]>();
  for (const node of graph.nodes) {
    const siblings = children.get(node.parentKey);
    if (siblings === undefined) children.set(node.parentKey, [node]);
    else siblings.push(node);
  }
  for (const siblings of children.values()) siblings.sort(byAge);

  const placed = new Map<string, AgentGraphLayoutNode>();
  let nextColumn = 0;
  let maxDepth = 0;
  const place = (node: AgentGraphNode, depth: number): number => {
    maxDepth = Math.max(maxDepth, depth);
    const kids = children.get(node.key) ?? [];
    let column: number;
    if (kids.length === 0) {
      column = nextColumn;
      nextColumn += 1;
    } else {
      const columns = kids.map((kid) => place(kid, depth + 1));
      column = (columns[0]! + columns[columns.length - 1]!) / 2;
    }
    placed.set(node.key, {
      node,
      x: column * (AGENT_GRAPH_NODE_WIDTH + COLUMN_GAP),
      y: depth * (AGENT_GRAPH_NODE_HEIGHT + ROW_GAP),
      depth,
    });
    return column;
  };
  for (const root of children.get(null) ?? []) place(root, 0);

  const parentOf = new Map(graph.nodes.map((node) => [node.key, node.parentKey]));
  // Cross edges along one parent-child pair fan out beside each other instead of overlapping.
  const lanes = new Map<string, number>();
  const laneCounts = new Map<string, number>();
  for (const edge of graph.edges) {
    if (edge.tree) continue;
    const pair =
      parentOf.get(edge.to) === edge.from
        ? `${edge.from}>${edge.to}`
        : parentOf.get(edge.from) === edge.to
          ? `${edge.to}>${edge.from}`
          : null;
    if (pair === null) continue;
    const lane = laneCounts.get(pair) ?? 0;
    lanes.set(edge.key, lane);
    laneCounts.set(pair, lane + 1);
  }
  const shift = (edge: AgentGraphEdge, pair: string) => {
    const lane = lanes.get(edge.key);
    const count = laneCounts.get(pair) ?? 1;
    return lane === undefined ? 0 : (lane - (count - 1) / 2) * LANE_GAP;
  };
  const edges: AgentGraphLayoutEdge[] = [];
  for (const edge of graph.edges) {
    const from = placed.get(edge.from);
    const to = placed.get(edge.to);
    if (from === undefined || to === undefined) continue;
    if (edge.tree || parentOf.get(edge.to) === edge.from) {
      const route = treeRoute(from, to, shift(edge, `${edge.from}>${edge.to}`));
      edges.push({ edge, path: route.path, towardStart: false, head: route.endHead });
    } else if (parentOf.get(edge.from) === edge.to) {
      const route = treeRoute(to, from, shift(edge, `${edge.to}>${edge.from}`));
      edges.push({ edge, path: route.path, towardStart: true, head: route.startHead });
    } else {
      const route = crossRoute(from, to);
      edges.push({ edge, path: route.path, towardStart: false, head: route.endHead });
    }
  }

  return {
    nodes: graph.nodes.flatMap((node) => {
      const layoutNode = placed.get(node.key);
      return layoutNode === undefined ? [] : [layoutNode];
    }),
    edges,
    width: Math.max(0, nextColumn * (AGENT_GRAPH_NODE_WIDTH + COLUMN_GAP) - COLUMN_GAP),
    height: (maxDepth + 1) * (AGENT_GRAPH_NODE_HEIGHT + ROW_GAP) - ROW_GAP,
  };
}

function treeRoute(from: AgentGraphLayoutNode, to: AgentGraphLayoutNode, dx = 0) {
  const x1 = from.x + AGENT_GRAPH_NODE_WIDTH / 2 + dx;
  const y1 = from.y + AGENT_GRAPH_NODE_HEIGHT + EDGE_INSET;
  const x2 = to.x + AGENT_GRAPH_NODE_WIDTH / 2 + dx;
  const y2 = to.y - EDGE_INSET;
  const top = y1 + EDGE_STUB;
  const bottom = y2 - EDGE_STUB;
  const bend = (bottom - top) / 2;
  return {
    path: `M ${x1} ${y1} V ${top} C ${x1} ${top + bend}, ${x2} ${bottom - bend}, ${x2} ${bottom} V ${y2}`,
    endHead: `M ${x2} ${bottom} L ${x2} ${y2}`,
    startHead: `M ${x1} ${top} L ${x1} ${y1}`,
  };
}

function crossRoute(from: AgentGraphLayoutNode, to: AgentGraphLayoutNode) {
  const x1 = from.x + AGENT_GRAPH_NODE_WIDTH + EDGE_INSET;
  const y1 = from.y + AGENT_GRAPH_NODE_HEIGHT / 2;
  const x2 = to.x + AGENT_GRAPH_NODE_WIDTH + EDGE_INSET;
  const y2 = to.y + AGENT_GRAPH_NODE_HEIGHT / 2;
  const bow = COLUMN_GAP + Math.abs(y2 - y1) / 4 + Math.abs(x2 - x1) / 8;
  const reach = Math.max(x1, x2) + bow;
  const out = x1 + EDGE_STUB;
  const back = x2 + EDGE_STUB;
  return {
    path: `M ${x1} ${y1} H ${out} C ${reach} ${y1}, ${reach} ${y2}, ${back} ${y2} H ${x2}`,
    endHead: `M ${back} ${y2} L ${x2} ${y2}`,
  };
}

const NO_LINKS: OrchestrationV2ThreadFamilyLinks = {
  rootThreadId: null,
  subagents: [],
  transfers: [],
  messages: [],
  outsideThreads: [],
  truncated: false,
};
const NO_THREADS: ReadonlyArray<OrchestrationV2ThreadShell> = [];

/**
 * A family's agent graph from the merged shell (mount the family first, as the thread route does)
 * plus one links read. The read repeats when a member's runs, running subagents or background
 * tasks change, and on `refreshLinks`, which a visible graph calls while it is live: subagent
 * statuses and progress lines change mid-run without touching the shell.
 */
export function createAgentGraphAtoms<R, ER>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry.EnvironmentRegistry | R, ER>,
  snapshotAtom: (environmentId: EnvironmentId) => Atom.Atom<OrchestrationV2ShellSnapshot | null>,
) {
  const familyThreadsAtom = Atom.family((key: string) => {
    const [environmentId, rootThreadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    let previous = NO_THREADS;
    return Atom.make((get) => {
      const threads =
        get(snapshotAtom(environmentId))?.threads.filter(
          (thread) => thread.lineage.rootThreadId === rootThreadId,
        ) ?? NO_THREADS;
      if (!arrayElementsEqual(previous, threads)) previous = threads;
      return previous;
    }).pipe(Atom.withLabel(`agent-graph-family-threads:${key}`));
  });
  const familyKey = (environmentId: EnvironmentId, rootThreadId: ThreadId) =>
    JSON.stringify([environmentId, rootThreadId]);

  const linksAtom = createEnvironmentQueryAtomFamily(runtime, {
    label: "environment-data:orchestration:thread-family-links",
    staleTimeMs: Number.POSITIVE_INFINITY,
    idleTtlMs: 60_000,
    refreshTrigger: ({
      environmentId,
      input,
    }: {
      readonly environmentId: EnvironmentId;
      readonly input: { readonly threadId: ThreadId };
    }) =>
      Atom.make((get) =>
        [...get(familyThreadsAtom(familyKey(environmentId, input.threadId)))]
          .map(
            (thread) =>
              `${thread.id}:${thread.latestRunId}:${thread.activeRunId}:${thread.runningSubagentCount ?? 0}:${thread.pendingBackgroundTasks?.length ?? 0}`,
          )
          .sort()
          .join("|"),
      ),
    execute: Effect.fn("AgentGraph.readLinks")(function* (input: { readonly threadId: ThreadId }) {
      const supervisor = yield* EnvironmentSupervisor.EnvironmentSupervisor;
      const session = yield* SubscriptionRef.get(supervisor.session);
      if (Option.isNone(session)) {
        return yield* new EnvironmentRpcUnavailableError({
          environmentId: supervisor.target.environmentId,
          ...translatableMessage(msg("The environment has no session.")),
        });
      }
      const config = yield* session.value.initialConfig;
      // Older servers: the graph still shows every thread, without detached subagents or transfers.
      if (config.threadFamilyLinks !== true) return NO_LINKS;
      return yield* request(ORCHESTRATION_V2_WS_METHODS.getThreadFamilyLinks, input);
    }),
  });

  // Its own atom so other threads' shell updates stop here instead of rebuilding the graph.
  const rootAtom = Atom.family((key: string) => {
    const [environmentId, threadId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    return Atom.make(
      (get): ThreadId | null =>
        get(snapshotAtom(environmentId))?.threads.find((candidate) => candidate.id === threadId)
          ?.lineage.rootThreadId ?? null,
    ).pipe(Atom.withLabel(`agent-graph-root:${key}`));
  });

  /** The graph of the family `threadId` belongs to; null until its shell is known. */
  const graphAtom = Atom.family((key: string) => {
    const [environmentId] = JSON.parse(key) as [EnvironmentId, ThreadId];
    return Atom.make((get): AgentGraph | null => {
      const rootThreadId = get(rootAtom(key));
      if (rootThreadId === null) return null;
      return buildAgentGraph({
        rootThreadId,
        threads: get(familyThreadsAtom(familyKey(environmentId, rootThreadId))),
        links: selectEnvironmentQueryData(
          get(linksAtom({ environmentId, input: { threadId: rootThreadId } })),
        ),
      });
    }).pipe(Atom.withLabel(`agent-graph:${key}`));
  });

  return {
    graphAtom: (environmentId: EnvironmentId, threadId: ThreadId) =>
      graphAtom(JSON.stringify([environmentId, threadId])),
    refreshLinks: (
      registry: AtomRegistry.AtomRegistry,
      environmentId: EnvironmentId,
      rootThreadId: ThreadId,
    ) => registry.refresh(linksAtom({ environmentId, input: { threadId: rootThreadId } })),
  };
}
