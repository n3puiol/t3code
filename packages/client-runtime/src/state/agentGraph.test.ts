import { describe, expect, it } from "vite-plus/test";
import {
  ContextTransferId,
  NodeId,
  ProviderDriverKind,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadFamilyLinkSubagent,
  type OrchestrationV2ThreadFamilyLinkTransfer,
  type OrchestrationV2ThreadShell,
  EnvironmentId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import {
  AGENT_GRAPH_NODE_HEIGHT,
  AGENT_GRAPH_NODE_WIDTH,
  agentGraphNodeActivity,
  agentGraphThreadStatus,
  buildAgentGraph,
  layoutAgentGraph,
} from "./agentGraph.ts";
import { v2ThreadShell } from "./orchestrationV2TestFixtures.ts";

const root = ThreadId.make("root");
const at = (seconds: number) => DateTime.makeUnsafe(Date.UTC(2026, 5, 20, 0, 0, seconds));

function thread(
  id: string,
  createdSecond: number,
  lineage: Partial<OrchestrationV2ThreadShell["lineage"]> = {},
  forkedFromRunOf?: ThreadId,
): OrchestrationV2ThreadShell {
  return {
    ...v2ThreadShell,
    id: ThreadId.make(id),
    title: id,
    createdAt: at(createdSecond),
    lineage: { rootThreadId: root, parentThreadId: null, relationshipToParent: null, ...lineage },
    forkedFrom:
      forkedFromRunOf === undefined
        ? null
        : { type: "run", threadId: forkedFromRunOf, runId: RunId.make(`run:${id}`) },
  };
}

function subagent(
  id: string,
  threadId: string,
  input: {
    parentNodeId?: string;
    remote?: boolean;
    startedSecond?: number;
    childThreadId?: string;
    progress?: string;
  } = {},
): OrchestrationV2ThreadFamilyLinkSubagent {
  return {
    id: NodeId.make(id),
    threadId: ThreadId.make(threadId),
    parentNodeId: NodeId.make(input.parentNodeId ?? `${id}:root-node`),
    origin: input.remote === true ? "app_owned" : "provider_native",
    driver: ProviderDriverKind.make("claudeAgent"),
    title: id,
    model: null,
    status: "running",
    ...(input.childThreadId === undefined
      ? {}
      : { childThreadId: ThreadId.make(input.childThreadId) }),
    ...(input.progress === undefined ? {} : { progress: input.progress }),
    ...(input.remote === true
      ? {
          remoteChild: {
            environmentId: EnvironmentId.make("vps"),
            threadId: ThreadId.make("there"),
            label: "vps",
          },
        }
      : {}),
    startedAt: at(input.startedSecond ?? 30),
    completedAt: null,
  };
}

function transfer(
  id: string,
  type: OrchestrationV2ThreadFamilyLinkTransfer["type"],
  source: string,
  target: string,
  status: OrchestrationV2ThreadFamilyLinkTransfer["status"] = "consumed",
): OrchestrationV2ThreadFamilyLinkTransfer {
  return {
    id: ContextTransferId.make(id),
    type,
    sourceThreadId: ThreadId.make(source),
    targetThreadId: ThreadId.make(target),
    status,
    createdAt: at(40),
  };
}

function message(sender: string, target: string, count: number) {
  return {
    senderThreadId: ThreadId.make(sender),
    targetThreadId: ThreadId.make(target),
    count,
    latestAt: at(45),
  };
}

const family = [
  thread("root", 0),
  thread("child", 1, { parentThreadId: root, relationshipToParent: "subagent" }),
  thread("fork", 2, { parentThreadId: null, relationshipToParent: "fork" }, root),
  thread("side", 3, { parentThreadId: root, relationshipToParent: "fork", sideChat: true }),
  thread("orphan", 4, {
    parentThreadId: ThreadId.make("archived"),
    relationshipToParent: "subagent",
  }),
];

describe("buildAgentGraph", () => {
  it("hangs threads from lineage, detached subagents from their launcher, and keeps cross edges off the tree", () => {
    const graph = buildAgentGraph({
      rootThreadId: root,
      threads: family,
      links: {
        rootThreadId: root,
        subagents: [
          subagent("native", "child"),
          subagent("nested", "child", { parentNodeId: "native" }),
          subagent("remote", "root", { remote: true }),
          subagent("lost", "archived"),
        ],
        transfers: [
          transfer("merge:new", "merge_back", "fork", "root", "pending"),
          transfer("merge:old", "merge_back", "fork", "root", "consumed"),
          transfer("handoff:lost", "provider_handoff", "archived", "root"),
        ],
        messages: [
          message("outside", "child", 2),
          // Its sender is archived, so it has no node to start from.
          message("archived", "root", 1),
        ],
        outsideThreads: [{ threadId: ThreadId.make("outside"), title: "Review the API" }],
        truncated: true,
      },
    });

    expect(
      Object.fromEntries(graph.nodes.map((node) => [node.key, [node.kind, node.parentKey]])),
    ).toEqual({
      "thread:root": ["thread", null],
      "thread:child": ["thread", "thread:root"],
      "thread:fork": ["thread", "thread:root"],
      "thread:side": ["thread", "thread:root"],
      // Its parent is not in the family, so it starts its own tree.
      "thread:orphan": ["thread", null],
      "subagent:native": ["native", "thread:child"],
      "subagent:nested": ["native", "subagent:native"],
      "subagent:remote": ["remote", "thread:root"],
      "thread:outside": ["outside", null],
    });
    expect(graph.edges.map((edge) => [edge.kind, edge.to, edge.tree, edge.status])).toEqual([
      ["subagent", "thread:child", true, "idle"],
      ["fork", "thread:fork", true, "idle"],
      ["side_chat", "thread:side", true, "idle"],
      ["native", "subagent:native", true, "running"],
      ["native", "subagent:nested", true, "running"],
      ["remote", "subagent:remote", true, "running"],
      ["merge_back", "thread:root", false, "pending"],
      ["message", "thread:child", false, null],
    ]);
    expect(graph.edges.find((edge) => edge.kind === "message")?.count).toBe(2);
    expect(graph.truncated).toBe(true);
  });

  it("lets a mirrored provider subagent's record speak for its never-running thread", () => {
    const graph = buildAgentGraph({
      rootThreadId: root,
      threads: family,
      links: {
        rootThreadId: root,
        subagents: [
          subagent("mirror", "root", { childThreadId: "child", progress: "Running  vp test" }),
        ],
        transfers: [],
        messages: [],
        outsideThreads: [],
        truncated: false,
      },
    });
    const child = graph.nodes.find((node) => node.key === "thread:child")!;
    const stepped = buildAgentGraph({
      rootThreadId: root,
      threads: family,
      links: {
        rootThreadId: root,
        subagents: [subagent("mirror", "root", { childThreadId: "child", progress: "Running" })],
        transfers: [],
        messages: [],
        outsideThreads: [],
        truncated: false,
        activities: [
          {
            threadId: ThreadId.make("child"),
            type: "dynamic_tool",
            status: "running",
            text: "mcp__t3-code__pull_request_read",
            updatedAt: at(50),
          },
        ],
      },
    });
    // Its own latest step says more than the provider's progress line.
    expect(
      agentGraphNodeActivity(stepped.nodes.find((node) => node.key === "thread:child")!),
    ).toEqual({ kind: "tool", subject: "pull_request_read" });
    expect(graph.nodes.some((node) => node.key === "subagent:mirror")).toBe(false);
    expect(child.kind === "thread" && agentGraphThreadStatus(child.thread, child.subagent)).toBe(
      "running",
    );
    expect(agentGraphNodeActivity(child)).toEqual({ kind: "text", text: "Running vp test" });
    expect(graph.live).toBe(true);
  });
});

describe("layoutAgentGraph", () => {
  it("centres parents over age-ordered children without overlaps, and cross edges never move nodes", () => {
    const links = {
      rootThreadId: root,
      subagents: [subagent("late", "root", { startedSecond: 50 })],
      transfers: [transfer("merge", "merge_back", "fork", "root")],
      messages: [],
      outsideThreads: [],
      truncated: false,
    };
    const layout = layoutAgentGraph(
      buildAgentGraph({ rootThreadId: root, threads: family, links }),
    );
    const position = new Map(layout.nodes.map((node) => [node.node.key, node]));
    const rootChildren = ["thread:child", "thread:fork", "thread:side", "subagent:late"].map(
      (key) => position.get(key)!,
    );

    expect(rootChildren.map((node) => node.x)).toEqual(
      rootChildren.map((node) => node.x).toSorted((left, right) => left - right),
    );
    expect(position.get("thread:root")!.x).toBe(
      (rootChildren[0]!.x + rootChildren[rootChildren.length - 1]!.x) / 2,
    );
    expect(rootChildren.every((node) => node.y > position.get("thread:root")!.y)).toBe(true);
    for (const left of layout.nodes) {
      for (const right of layout.nodes) {
        if (left === right || left.y !== right.y) continue;
        expect(Math.abs(left.x - right.x)).toBeGreaterThanOrEqual(AGENT_GRAPH_NODE_WIDTH);
      }
    }
    expect(
      layout.nodes.every(
        (node) =>
          node.x + AGENT_GRAPH_NODE_WIDTH <= layout.width &&
          node.y + AGENT_GRAPH_NODE_HEIGHT <= layout.height,
      ),
    ).toBe(true);
    // The fork's merge back reaches its own parent, so it follows their tree edge back up.
    const mergeBack = layout.edges.find((edge) => !edge.edge.tree)!;
    expect(mergeBack.towardStart).toBe(true);
    expect(mergeBack.path).toBe(
      layout.edges.find((edge) => edge.edge.tree && edge.edge.to === "thread:fork")!.path,
    );
    // Its arrowhead sits on the straight run into the parent, ending where the shared path starts.
    expect(mergeBack.head.endsWith(mergeBack.path.split(" V ")[0]!.replace("M", "L"))).toBe(true);

    // A message along the same pair fans out beside the merge back instead of hiding it.
    const both = layoutAgentGraph(
      buildAgentGraph({
        rootThreadId: root,
        threads: family,
        links: { ...links, messages: [message("root", "fork", 1)] },
      }),
    );
    const [first, second] = both.edges.filter((edge) => !edge.edge.tree);
    expect(first!.path).not.toBe(second!.path);

    const withoutTransfers = layoutAgentGraph(
      buildAgentGraph({ rootThreadId: root, threads: family, links: { ...links, transfers: [] } }),
    );
    expect(withoutTransfers.nodes.map(({ node, x, y }) => [node.key, x, y])).toEqual(
      layout.nodes.map(({ node, x, y }) => [node.key, x, y]),
    );
  });
});
