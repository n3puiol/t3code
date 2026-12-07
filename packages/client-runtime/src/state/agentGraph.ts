import { msg } from "gt-i18n";
import {
  ORCHESTRATION_V2_WS_METHODS,
  type EnvironmentId,
  type OrchestrationV2ContextTransferType,
  type OrchestrationV2ShellSnapshot,
  type OrchestrationV2ThreadFamilyLinks,
  type OrchestrationV2ThreadFamilyLinkSubagent,
  type OrchestrationV2ThreadShell,
  type ThreadId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { Atom } from "effect/reactivity";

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
}

const agentGraphThreadKey = (threadId: ThreadId) => `thread:${threadId}`;
const subagentKey = (id: string) => `subagent:${id}`;

const millis = (value: DateTime.Utc | null | undefined) =>
  value === null || value === undefined ? 0 : DateTime.toEpochMillis(value);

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
  const subagents = input.links?.subagents ?? [];
  for (const subagent of subagents) keys.add(subagentKey(subagent.id));

  for (const thread of input.threads) {
    const key = agentGraphThreadKey(thread.id);
    const parentThreadId =
      thread.forkedFrom?.type === "run"
        ? thread.forkedFrom.threadId
        : thread.lineage.parentThreadId;
    const parentKey = parentThreadId === null ? null : agentGraphThreadKey(parentThreadId);
    const placed = parentKey !== null && keys.has(parentKey) ? parentKey : null;
    nodes.push({
      key,
      kind: "thread",
      parentKey: placed,
      createdAtMs: millis(thread.createdAt),
      thread,
    });
    if (placed !== null) {
      edges.push({
        key: `${placed}>${key}`,
        kind: treeEdgeKind(thread),
        from: placed,
        to: key,
        tree: true,
        status: thread.activityRunStatus ?? thread.status,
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

  return {
    rootThreadId: input.rootThreadId,
    nodes,
    edges,
    truncated: input.links?.truncated ?? false,
  };
}

export const AGENT_GRAPH_NODE_WIDTH = 220;
export const AGENT_GRAPH_NODE_HEIGHT = 64;
const COLUMN_GAP = 24;
const ROW_GAP = 56;
const LANE_GAP = 10;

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
      const dx = shift(edge, `${edge.from}>${edge.to}`);
      edges.push({ edge, path: treePath(from, to, dx), towardStart: false });
    } else if (parentOf.get(edge.from) === edge.to) {
      const dx = shift(edge, `${edge.to}>${edge.from}`);
      edges.push({ edge, path: treePath(to, from, dx), towardStart: true });
    } else {
      edges.push({ edge, path: crossPath(from, to), towardStart: false });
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

function treePath(from: AgentGraphLayoutNode, to: AgentGraphLayoutNode, dx = 0): string {
  const x1 = from.x + AGENT_GRAPH_NODE_WIDTH / 2 + dx;
  const y1 = from.y + AGENT_GRAPH_NODE_HEIGHT;
  const x2 = to.x + AGENT_GRAPH_NODE_WIDTH / 2 + dx;
  const y2 = to.y;
  const bend = (y2 - y1) / 2;
  return `M ${x1} ${y1} C ${x1} ${y1 + bend}, ${x2} ${y2 - bend}, ${x2} ${y2}`;
}

function crossPath(from: AgentGraphLayoutNode, to: AgentGraphLayoutNode): string {
  const x1 = from.x + AGENT_GRAPH_NODE_WIDTH;
  const y1 = from.y + AGENT_GRAPH_NODE_HEIGHT / 2;
  const x2 = to.x + AGENT_GRAPH_NODE_WIDTH;
  const y2 = to.y + AGENT_GRAPH_NODE_HEIGHT / 2;
  const bow = COLUMN_GAP + Math.abs(y2 - y1) / 4 + Math.abs(x2 - x1) / 8;
  const reach = Math.max(x1, x2) + bow;
  return `M ${x1} ${y1} C ${reach} ${y1}, ${reach} ${y2}, ${x2} ${y2}`;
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
 * plus one links read. The read repeats only when a member's runs, running subagents or background
 * tasks change, which is when detached subagents and transfers appear or settle.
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
  };
}
