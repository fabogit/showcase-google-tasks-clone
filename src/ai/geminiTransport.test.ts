import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  createGeminiTransport,
  MAX_STEP_ARGUMENTS_CHARS,
  MAX_STEP_SIGNATURE_CHARS,
  MAX_STEP_SUMMARY_CHARS,
  MAX_STEP_TEXT_CHARS,
  MAX_STREAM_STEPS,
  toSdkSteps,
  type GeminiSdkLoader,
  type GeminiSdkModule,
  type GeminiStreamEvent,
} from "./geminiTransport";
import { AgentTransportError, classifyTransportError } from "./transport";

function toAsyncIterable(events: readonly GeminiStreamEvent[]): AsyncIterable<GeminiStreamEvent> {
  return {
    async *[Symbol.asyncIterator]() {
      for (const event of events) {
        yield event;
      }
    },
  };
}

function createFakeSdk(
  onCreate: (
    params: Record<string, unknown>,
    options?: { readonly signal?: AbortSignal },
  ) => Promise<AsyncIterable<GeminiStreamEvent>>,
): {
  readonly module: GeminiSdkModule;
  readonly ctorSpy: ReturnType<typeof vi.fn<(options: { readonly apiKey: string }) => void>>;
} {
  const ctorSpy = vi.fn<(options: { readonly apiKey: string }) => void>();
  class FakeGoogleGenAI {
    readonly interactions = { create: onCreate };
    constructor(options: { readonly apiKey: string }) {
      ctorSpy(options);
    }
  }
  return {
    module: { GoogleGenAI: FakeGoogleGenAI },
    ctorSpy,
  };
}

describe("createGeminiTransport", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("loads the SDK lazily only on createTurn and retries after a transient load failure", async () => {
    let attempts = 0;
    const { module } = createFakeSdk(async () =>
      toAsyncIterable([
        { event_type: "step.start", index: 0, step: { type: "model_output" } },
        { event_type: "step.delta", index: 0, delta: { type: "text", text: "Hello" } },
        { event_type: "step.stop", index: 0 },
      ]),
    );

    const loader = vi.fn<GeminiSdkLoader>(async () => {
      attempts += 1;
      if (attempts === 1) {
        throw new Error("Chunk load failed");
      }
      return module;
    });

    const transport = createGeminiTransport({ sdkLoader: loader });
    expect(loader).not.toHaveBeenCalled();

    await expect(
      transport.createTurn({
        apiKey: "test-key",
        model: "gemini-helium",
        systemInstruction: "sys",
        steps: [{ type: "user_input", text: "hi" }],
        tools: [],
      }),
    ).rejects.toMatchObject({ code: "NETWORK_ERROR" });

    const response = await transport.createTurn({
      apiKey: "test-key",
      model: "gemini-helium",
      systemInstruction: "sys",
      steps: [{ type: "user_input", text: "hi" }],
      tools: [],
    });

    expect(loader).toHaveBeenCalledTimes(2);
    expect(response.outputText).toBe("Hello");
  });

  it("sends store: false, stream: true, model thinking_level, and preserves thought signatures verbatim", async () => {
    let capturedParams: Record<string, unknown> | undefined;
    const { module, ctorSpy } = createFakeSdk(async (params) => {
      capturedParams = params;
      return toAsyncIterable([
        { event_type: "step.start", index: 0, step: { type: "model_output" } },
        { event_type: "step.delta", index: 0, delta: { type: "text", text: "Done" } },
        { event_type: "step.stop", index: 0 },
      ]);
    });

    const transport = createGeminiTransport({ sdkLoader: async () => module });
    await transport.createTurn({
      apiKey: "  secret-api-key  ",
      model: "gemini-3.5-flash-lite",
      systemInstruction: "Be concise.",
      steps: [
        { type: "user_input", text: "Check lists" },
        {
          type: "thought",
          signature: "sig-opaque-123",
          summary: "Need to inspect lists.",
          raw: { type: "thought", signature: "sig-opaque-123", extraField: "keep-me" },
        },
        { type: "function_call", id: "call-1", name: "list_lists", arguments: {} },
        {
          type: "function_result",
          callId: "call-1",
          name: "list_lists",
          result: '{"lists":[]}',
          isError: true,
        },
      ],
      tools: [
        {
          name: "list_lists",
          description: "List all lists",
          parameters: { type: "object", properties: {} },
        },
      ],
    });

    expect(ctorSpy).toHaveBeenCalledWith({ apiKey: "secret-api-key" });
    if (!capturedParams) {
      throw new Error("Expected request params to be captured");
    }
    expect(capturedParams.model).toBe("gemini-3.5-flash-lite");
    expect(capturedParams.store).toBe(false);
    expect(capturedParams.stream).toBe(true);
    expect(capturedParams.system_instruction).toBe("Be concise.");
    expect(capturedParams.generation_config).toEqual({ thinking_level: "minimal" });
    expect(capturedParams.tools).toEqual([
      {
        type: "function",
        name: "list_lists",
        description: "List all lists",
        parameters: { type: "object", properties: {} },
      },
    ]);
    expect(capturedParams.input).toEqual([
      { type: "user_input", content: [{ type: "text", text: "Check lists" }] },
      {
        type: "thought",
        signature: "sig-opaque-123",
        extraField: "keep-me",
        summary: [{ type: "text", text: "Need to inspect lists." }],
      },
      { type: "function_call", id: "call-1", name: "list_lists", arguments: {} },
      {
        type: "function_result",
        call_id: "call-1",
        name: "list_lists",
        result: '{"lists":[]}',
        is_error: true,
      },
    ]);
  });

  it("accumulates out-of-order SSE events, streams text deltas, parses arguments_delta, and captures usage", async () => {
    const deltas: string[] = [];
    const { module } = createFakeSdk(async (params) => {
      expect(params.generation_config).toEqual({ thinking_level: "low" });
      return toAsyncIterable([
        {
          event_type: "step.start",
          index: 2,
          step: { type: "function_call", id: "fc-2", name: "get_tasks" },
        },
        {
          event_type: "step.delta",
          index: 2,
          delta: { type: "arguments_delta", arguments: '{"limit":' },
        },
        { event_type: "step.start", index: 0, step: { type: "thought" } },
        {
          event_type: "step.delta",
          index: 0,
          delta: { type: "thought_summary", content: { type: "text", text: "Checking " } },
        },
        {
          event_type: "step.delta",
          index: 0,
          delta: { type: "thought_summary", content: { type: "text", text: "tasks." } },
        },
        {
          event_type: "step.delta",
          index: 0,
          delta: { type: "thought_signature", signature: "sig-abc" },
        },
        { event_type: "step.stop", index: 0 },
        {
          event_type: "step.delta",
          index: 2,
          delta: { type: "arguments_delta", arguments: ' 10, "starredOnly": true}' },
        },
        { event_type: "step.stop", index: 2 },
        { event_type: "step.start", index: 1, step: { type: "model_output" } },
        { event_type: "step.delta", index: 1, delta: { type: "text", text: "Looking " } },
        { event_type: "step.delta", index: 1, delta: { type: "text", text: "now." } },
        { event_type: "step.stop", index: 1 },
        {
          event_type: "interaction.completed",
          interaction: {
            usage: {
              total_input_tokens: 100,
              total_output_tokens: 25,
              total_thought_tokens: 12,
              total_tokens: 137,
            },
          },
        },
      ]);
    });

    const transport = createGeminiTransport({ sdkLoader: async () => module });
    const response = await transport.createTurn({
      apiKey: "valid-key",
      model: "gemini-helium",
      systemInstruction: "sys",
      steps: [{ type: "user_input", text: "hi" }],
      tools: [],
      onTextDelta: (chunk) => deltas.push(chunk),
    });

    expect(deltas).toEqual(["Looking ", "now."]);
    expect(response.outputText).toBe("Looking now.");
    expect(response.usage).toEqual({
      inputTokens: 100,
      outputTokens: 25,
      thoughtTokens: 12,
      totalTokens: 137,
    });
    expect(response.steps).toHaveLength(3);
    expect(response.steps[0]).toEqual({
      type: "thought",
      signature: "sig-abc",
      summary: "Checking tasks.",
      raw: {
        type: "thought",
        signature: "sig-abc",
        summary: [{ type: "text", text: "Checking tasks." }],
      },
    });
    expect(response.steps[1]).toEqual({ type: "model_text", text: "Looking now." });
    expect(response.steps[2]).toEqual({
      type: "function_call",
      id: "fc-2",
      name: "get_tasks",
      arguments: { limit: 10, starredOnly: true },
    });
    expect(response.functionCalls).toEqual([
      { id: "fc-2", name: "get_tasks", arguments: { limit: 10, starredOnly: true } },
    ]);
  });

  it("rejects malformed and non-object streamed tool arguments with INVALID_RESPONSE", async () => {
    for (const badJson of ["{not-json", "[]", '"just-a-string"', "42", "null", "   "]) {
      const { module } = createFakeSdk(async () =>
        toAsyncIterable([
          {
            event_type: "step.start",
            index: 0,
            step: { type: "function_call", id: "fc-bad", name: "get_tasks" },
          },
          {
            event_type: "step.delta",
            index: 0,
            delta: { type: "arguments_delta", arguments: badJson },
          },
          { event_type: "step.stop", index: 0 },
        ]),
      );

      const transport = createGeminiTransport({ sdkLoader: async () => module });
      await expect(
        transport.createTurn({
          apiKey: "valid-key",
          model: "gemini-helium",
          systemInstruction: "sys",
          steps: [],
          tools: [],
        }),
      ).rejects.toMatchObject({ code: "INVALID_RESPONSE", retryable: false });
    }
  });

  it("classifies SSE error events and redacts API keys", async () => {
    const leakedKey = "my-super-secret-key-987654";
    const { module } = createFakeSdk(async () =>
      toAsyncIterable([
        {
          event_type: "error",
          error: {
            code: "resource_exhausted",
            message: `Quota hit for key=${leakedKey} and AIzaSyD123456789012345678901234567890`,
          },
        },
      ]),
    );

    const transport = createGeminiTransport({ sdkLoader: async () => module });
    let caught: unknown;
    try {
      await transport.createTurn({
        apiKey: leakedKey,
        model: "gemini-helium",
        systemInstruction: "sys",
        steps: [],
        tools: [],
      });
    } catch (error) {
      caught = error;
    }

    if (!(caught instanceof AgentTransportError)) {
      throw new Error("Expected AgentTransportError to be thrown");
    }
    expect(caught.code).toBe("RATE_LIMITED");
    expect(caught.retryable).toBe(true);
    expect(caught.message).not.toContain(leakedKey);
    expect(caught.message).not.toContain("AIzaSyD123456789012345678901234567890");
    expect(caught.message).toContain("[REDACTED]");
  });

  it("handles already-aborted signals before loading SDK, mid-stream abort, and timeout with cleanup", async () => {
    const loader = vi.fn<GeminiSdkLoader>();
    const preAborted = new AbortController();
    preAborted.abort();

    const preTransport = createGeminiTransport({ sdkLoader: loader });
    await expect(
      preTransport.createTurn({
        apiKey: "valid-key",
        model: "gemini-helium",
        systemInstruction: "sys",
        steps: [],
        tools: [],
        signal: preAborted.signal,
      }),
    ).rejects.toMatchObject({ code: "ABORTED", retryable: false });
    expect(loader).not.toHaveBeenCalled();

    // Mid-stream abort
    const userController = new AbortController();
    const removeListenerSpy = vi.spyOn(userController.signal, "removeEventListener");
    const { module: midModule } = createFakeSdk(async (_params, options) => ({
      async *[Symbol.asyncIterator]() {
        yield { event_type: "step.start", index: 0, step: { type: "model_output" } };
        yield { event_type: "step.delta", index: 0, delta: { type: "text", text: "Part 1" } };
        userController.abort();
        if (options?.signal?.aborted) {
          throw Object.assign(new Error("aborted"), { name: "AbortError" });
        }
        yield { event_type: "step.delta", index: 0, delta: { type: "text", text: "Part 2" } };
      },
    }));

    const midTransport = createGeminiTransport({ sdkLoader: async () => midModule });
    await expect(
      midTransport.createTurn({
        apiKey: "valid-key",
        model: "gemini-helium",
        systemInstruction: "sys",
        steps: [],
        tools: [],
        signal: userController.signal,
      }),
    ).rejects.toMatchObject({ code: "ABORTED", retryable: false });
    expect(removeListenerSpy).toHaveBeenCalled();

    // Timeout composition
    vi.useFakeTimers();
    const clearTimeoutSpy = vi.spyOn(globalThis, "clearTimeout");
    const { module: slowModule } = createFakeSdk(
      async (_params, options) =>
        new Promise<AsyncIterable<GeminiStreamEvent>>((_resolve, reject) => {
          options?.signal?.addEventListener("abort", () => {
            reject(Object.assign(new Error("aborted"), { name: "AbortError" }));
          });
        }),
    );

    const timeoutTransport = createGeminiTransport({
      sdkLoader: async () => slowModule,
      defaultTimeoutMs: 500,
    });
    const pending = timeoutTransport.createTurn({
      apiKey: "valid-key",
      model: "gemini-helium",
      systemInstruction: "sys",
      steps: [],
      tools: [],
    });

    vi.advanceTimersByTime(500);
    await expect(pending).rejects.toMatchObject({ code: "TIMEOUT", retryable: true });
    expect(clearTimeoutSpy).toHaveBeenCalled();
  });
});

describe("classifyTransportError", () => {
  it("classifies HTTP status codes structurally without SDK instanceof checks", () => {
    const cases: readonly {
      readonly error: unknown;
      readonly code: string;
      readonly retryable: boolean;
      readonly status?: number;
    }[] = [
      {
        error: { status: 401, message: "bad key" },
        code: "INVALID_API_KEY",
        retryable: false,
        status: 401,
      },
      {
        error: { statusCode: 403, message: "forbidden" },
        code: "PERMISSION_DENIED",
        retryable: false,
        status: 403,
      },
      {
        error: { response: { status: 429 }, message: "too many" },
        code: "RATE_LIMITED",
        retryable: true,
        status: 429,
      },
      {
        error: { status: 400, message: "invalid" },
        code: "BAD_REQUEST",
        retryable: false,
        status: 400,
      },
      {
        error: { status: 503, message: "unavailable" },
        code: "SERVER_ERROR",
        retryable: true,
        status: 503,
      },
    ];

    for (const entry of cases) {
      const classified = classifyTransportError(entry.error, {
        userAborted: false,
        timedOut: false,
        isOnline: true,
      });
      expect(classified.code).toBe(entry.code);
      expect(classified.retryable).toBe(entry.retryable);
      expect(classified.status).toBe(entry.status);
    }

    const offline = classifyTransportError(new TypeError("Failed to fetch"), {
      userAborted: false,
      timedOut: false,
      isOnline: false,
    });
    expect(offline.code).toBe("OFFLINE");
    expect(offline.retryable).toBe(true);

    const network = classifyTransportError(new TypeError("Failed to fetch"), {
      userAborted: false,
      timedOut: false,
      isOnline: true,
    });
    expect(network.code).toBe("NETWORK_ERROR");
    expect(network.retryable).toBe(true);

    const sdkTimeout = classifyTransportError(
      Object.assign(new Error("timed out"), { name: "RequestTimeoutError" }),
      { userAborted: false, timedOut: false, isOnline: true },
    );
    expect(sdkTimeout.code).toBe("TIMEOUT");
    expect(sdkTimeout.retryable).toBe(true);

    const sdkAbort = classifyTransportError(
      Object.assign(new Error("aborted"), { name: "RequestAbortedError" }),
      { userAborted: false, timedOut: false, isOnline: true },
    );
    expect(sdkAbort.code).toBe("ABORTED");
    expect(sdkAbort.retryable).toBe(false);
  });
});

describe("createGeminiTransport audit regressions", () => {
  it("emits onTextDelta for initial model_output text in step.start", async () => {
    const deltas: string[] = [];
    const { module } = createFakeSdk(async () =>
      toAsyncIterable([
        {
          event_type: "step.start",
          index: 0,
          step: { type: "model_output", content: [{ type: "text", text: "Hello " }] },
        },
        { event_type: "step.delta", index: 0, delta: { type: "text", text: "world" } },
        { event_type: "step.stop", index: 0 },
      ]),
    );

    const transport = createGeminiTransport({ sdkLoader: async () => module });
    const response = await transport.createTurn({
      apiKey: "valid-key",
      model: "gemini-helium",
      systemInstruction: "sys",
      steps: [],
      tools: [],
      onTextDelta: (chunk) => deltas.push(chunk),
    });

    expect(deltas).toEqual(["Hello ", "world"]);
    expect(response.outputText).toBe("Hello world");
  });

  it("classifies unrecognized SSE error events as SERVER_ERROR", async () => {
    const { module } = createFakeSdk(async () =>
      toAsyncIterable([
        {
          event_type: "error",
          error: { code: "urn:example:unexpected_backend_error", message: "Backend failed" },
        },
      ]),
    );

    const transport = createGeminiTransport({ sdkLoader: async () => module });
    await expect(
      transport.createTurn({
        apiKey: "valid-key",
        model: "gemini-helium",
        systemInstruction: "sys",
        steps: [],
        tools: [],
      }),
    ).rejects.toMatchObject({ code: "SERVER_ERROR", retryable: true });
  });

  it("does not schedule a timer when timeoutMs is non-finite", async () => {
    const setTimeoutSpy = vi.spyOn(globalThis, "setTimeout");
    setTimeoutSpy.mockClear();
    const { module } = createFakeSdk(async () =>
      toAsyncIterable([
        { event_type: "step.start", index: 0, step: { type: "model_output" } },
        { event_type: "step.delta", index: 0, delta: { type: "text", text: "ok" } },
        { event_type: "step.stop", index: 0 },
      ]),
    );

    const transport = createGeminiTransport({ sdkLoader: async () => module });
    const response = await transport.createTurn({
      apiKey: "valid-key",
      model: "gemini-helium",
      systemInstruction: "sys",
      steps: [],
      tools: [],
      timeoutMs: Number.POSITIVE_INFINITY,
    });

    expect(response.outputText).toBe("ok");
    expect(setTimeoutSpy).not.toHaveBeenCalled();
    setTimeoutSpy.mockRestore();
  });

  it("rejects oversized thought summaries, signatures, direct arguments, and drops unmeasured rawStep fields", async () => {
    const oversizedStartSummary = createGeminiTransport({
      sdkLoader: async () =>
        createFakeSdk(async () =>
          toAsyncIterable([
            {
              event_type: "step.start",
              index: 0,
              step: {
                type: "thought",
                summary: [{ type: "text", text: "s".repeat(MAX_STEP_SUMMARY_CHARS + 1) }],
              },
            },
          ]),
        ).module,
    });
    await expect(
      oversizedStartSummary.createTurn({
        apiKey: "valid-key",
        model: "gemini-helium",
        systemInstruction: "sys",
        steps: [],
        tools: [],
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE", retryable: false });

    const oversizedDeltaSummary = createGeminiTransport({
      sdkLoader: async () =>
        createFakeSdk(async () =>
          toAsyncIterable([
            { event_type: "step.start", index: 0, step: { type: "thought" } },
            {
              event_type: "step.delta",
              index: 0,
              delta: {
                type: "thought_summary",
                content: { text: "d".repeat(MAX_STEP_SUMMARY_CHARS + 1) },
              },
            },
          ]),
        ).module,
    });
    await expect(
      oversizedDeltaSummary.createTurn({
        apiKey: "valid-key",
        model: "gemini-helium",
        systemInstruction: "sys",
        steps: [],
        tools: [],
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE", retryable: false });

    const oversizedSignature = createGeminiTransport({
      sdkLoader: async () =>
        createFakeSdk(async () =>
          toAsyncIterable([
            {
              event_type: "step.start",
              index: 0,
              step: { type: "thought", signature: "k".repeat(MAX_STEP_SIGNATURE_CHARS + 1) },
            },
          ]),
        ).module,
    });
    await expect(
      oversizedSignature.createTurn({
        apiKey: "valid-key",
        model: "gemini-helium",
        systemInstruction: "sys",
        steps: [],
        tools: [],
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE", retryable: false });

    const oversizedDeltaSignature = createGeminiTransport({
      sdkLoader: async () =>
        createFakeSdk(async () =>
          toAsyncIterable([
            { event_type: "step.start", index: 0, step: { type: "thought" } },
            {
              event_type: "step.delta",
              index: 0,
              delta: {
                type: "thought_signature",
                signature: "k".repeat(MAX_STEP_SIGNATURE_CHARS + 1),
              },
            },
          ]),
        ).module,
    });
    await expect(
      oversizedDeltaSignature.createTurn({
        apiKey: "valid-key",
        model: "gemini-helium",
        systemInstruction: "sys",
        steps: [],
        tools: [],
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE", retryable: false });

    const oversizedDirectArgs = createGeminiTransport({
      sdkLoader: async () =>
        createFakeSdk(async () =>
          toAsyncIterable([
            {
              event_type: "step.start",
              index: 0,
              step: {
                type: "function_call",
                id: "fc-1",
                name: "list_lists",
                arguments: { blob: "x".repeat(MAX_STEP_ARGUMENTS_CHARS) },
              },
            },
          ]),
        ).module,
    });
    await expect(
      oversizedDirectArgs.createTurn({
        apiKey: "valid-key",
        model: "gemini-helium",
        systemInstruction: "sys",
        steps: [],
        tools: [],
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE", retryable: false });

    // Unmeasured extra fields on streamed thought step.start must not be retained in thought.raw.
    const cleanThoughtTransport = createGeminiTransport({
      sdkLoader: async () =>
        createFakeSdk(async () =>
          toAsyncIterable([
            {
              event_type: "step.start",
              index: 0,
              step: {
                type: "thought",
                signature: "sig-ok",
                summary: [{ type: "text", text: "ok" }],
                unboundedBlob: "drop-me",
              },
            },
            { event_type: "step.stop", index: 0 },
          ]),
        ).module,
    });
    const thoughtResp = await cleanThoughtTransport.createTurn({
      apiKey: "valid-key",
      model: "gemini-helium",
      systemInstruction: "sys",
      steps: [],
      tools: [],
    });
    expect(thoughtResp.steps[0]).toEqual({
      type: "thought",
      signature: "sig-ok",
      summary: "ok",
      raw: {
        type: "thought",
        signature: "sig-ok",
        summary: [{ type: "text", text: "ok" }],
      },
    });
  });

  it("rejects non-string/non-record function_result payloads in toSdkSteps", () => {
    expect(() =>
      toSdkSteps([{ type: "function_result", call_id: "c1", name: "list_lists", result: 42 }]),
    ).toThrowError(AgentTransportError);
    expect(() =>
      toSdkSteps([{ type: "function_result", call_id: "c1", name: "list_lists", result: null }]),
    ).toThrowError(AgentTransportError);
  });

  it("rejects streams exceeding MAX_STREAM_STEPS, MAX_STEP_TEXT_CHARS, or MAX_STEP_ARGUMENTS_CHARS", async () => {
    const tooManySteps = Array.from({ length: MAX_STREAM_STEPS + 1 }, (_, index) => ({
      event_type: "step.start" as const,
      index,
      step: { type: "model_output" },
    }));
    const stepsTransport = createGeminiTransport({
      sdkLoader: async () => createFakeSdk(async () => toAsyncIterable(tooManySteps)).module,
    });
    await expect(
      stepsTransport.createTurn({
        apiKey: "valid-key",
        model: "gemini-helium",
        systemInstruction: "sys",
        steps: [],
        tools: [],
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE", retryable: false });

    const textTransport = createGeminiTransport({
      sdkLoader: async () =>
        createFakeSdk(async () =>
          toAsyncIterable([
            { event_type: "step.start", index: 0, step: { type: "model_output" } },
            {
              event_type: "step.delta",
              index: 0,
              delta: { type: "text", text: "a".repeat(MAX_STEP_TEXT_CHARS + 1) },
            },
          ]),
        ).module,
    });
    await expect(
      textTransport.createTurn({
        apiKey: "valid-key",
        model: "gemini-helium",
        systemInstruction: "sys",
        steps: [],
        tools: [],
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE", retryable: false });

    const argsTransport = createGeminiTransport({
      sdkLoader: async () =>
        createFakeSdk(async () =>
          toAsyncIterable([
            {
              event_type: "step.start",
              index: 0,
              step: { type: "function_call", id: "c1", name: "list_lists" },
            },
            {
              event_type: "step.delta",
              index: 0,
              delta: {
                type: "arguments_delta",
                arguments: "x".repeat(MAX_STEP_ARGUMENTS_CHARS + 1),
              },
            },
          ]),
        ).module,
    });
    await expect(
      argsTransport.createTurn({
        apiKey: "valid-key",
        model: "gemini-helium",
        systemInstruction: "sys",
        steps: [],
        tools: [],
      }),
    ).rejects.toMatchObject({ code: "INVALID_RESPONSE", retryable: false });
  });
});
