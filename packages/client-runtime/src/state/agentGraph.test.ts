import { describe, expect, it } from "vite-plus/test";
import {
  NodeId,
  ProviderDriverKind,
  RunId,
  ThreadId,
  type OrchestrationV2ThreadFamilyLinks,
  type OrchestrationV2ThreadFamilyLinkSubagent,
  type OrchestrationV2ThreadShell,
  EnvironmentId,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { agentGraphNodeActivity, agentGraphThreadStatus, buildAgentGraph } from "./agentGraph.ts";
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
    childThreadId?: string;
    progress?: string;
  } = {},
): OrchestrationV2ThreadFamilyLinkSubagent {
  return {
    id: NodeId.make(id),
    threadId: ThreadId.make(threadId),
    parentNodeId: NodeId.make(input.parentNodeId ?? `${id}:root-node`),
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
    startedAt: at(30),
  };
}

const links = (input: Partial<OrchestrationV2ThreadFamilyLinks>) => ({
  rootThreadId: root,
  subagents: [],
  transfers: [],
  messages: [],
  outsideThreads: [],
  activities: [],
  truncated: false,
  ...input,
});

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
      links: links({
        subagents: [
          subagent("native", "child"),
          subagent("nested", "child", { parentNodeId: "native" }),
          subagent("remote", "root", { remote: true }),
          subagent("lost", "archived"),
          // Its launcher has no node, so it gets none either, rather than one with no parent.
          subagent("lost-nested", "archived", { parentNodeId: "lost" }),
        ],
        transfers: [
          { type: "merge_back", sourceThreadId: ThreadId.make("fork"), targetThreadId: root },
          {
            type: "provider_handoff",
            sourceThreadId: ThreadId.make("archived"),
            targetThreadId: root,
          },
        ],
        messages: [
          {
            senderThreadId: ThreadId.make("outside"),
            targetThreadId: ThreadId.make("child"),
            count: 2,
          },
          // Its sender is archived, so it has no node to start from.
          { senderThreadId: ThreadId.make("archived"), targetThreadId: root, count: 1 },
        ],
        outsideThreads: [{ threadId: ThreadId.make("outside"), title: "Review the API" }],
        truncated: true,
      }),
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
    expect(graph.edges.map((edge) => [edge.kind, edge.to, edge.tree])).toEqual([
      ["subagent", "thread:child", true],
      ["fork", "thread:fork", true],
      ["side_chat", "thread:side", true],
      ["native", "subagent:native", true],
      ["native", "subagent:nested", true],
      ["remote", "subagent:remote", true],
      ["merge_back", "thread:root", false],
      ["message", "thread:child", false],
    ]);
    expect(graph.edges.find((edge) => edge.kind === "message")?.count).toBe(2);
    expect(graph.truncated).toBe(true);
  });

  it("lets a mirrored provider subagent's record speak for its never-running thread", () => {
    const mirror = subagent("mirror", "root", {
      childThreadId: "child",
      progress: "Running  vp test",
    });
    const graph = buildAgentGraph({
      rootThreadId: root,
      threads: family,
      links: links({ subagents: [mirror] }),
    });
    const child = graph.nodes.find((node) => node.key === "thread:child")!;
    expect(graph.nodes.some((node) => node.key === "subagent:mirror")).toBe(false);
    expect(child.kind === "thread" && agentGraphThreadStatus(child.thread, child.subagent)).toBe(
      "running",
    );
    expect(agentGraphNodeActivity(child)).toEqual({ kind: "text", text: "Running vp test" });
    expect(graph.live).toBe(true);

    // Its own latest step says more than the provider's progress line.
    const stepped = buildAgentGraph({
      rootThreadId: root,
      threads: family,
      links: links({
        subagents: [mirror],
        activities: [
          {
            threadId: ThreadId.make("child"),
            type: "dynamic_tool",
            text: "mcp__t3-code__pull_request_read",
          },
        ],
      }),
    });
    expect(
      agentGraphNodeActivity(stepped.nodes.find((node) => node.key === "thread:child")!),
    ).toEqual({ kind: "tool", subject: "pull_request_read" });
  });
});
