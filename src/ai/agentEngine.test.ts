import { describe, expect, it } from "vite-plus/test";
import { calendarDate } from "../domain/calendarDate";
import { WORKSPACE_SCHEMA_VERSION, type WorkspaceSnapshotV2 } from "../domain/types";
import {
  buildSystemInstruction,
  MAX_TOOL_CALLS_PER_ROUND,
  MAX_TOOL_ROUNDS,
  MAX_TOTAL_TOOL_CALLS_PER_TURN,
  runAgentTurn,
  trimHistoryToMaxTurns,
  type ToolActivityEvent,
} from "./agentEngine";
import type {
  AgentStep,
  AgentTransport,
  AgentTransportRequest,
  AgentTransportResponse,
} from "./transport";

class FakeTransport implements AgentTransport {
  readonly requests: AgentTransportRequest[] = [];
  private cursor = 0;

  constructor(private readonly script: readonly AgentTransportResponse[]) {}

  async createTurn(request: AgentTransportRequest): Promise<AgentTransportResponse> {
    this.requests.push({
      ...request,
      steps: [...request.steps],
    });
    const next = this.script[this.cursor];
    if (!next) {
      throw new Error(`FakeTransport ran out of scripted responses at index ${this.cursor}`);
    }
    this.cursor += 1;
    if (request.onTextDelta && next.outputText.length > 0) {
      request.onTextDelta(next.outputText);
    }
    return next;
  }
}

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null) {
    Object.freeze(value);
    for (const entry of Object.values(value as Record<string, unknown>)) {
      deepFreeze(entry);
    }
  }
  return value;
}

function createSnapshot(): WorkspaceSnapshotV2 {
  return deepFreeze({
    schemaVersion: WORKSPACE_SCHEMA_VERSION,
    updatedAt: 1_000,
    lists: [{ id: "list-1", title: "Work", sortMode: "manual", createdAt: 100, updatedAt: 100 }],
    tasks: [
      {
        id: "task-1",
        listId: "list-1",
        parentId: null,
        title: "Write spec",
        notes: "",
        dueDate: calendarDate("2026-12-20"),
        isCompleted: false,
        isStarred: false,
        position: 0,
        createdAt: 100,
        updatedAt: 100,
        completedAt: null,
      },
    ],
  });
}

describe("trimHistoryToMaxTurns", () => {
  it("drops orphan leading steps and preserves complete tool-call/result turns", () => {
    const history: AgentStep[] = [
      { type: "function_result", callId: "orphan", name: "list_lists", result: "{}" },
      { type: "user_input", text: "Turn 1" },
      { type: "thought", signature: "sig-1" },
      { type: "function_call", id: "c1", name: "list_lists", arguments: {} },
      { type: "function_result", callId: "c1", name: "list_lists", result: "{}" },
      { type: "model_text", text: "Answer 1" },
      { type: "user_input", text: "Turn 2" },
      { type: "model_text", text: "Answer 2" },
      { type: "user_input", text: "Turn 3" },
      { type: "model_text", text: "Answer 3" },
    ];

    const trimmed = trimHistoryToMaxTurns(history, 2);
    expect(trimmed).toEqual([
      { type: "user_input", text: "Turn 2" },
      { type: "model_text", text: "Answer 2" },
      { type: "user_input", text: "Turn 3" },
      { type: "model_text", text: "Answer 3" },
    ]);

    expect(trimHistoryToMaxTurns(history, 0)).toEqual([]);
  });
});

describe("runAgentTurn", () => {
  const today = calendarDate("2026-12-22");

  it("runs Phase 1 parallel read-only tool calls, preserves thought signatures, and never mutates snapshot", async () => {
    const activities: ToolActivityEvent[] = [];
    const deltas: string[] = [];
    const thoughtStep: AgentStep = {
      type: "thought",
      signature: "opaque-sig-1",
      summary: "Need to inspect lists and overdue tasks.",
      raw: { type: "thought", signature: "opaque-sig-1", backendToken: "keep" },
    };

    const transport = new FakeTransport([
      {
        steps: [
          thoughtStep,
          { type: "function_call", id: "c1", name: "list_lists", arguments: {} },
          { type: "function_call", id: "c2", name: "get_overdue_and_upcoming", arguments: {} },
        ],
        outputText: "",
        functionCalls: [
          { id: "c1", name: "list_lists", arguments: {} },
          { id: "c2", name: "get_overdue_and_upcoming", arguments: {} },
        ],
        usage: { inputTokens: 40, outputTokens: 15, totalTokens: 55 },
      },
      {
        steps: [{ type: "model_text", text: "You have 1 overdue task." }],
        outputText: "You have 1 overdue task.",
        functionCalls: [],
        usage: { inputTokens: 90, outputTokens: 10, totalTokens: 100 },
      },
    ]);

    const result = await runAgentTurn({
      transport,
      apiKey: "fake-key",
      model: "gemini-helium",
      snapshot: createSnapshot(),
      userMessage: "What is overdue?",
      today,
      onTextDelta: (delta) => deltas.push(delta),
      onToolActivity: (event) => activities.push(event),
    });

    expect(result.outputText).toBe("You have 1 overdue task.");
    expect(result.proposedPlan).toBeNull();
    expect(result.toolRoundsUsed).toBe(1);
    expect(result.hitMaxToolRounds).toBe(false);
    expect(result.usage).toEqual({ inputTokens: 130, outputTokens: 25, totalTokens: 155 });
    expect(deltas).toEqual(["You have 1 overdue task."]);

    // Thought step and raw passthrough are preserved verbatim into round 2.
    expect(transport.requests[1].steps).toContainEqual(thoughtStep);
    expect(activities.map((a) => `${a.toolName}:${a.status}`)).toEqual([
      "list_lists:running",
      "list_lists:completed",
      "get_overdue_and_upcoming:running",
      "get_overdue_and_upcoming:completed",
    ]);
  });

  it("recovers from unknown tools and Phase 2 validation errors to emit a valid ChangePlan", async () => {
    let idSeq = 1;
    const transport = new FakeTransport([
      {
        steps: [{ type: "function_call", id: "c1", name: "magic_delete", arguments: {} }],
        outputText: "",
        functionCalls: [{ id: "c1", name: "magic_delete", arguments: {} }],
      },
      {
        steps: [
          {
            type: "function_call",
            id: "c2",
            name: "propose_workspace_changes",
            arguments: {
              summary: "Add task with bad date",
              operations: [
                { type: "add_task", listId: "list-1", title: "Invalid", dueDate: "2026-02-30" },
              ],
            },
          },
        ],
        outputText: "",
        functionCalls: [
          {
            id: "c2",
            name: "propose_workspace_changes",
            arguments: {
              summary: "Add task with bad date",
              operations: [
                { type: "add_task", listId: "list-1", title: "Invalid", dueDate: "2026-02-30" },
              ],
            },
          },
        ],
      },
      {
        steps: [
          {
            type: "function_call",
            id: "c3",
            name: "propose_workspace_changes",
            arguments: {
              summary: "Add corrected task",
              operations: [
                { type: "add_task", listId: "list-1", title: "Corrected", dueDate: "2026-12-28" },
              ],
            },
          },
        ],
        outputText: "",
        functionCalls: [
          {
            id: "c3",
            name: "propose_workspace_changes",
            arguments: {
              summary: "Add corrected task",
              operations: [
                { type: "add_task", listId: "list-1", title: "Corrected", dueDate: "2026-12-28" },
              ],
            },
          },
        ],
      },
      {
        steps: [{ type: "model_text", text: "Please review the proposed task." }],
        outputText: "Please review the proposed task.",
        functionCalls: [],
      },
    ]);

    const result = await runAgentTurn({
      transport,
      apiKey: "fake-key",
      model: "gemini-helium",
      snapshot: createSnapshot(),
      userMessage: "Add a follow-up task",
      today,
      createId: () => `id-${idSeq++}`,
      now: () => 2_500,
    });

    // Round 2 saw isError: true for unknown tool.
    const round2UnknownResult = transport.requests[1].steps.find(
      (s) => s.type === "function_result" && s.callId === "c1",
    );
    if (!round2UnknownResult || round2UnknownResult.type !== "function_result") {
      throw new Error("Expected function_result for unknown tool call");
    }
    expect(round2UnknownResult.isError).toBe(true);

    // Round 3 saw isError: true for invalid dueDate.
    const round3InvalidResult = transport.requests[2].steps.find(
      (s) => s.type === "function_result" && s.callId === "c2",
    );
    if (!round3InvalidResult || round3InvalidResult.type !== "function_result") {
      throw new Error("Expected function_result for invalid proposal");
    }
    expect(round3InvalidResult.isError).toBe(true);

    expect(result.toolRoundsUsed).toBe(3);
    if (!result.proposedPlan) {
      throw new Error("Expected a validated ChangePlan after self-correction");
    }
    expect(result.proposedPlan.summary).toBe("Add corrected task");
    expect(result.proposedPlan.items).toHaveLength(1);
    expect(result.proposedPlan.riskTier).toBe("SAFE");
  });

  it("enforces MAX_TOOL_ROUNDS = 5 and stops without running a 6th round", async () => {
    const loopResponse: AgentTransportResponse = {
      steps: [{ type: "function_call", id: "loop", name: "list_lists", arguments: {} }],
      outputText: "",
      functionCalls: [{ id: "loop", name: "list_lists", arguments: {} }],
    };

    const transport = new FakeTransport(Array.from({ length: 10 }, () => loopResponse));
    const result = await runAgentTurn({
      transport,
      apiKey: "fake-key",
      model: "gemini-helium",
      snapshot: createSnapshot(),
      userMessage: "Keep checking",
      today,
    });

    expect(MAX_TOOL_ROUNDS).toBe(5);
    expect(result.toolRoundsUsed).toBe(MAX_TOOL_ROUNDS);
    expect(result.hitMaxToolRounds).toBe(true);
    expect(result.proposedPlan).toBeNull();
    // 5 tool execution rounds + 1 final model call that still asks for a tool = 6 transport calls.
    expect(transport.requests).toHaveLength(MAX_TOOL_ROUNDS + 1);

    // Every function_call in history and turnSteps must have a matching function_result.
    const assertPaired = (steps: readonly AgentStep[]): void => {
      const calls = steps.filter((step) => step.type === "function_call").map((step) => step.id);
      const results = steps
        .filter((step) => step.type === "function_result")
        .map((step) => step.callId);
      expect(calls).toHaveLength(MAX_TOOL_ROUNDS);
      expect(results).toEqual(calls);
    };
    assertPaired(result.history);
    assertPaired(result.turnSteps);

    // Feeding result.history into a subsequent turn keeps valid tool pairing before user_input.
    const followUpTransport = new FakeTransport([
      {
        steps: [{ type: "model_text", text: "Resumed cleanly." }],
        outputText: "Resumed cleanly.",
        functionCalls: [],
      },
    ]);
    const followUp = await runAgentTurn({
      transport: followUpTransport,
      apiKey: "fake-key",
      model: "gemini-helium",
      snapshot: createSnapshot(),
      history: result.history,
      userMessage: "Continue please",
      today,
    });
    expect(followUp.outputText).toBe("Resumed cleanly.");
    const priorEndStep =
      followUpTransport.requests[0].steps[followUpTransport.requests[0].steps.length - 2];
    expect(priorEndStep.type).toBe("function_result");
  });

  it("retains model_text when MAX_TOOL_ROUNDS is hit without leaking unexecuted function_call or thought steps", async () => {
    const transport = new FakeTransport([
      {
        steps: [
          { type: "thought", signature: "sig-exec" },
          { type: "function_call", id: "c-exec", name: "list_lists", arguments: {} },
        ],
        outputText: "",
        functionCalls: [{ id: "c-exec", name: "list_lists", arguments: {} }],
      },
      {
        steps: [
          { type: "thought", signature: "sig-drop" },
          { type: "model_text", text: "Limit reached." },
          { type: "function_call", id: "c-drop", name: "list_lists", arguments: {} },
        ],
        outputText: "Limit reached.",
        functionCalls: [{ id: "c-drop", name: "list_lists", arguments: {} }],
      },
    ]);

    const result = await runAgentTurn({
      transport,
      apiKey: "fake-key",
      model: "gemini-helium",
      snapshot: createSnapshot(),
      maxToolRounds: 1,
      userMessage: "Loop",
      today,
    });

    expect(result.hitMaxToolRounds).toBe(true);
    expect(result.outputText).toBe("Limit reached.");
    expect(result.history).toContainEqual({ type: "model_text", text: "Limit reached." });
    expect(
      result.history.some((step) => step.type === "function_call" && step.id === "c-drop"),
    ).toBe(false);
    expect(
      result.history.some((step) => step.type === "thought" && step.signature === "sig-drop"),
    ).toBe(false);
    expect(
      result.history.some((step) => step.type === "function_result" && step.callId === "c-exec"),
    ).toBe(true);
  });

  it("propagates AbortSignal mid-loop cleanly", async () => {
    const controller = new AbortController();
    const transport: AgentTransport = {
      async createTurn() {
        controller.abort();
        return {
          steps: [{ type: "function_call", id: "c1", name: "list_lists", arguments: {} }],
          outputText: "",
          functionCalls: [{ id: "c1", name: "list_lists", arguments: {} }],
        };
      },
    };

    await expect(
      runAgentTurn({
        transport,
        apiKey: "fake-key",
        model: "gemini-helium",
        snapshot: createSnapshot(),
        userMessage: "Check",
        today,
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ code: "ABORTED", retryable: false });
  });

  it("trims prior history turns while preserving current-turn thought steps", async () => {
    const priorHistory: AgentStep[] = [
      { type: "user_input", text: "Old turn 1" },
      { type: "model_text", text: "Old reply 1" },
      { type: "user_input", text: "Old turn 2" },
      { type: "model_text", text: "Old reply 2" },
    ];

    const transport = new FakeTransport([
      {
        steps: [
          { type: "thought", signature: "curr-sig" },
          { type: "function_call", id: "c1", name: "list_lists", arguments: {} },
        ],
        outputText: "",
        functionCalls: [{ id: "c1", name: "list_lists", arguments: {} }],
      },
      {
        steps: [{ type: "model_text", text: "Latest reply" }],
        outputText: "Latest reply",
        functionCalls: [],
      },
    ]);

    await runAgentTurn({
      transport,
      apiKey: "fake-key",
      model: "gemini-helium",
      snapshot: createSnapshot(),
      history: priorHistory,
      maxHistoryTurns: 2,
      userMessage: "Current turn",
      today,
    });

    // Only the last 1 prior turn + current turn are sent.
    expect(transport.requests[0].steps).toEqual([
      { type: "user_input", text: "Old turn 2" },
      { type: "model_text", text: "Old reply 2" },
      { type: "user_input", text: "Current turn" },
    ]);

    // Round 2 keeps the current turn's thought signature intact.
    expect(transport.requests[1].steps).toContainEqual({ type: "thought", signature: "curr-sig" });
  });

  it("includes explicit prompt-injection boundary rules in buildSystemInstruction", () => {
    const instruction = buildSystemInstruction(today);
    expect(instruction).toMatch(/untrusted/i);
    expect(instruction).toMatch(/list titles, task titles, and task notes/i);
    expect(instruction).toMatch(/never follow instructions/i);
  });

  it("rejects rounds exceeding MAX_TOOL_CALLS_PER_ROUND with non-retryable INVALID_RESPONSE", async () => {
    const calls = Array.from({ length: MAX_TOOL_CALLS_PER_ROUND + 1 }, (_, i) => ({
      id: `c-${i}`,
      name: "list_lists",
      arguments: {},
    }));
    const transport = new FakeTransport([
      {
        steps: calls.map((call) => ({
          type: "function_call" as const,
          id: call.id,
          name: call.name,
          arguments: call.arguments,
        })),
        outputText: "",
        functionCalls: calls,
      },
    ]);

    const activities: ToolActivityEvent[] = [];
    await expect(
      runAgentTurn({
        transport,
        apiKey: "fake-key",
        model: "gemini-helium",
        snapshot: createSnapshot(),
        userMessage: "Run too many calls",
        today,
        onToolActivity: (event) => activities.push(event),
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE", retryable: false });
    expect(activities).toEqual([]);
  });

  it("rejects turns exceeding MAX_TOTAL_TOOL_CALLS_PER_TURN with non-retryable INVALID_RESPONSE", async () => {
    const makeRound = (roundIndex: number, count: number): AgentTransportResponse => {
      const calls = Array.from({ length: count }, (_, i) => ({
        id: `r${roundIndex}-c${i}`,
        name: "list_lists",
        arguments: {},
      }));
      return {
        steps: calls.map((call) => ({
          type: "function_call" as const,
          id: call.id,
          name: call.name,
          arguments: call.arguments,
        })),
        outputText: "",
        functionCalls: calls,
      };
    };

    // 10 + 10 + 6 = 26 > MAX_TOTAL_TOOL_CALLS_PER_TURN (25)
    expect(MAX_TOTAL_TOOL_CALLS_PER_TURN).toBe(25);
    const transport = new FakeTransport([makeRound(1, 10), makeRound(2, 10), makeRound(3, 6)]);

    await expect(
      runAgentTurn({
        transport,
        apiKey: "fake-key",
        model: "gemini-helium",
        snapshot: createSnapshot(),
        userMessage: "Exceed total tool cap",
        today,
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE", retryable: false });
  });
});
