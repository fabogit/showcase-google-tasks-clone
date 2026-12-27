import type { Interactions as GenAiInteractions } from "@google/genai/web";
import { isRecord } from "../utils/isRecord";
import {
  AgentTransportError,
  GEMINI_MODEL_CONFIGS,
  classifyTransportError,
  type AgentFunctionCall,
  type AgentStep,
  type AgentToolDeclaration,
  type AgentTransport,
  type AgentTransportRequest,
  type AgentTransportResponse,
  type AgentUsage,
} from "./transport";

export const DEFAULT_GEMINI_TIMEOUT_MS = 60_000;
export const MAX_STREAM_STEPS = 64;
export const MAX_STEP_TEXT_CHARS = 256 * 1024;
export const MAX_STEP_ARGUMENTS_CHARS = 512 * 1024;
export const MAX_STEP_SUMMARY_CHARS = 64 * 1024;
export const MAX_STEP_SIGNATURE_CHARS = 64 * 1024;

interface SdkUsage {
  readonly total_input_tokens?: number;
  readonly total_output_tokens?: number;
  readonly total_thought_tokens?: number;
  readonly total_tokens?: number;
}

interface SdkErrorPayload {
  readonly code?: string | number;
  readonly message?: string;
}

interface SdkStepStartEvent {
  readonly event_type: "step.start";
  readonly index: number;
  readonly step: unknown;
}

interface SdkStepDeltaEvent {
  readonly event_type: "step.delta";
  readonly index: number;
  readonly delta: unknown;
}

interface SdkStepStopEvent {
  readonly event_type: "step.stop";
  readonly index: number;
  readonly usage?: SdkUsage;
  readonly step_usage?: SdkUsage;
}

interface SdkInteractionCompletedEvent {
  readonly event_type: "interaction.completed";
  readonly interaction?: {
    readonly usage?: SdkUsage;
  };
}

interface SdkErrorEvent {
  readonly event_type: "error";
  readonly error?: SdkErrorPayload;
}

interface SdkOtherEvent {
  readonly event_type: string;
}

export type GeminiStreamEvent =
  | SdkStepStartEvent
  | SdkStepDeltaEvent
  | SdkStepStopEvent
  | SdkInteractionCompletedEvent
  | SdkErrorEvent
  | SdkOtherEvent;

export interface GeminiClientLike {
  readonly interactions: {
    create(
      params: Record<string, unknown>,
      options?: { readonly signal?: AbortSignal },
    ): Promise<AsyncIterable<GeminiStreamEvent>>;
  };
}

export interface GeminiSdkModule {
  readonly GoogleGenAI: new (options: { readonly apiKey: string }) => GeminiClientLike;
}

export type GeminiSdkLoader = () => Promise<GeminiSdkModule>;

export interface GeminiTransportOptions {
  /** Injectable SDK loader for deterministic offline tests. Defaults to lazy `@google/genai/web`. */
  readonly sdkLoader?: GeminiSdkLoader;
  /** Injectable connectivity probe used when classifying network errors. */
  readonly isOnline?: () => boolean;
  /** Default per-request timeout in milliseconds when the request omits `timeoutMs`. */
  readonly defaultTimeoutMs?: number;
}

type BuilderKind = "model_output" | "thought" | "function_call" | "other";

interface StepBuilder {
  kind: BuilderKind;
  text: string;
  id?: string;
  name?: string;
  directArguments?: Record<string, unknown>;
  argumentsBuffer: string;
  hasArgumentsDelta: boolean;
  signature?: string;
  summaryParts: string[];
  summaryLength: number;
  finalized: boolean;
}

function defaultIsOnline(): boolean {
  if (typeof globalThis.navigator === "undefined") {
    return true;
  }
  return globalThis.navigator.onLine !== false;
}

function toSdkTextContentArray(raw: unknown): GenAiInteractions.TextContent[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const contents: GenAiInteractions.TextContent[] = [];
  for (const item of raw) {
    if (isRecord(item) && item.type === "text" && typeof item.text === "string") {
      contents.push({ type: "text", text: item.text });
    }
  }
  return contents;
}

export function toSdkSteps(rawInput: unknown): GenAiInteractions.Step[] {
  if (!Array.isArray(rawInput)) {
    return [];
  }
  const steps: GenAiInteractions.Step[] = [];
  for (const item of rawInput) {
    if (!isRecord(item) || typeof item.type !== "string") {
      continue;
    }
    switch (item.type) {
      case "user_input":
        steps.push({
          type: "user_input",
          content: toSdkTextContentArray(item.content),
        });
        break;
      case "model_output":
        steps.push({
          type: "model_output",
          content: toSdkTextContentArray(item.content),
        });
        break;
      case "thought": {
        const summary = toSdkTextContentArray(item.summary);
        steps.push({
          type: "thought",
          ...(typeof item.signature === "string" ? { signature: item.signature } : {}),
          ...(summary.length > 0 ? { summary } : {}),
        });
        break;
      }
      case "function_call":
        if (
          typeof item.id === "string" &&
          typeof item.name === "string" &&
          isRecord(item.arguments)
        ) {
          steps.push({
            type: "function_call",
            id: item.id,
            name: item.name,
            arguments: item.arguments,
          });
        }
        break;
      case "function_result":
        if (typeof item.call_id === "string") {
          let result: string | Record<string, unknown>;
          if (typeof item.result === "string" || isRecord(item.result)) {
            result = item.result;
          } else {
            throw new AgentTransportError(
              "INVALID_RESPONSE",
              "Function result step has an invalid result payload.",
              { retryable: false },
            );
          }
          steps.push({
            type: "function_result",
            call_id: item.call_id,
            ...(typeof item.name === "string" ? { name: item.name } : {}),
            result,
            ...(item.is_error === true ? { is_error: true } : {}),
          });
        }
        break;
      default:
        break;
    }
  }
  return steps;
}

function toSdkTools(rawTools: unknown): GenAiInteractions.Tool[] {
  if (!Array.isArray(rawTools)) {
    return [];
  }
  const tools: GenAiInteractions.Tool[] = [];
  for (const item of rawTools) {
    if (!isRecord(item) || item.type !== "function") {
      continue;
    }
    tools.push({
      type: "function",
      ...(typeof item.name === "string" ? { name: item.name } : {}),
      ...(typeof item.description === "string" ? { description: item.description } : {}),
      ...(item.parameters !== undefined ? { parameters: item.parameters } : {}),
    });
  }
  return tools;
}

function toSdkCreateParams(
  params: Record<string, unknown>,
): GenAiInteractions.InteractionCreateParams.CreateModelInteractionParamsStreaming {
  if (typeof params.model !== "string" || params.model.length === 0) {
    throw new AgentTransportError("INVALID_RESPONSE", "Interaction request is missing model.", {
      retryable: false,
    });
  }

  const generationConfig =
    isRecord(params.generation_config) &&
    typeof params.generation_config.thinking_level === "string"
      ? { thinking_level: params.generation_config.thinking_level }
      : undefined;

  const tools = toSdkTools(params.tools);

  return {
    model: params.model,
    store: false,
    stream: true,
    ...(typeof params.system_instruction === "string"
      ? { system_instruction: params.system_instruction }
      : {}),
    input: toSdkSteps(params.input),
    ...(tools.length > 0 ? { tools } : {}),
    ...(generationConfig !== undefined ? { generation_config: generationConfig } : {}),
  };
}

async function defaultSdkLoader(): Promise<GeminiSdkModule> {
  // Keep the SDK strictly behind a dynamic import so the initial app bundle excludes @google/genai.
  const sdk = await import("@google/genai/web");

  class GeminiClientAdapter implements GeminiClientLike {
    readonly interactions: GeminiClientLike["interactions"];

    constructor(options: { readonly apiKey: string }) {
      const client = new sdk.GoogleGenAI({ apiKey: options.apiKey });
      this.interactions = {
        create: async (params, requestOptions) => {
          const stream = await client.interactions.create(
            toSdkCreateParams(params),
            requestOptions?.signal ? { signal: requestOptions.signal } : undefined,
          );
          return stream;
        },
      };
    }
  }

  return { GoogleGenAI: GeminiClientAdapter };
}

function serializeStepForWire(step: AgentStep): Record<string, unknown> {
  switch (step.type) {
    case "user_input":
      return {
        type: "user_input",
        content: [{ type: "text", text: step.text }],
      };

    case "model_text":
      return {
        type: "model_output",
        content: [{ type: "text", text: step.text }],
      };

    case "thought": {
      if (isRecord(step.raw)) {
        const cloned: Record<string, unknown> = { ...step.raw, type: "thought" };
        if (step.signature !== undefined && cloned.signature === undefined) {
          cloned.signature = step.signature;
        }
        if (step.summary !== undefined && cloned.summary === undefined) {
          cloned.summary = [{ type: "text", text: step.summary }];
        }
        return cloned;
      }

      const payload: Record<string, unknown> = { type: "thought" };
      if (step.signature !== undefined) {
        payload.signature = step.signature;
      }
      if (step.summary !== undefined) {
        payload.summary = [{ type: "text", text: step.summary }];
      }
      return payload;
    }

    case "function_call":
      return {
        type: "function_call",
        id: step.id,
        name: step.name,
        arguments: step.arguments,
      };

    case "function_result": {
      const payload: Record<string, unknown> = {
        type: "function_result",
        call_id: step.callId,
        name: step.name,
        result: step.result,
      };
      if (step.isError) {
        payload.is_error = true;
      }
      return payload;
    }
  }
}

function serializeToolForWire(tool: AgentToolDeclaration): Record<string, unknown> {
  return {
    type: "function",
    name: tool.name,
    description: tool.description,
    parameters: tool.parameters,
  };
}

function extractUsage(raw: unknown): AgentUsage | undefined {
  if (!isRecord(raw)) {
    return undefined;
  }

  const inputTokens =
    typeof raw.total_input_tokens === "number" && Number.isFinite(raw.total_input_tokens)
      ? raw.total_input_tokens
      : undefined;
  const outputTokens =
    typeof raw.total_output_tokens === "number" && Number.isFinite(raw.total_output_tokens)
      ? raw.total_output_tokens
      : undefined;
  const thoughtTokens =
    typeof raw.total_thought_tokens === "number" && Number.isFinite(raw.total_thought_tokens)
      ? raw.total_thought_tokens
      : undefined;
  const totalTokens =
    typeof raw.total_tokens === "number" && Number.isFinite(raw.total_tokens)
      ? raw.total_tokens
      : undefined;

  if (
    inputTokens === undefined &&
    outputTokens === undefined &&
    thoughtTokens === undefined &&
    totalTokens === undefined
  ) {
    return undefined;
  }

  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(thoughtTokens !== undefined ? { thoughtTokens } : {}),
    ...(totalTokens !== undefined ? { totalTokens } : {}),
  };
}

function extractTextContentArray(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const item of content) {
    if (isRecord(item) && typeof item.text === "string") {
      parts.push(item.text);
    }
  }
  return parts.join("");
}

function createEmptyBuilder(kind: BuilderKind): StepBuilder {
  return {
    kind,
    text: "",
    argumentsBuffer: "",
    hasArgumentsDelta: false,
    summaryParts: [],
    summaryLength: 0,
    finalized: false,
  };
}

function setBoundedSignature(builder: StepBuilder, signature: string): void {
  if (signature.length > MAX_STEP_SIGNATURE_CHARS) {
    throw new AgentTransportError(
      "INVALID_RESPONSE",
      `Stream thought signature exceeded maximum of ${MAX_STEP_SIGNATURE_CHARS} characters.`,
      { retryable: false },
    );
  }
  builder.signature = signature;
}

function appendBoundedSummary(builder: StepBuilder, chunk: string): void {
  if (chunk.length === 0) {
    return;
  }
  if (builder.summaryLength + chunk.length > MAX_STEP_SUMMARY_CHARS) {
    throw new AgentTransportError(
      "INVALID_RESPONSE",
      `Stream thought summary exceeded maximum of ${MAX_STEP_SUMMARY_CHARS} characters.`,
      { retryable: false },
    );
  }
  builder.summaryParts.push(chunk);
  builder.summaryLength += chunk.length;
}

function measureDirectArguments(rawArgs: Record<string, unknown>): void {
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(rawArgs);
  } catch {
    throw new AgentTransportError(
      "INVALID_RESPONSE",
      "Stream function_call arguments could not be serialized.",
      { retryable: false },
    );
  }
  if (serialized === undefined || serialized.length > MAX_STEP_ARGUMENTS_CHARS) {
    throw new AgentTransportError(
      "INVALID_RESPONSE",
      `Streamed function arguments exceeded maximum of ${MAX_STEP_ARGUMENTS_CHARS} characters.`,
      { retryable: false },
    );
  }
}

function getOrCreateBuilder(
  builders: Map<number, StepBuilder>,
  index: number,
  defaultKind: BuilderKind = "other",
): StepBuilder {
  const existing = builders.get(index);
  if (existing) {
    return existing;
  }
  if (builders.size >= MAX_STREAM_STEPS) {
    throw new AgentTransportError(
      "INVALID_RESPONSE",
      `Stream exceeded maximum of ${MAX_STREAM_STEPS} steps.`,
      { retryable: false },
    );
  }
  const created = createEmptyBuilder(defaultKind);
  builders.set(index, created);
  return created;
}

function isStepStartEvent(event: GeminiStreamEvent): event is SdkStepStartEvent {
  return (
    event.event_type === "step.start" &&
    "index" in event &&
    typeof event.index === "number" &&
    "step" in event
  );
}

function isStepDeltaEvent(event: GeminiStreamEvent): event is SdkStepDeltaEvent {
  return (
    event.event_type === "step.delta" &&
    "index" in event &&
    typeof event.index === "number" &&
    "delta" in event
  );
}

function isStepStopEvent(event: GeminiStreamEvent): event is SdkStepStopEvent {
  return event.event_type === "step.stop" && "index" in event && typeof event.index === "number";
}

function isCompletedEvent(event: GeminiStreamEvent): event is SdkInteractionCompletedEvent {
  return event.event_type === "interaction.completed";
}

function isErrorEvent(event: GeminiStreamEvent): event is SdkErrorEvent {
  return event.event_type === "error";
}

function applyStepStart(
  builders: Map<number, StepBuilder>,
  event: SdkStepStartEvent,
  onTextDelta?: (delta: string) => void,
): void {
  const rawStep = event.step;
  if (!isRecord(rawStep)) {
    throw new AgentTransportError("INVALID_RESPONSE", "Stream step.start payload is invalid.", {
      retryable: false,
    });
  }

  const rawType = rawStep.type;
  let kind: BuilderKind = "other";
  if (rawType === "model_output") {
    kind = "model_output";
  } else if (rawType === "thought") {
    kind = "thought";
  } else if (rawType === "function_call") {
    kind = "function_call";
  }

  const builder = getOrCreateBuilder(builders, event.index, kind);
  builder.kind = kind;

  if (kind === "model_output") {
    const initialText = extractTextContentArray(rawStep.content);
    if (initialText.length > 0) {
      if (builder.text.length + initialText.length > MAX_STEP_TEXT_CHARS) {
        throw new AgentTransportError(
          "INVALID_RESPONSE",
          `Stream step text exceeded maximum of ${MAX_STEP_TEXT_CHARS} characters.`,
          { retryable: false },
        );
      }
      builder.text += initialText;
      onTextDelta?.(initialText);
    }
    return;
  }

  if (kind === "thought") {
    if (typeof rawStep.signature === "string") {
      setBoundedSignature(builder, rawStep.signature);
    }
    const initialSummary = extractTextContentArray(rawStep.summary);
    appendBoundedSummary(builder, initialSummary);
    return;
  }

  if (kind === "function_call") {
    if (typeof rawStep.id === "string") {
      builder.id = rawStep.id;
    }
    if (typeof rawStep.name === "string") {
      builder.name = rawStep.name;
    }
    if (isRecord(rawStep.arguments)) {
      measureDirectArguments(rawStep.arguments);
      builder.directArguments = rawStep.arguments;
    }
  }
}

function applyStepDelta(
  builders: Map<number, StepBuilder>,
  event: SdkStepDeltaEvent,
  onTextDelta?: (delta: string) => void,
): void {
  const delta = event.delta;
  if (!isRecord(delta) || typeof delta.type !== "string") {
    return;
  }

  const builder = getOrCreateBuilder(builders, event.index);

  switch (delta.type) {
    case "text": {
      if (typeof delta.text === "string" && delta.text.length > 0) {
        if (builder.kind === "other") {
          builder.kind = "model_output";
        }
        if (builder.text.length + delta.text.length > MAX_STEP_TEXT_CHARS) {
          throw new AgentTransportError(
            "INVALID_RESPONSE",
            `Stream step text exceeded maximum of ${MAX_STEP_TEXT_CHARS} characters.`,
            { retryable: false },
          );
        }
        builder.text += delta.text;
        onTextDelta?.(delta.text);
      }
      return;
    }

    case "arguments_delta": {
      if (builder.kind === "other") {
        builder.kind = "function_call";
      }
      if (typeof delta.arguments === "string") {
        if (builder.argumentsBuffer.length + delta.arguments.length > MAX_STEP_ARGUMENTS_CHARS) {
          throw new AgentTransportError(
            "INVALID_RESPONSE",
            `Streamed function arguments exceeded maximum of ${MAX_STEP_ARGUMENTS_CHARS} characters.`,
            { retryable: false },
          );
        }
        builder.argumentsBuffer += delta.arguments;
        builder.hasArgumentsDelta = true;
      }
      return;
    }

    case "thought_signature": {
      if (builder.kind === "other") {
        builder.kind = "thought";
      }
      if (typeof delta.signature === "string") {
        setBoundedSignature(builder, delta.signature);
      }
      return;
    }

    case "thought_summary": {
      if (builder.kind === "other") {
        builder.kind = "thought";
      }
      if (isRecord(delta.content) && typeof delta.content.text === "string") {
        appendBoundedSummary(builder, delta.content.text);
      } else if (typeof delta.content === "string") {
        appendBoundedSummary(builder, delta.content);
      }
      return;
    }

    default:
      return;
  }
}

function parseStreamedFunctionArguments(builder: StepBuilder): Record<string, unknown> {
  if (!builder.hasArgumentsDelta) {
    if (builder.directArguments !== undefined) {
      return builder.directArguments;
    }
    return {};
  }

  const rawJson = builder.argumentsBuffer.trim();
  if (rawJson.length === 0) {
    throw new AgentTransportError(
      "INVALID_RESPONSE",
      `Function call "${builder.name ?? "unknown"}" streamed empty arguments.`,
      { retryable: false },
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new AgentTransportError(
      "INVALID_RESPONSE",
      `Function call "${builder.name ?? "unknown"}" streamed malformed JSON arguments.`,
      { retryable: false },
    );
  }

  if (!isRecord(parsed)) {
    throw new AgentTransportError(
      "INVALID_RESPONSE",
      `Function call "${builder.name ?? "unknown"}" arguments must be a JSON object.`,
      { retryable: false },
    );
  }

  return parsed;
}

function finalizeBuilder(builder: StepBuilder): {
  readonly step?: AgentStep;
  readonly functionCall?: AgentFunctionCall;
  readonly textChunk?: string;
} {
  if (builder.kind === "model_output") {
    if (builder.text.length === 0) {
      return {};
    }
    return {
      step: { type: "model_text", text: builder.text },
      textChunk: builder.text,
    };
  }

  if (builder.kind === "thought") {
    const summary = builder.summaryParts.length > 0 ? builder.summaryParts.join("") : undefined;
    const raw: Record<string, unknown> = { type: "thought" };

    if (builder.signature !== undefined) {
      raw.signature = builder.signature;
    }
    if (summary !== undefined) {
      raw.summary = [{ type: "text", text: summary }];
    }

    return {
      step: {
        type: "thought",
        ...(builder.signature !== undefined ? { signature: builder.signature } : {}),
        ...(summary !== undefined ? { summary } : {}),
        raw,
      },
    };
  }

  if (builder.kind === "function_call") {
    const id = builder.id?.trim() ?? "";
    const name = builder.name?.trim() ?? "";
    if (id.length === 0 || name.length === 0) {
      throw new AgentTransportError(
        "INVALID_RESPONSE",
        "Streamed function_call step is missing required id or name.",
        { retryable: false },
      );
    }

    const args = parseStreamedFunctionArguments(builder);
    return {
      step: {
        type: "function_call",
        id,
        name,
        arguments: args,
      },
      functionCall: {
        id,
        name,
        arguments: args,
      },
    };
  }

  return {};
}

/**
 * Creates a stateless Interactions API `v1` streaming transport backed by a lazy
 * dynamic import of `@google/genai/web`.
 */
export function createGeminiTransport(options: GeminiTransportOptions = {}): AgentTransport {
  const sdkLoader = options.sdkLoader ?? defaultSdkLoader;
  const isOnline = options.isOnline ?? defaultIsOnline;
  const defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_GEMINI_TIMEOUT_MS;

  let cachedModulePromise: Promise<GeminiSdkModule> | null = null;

  function loadSdk(): Promise<GeminiSdkModule> {
    if (!cachedModulePromise) {
      cachedModulePromise = sdkLoader().catch((error: unknown) => {
        // Clear rejected cache entries so transient chunk-load failures can be retried.
        cachedModulePromise = null;
        throw error;
      });
    }
    return cachedModulePromise;
  }

  async function createTurn(request: AgentTransportRequest): Promise<AgentTransportResponse> {
    if (request.signal?.aborted) {
      throw new AgentTransportError("ABORTED", "Request was aborted.", {
        retryable: false,
      });
    }

    const trimmedKey = request.apiKey.trim();
    if (trimmedKey.length === 0) {
      throw new AgentTransportError("INVALID_API_KEY", "API key is missing.", {
        status: 401,
        retryable: false,
      });
    }

    const controller = new AbortController();
    let userAborted = false;
    let timedOut = false;

    const handleUserAbort = (): void => {
      userAborted = true;
      controller.abort();
    };

    if (request.signal) {
      request.signal.addEventListener("abort", handleUserAbort, { once: true });
    }

    const timeoutMs = request.timeoutMs ?? defaultTimeoutMs;
    const timeoutHandle =
      Number.isFinite(timeoutMs) && timeoutMs > 0
        ? setTimeout(() => {
            timedOut = true;
            controller.abort();
          }, timeoutMs)
        : undefined;

    try {
      const sdk = await loadSdk();
      if (controller.signal.aborted) {
        throw new Error(timedOut ? "Request timed out." : "Request aborted.");
      }

      const client = new sdk.GoogleGenAI({ apiKey: trimmedKey });
      const modelConfig = GEMINI_MODEL_CONFIGS[request.model];

      const params: Record<string, unknown> = {
        model: request.model,
        store: false,
        stream: true,
        system_instruction: request.systemInstruction,
        input: request.steps.map(serializeStepForWire),
        tools: request.tools.map(serializeToolForWire),
        generation_config: {
          thinking_level: modelConfig.thinkingLevel,
        },
      };

      const stream = await client.interactions.create(params, {
        signal: controller.signal,
      });

      const builders = new Map<number, StepBuilder>();
      let usage: AgentUsage | undefined;

      for await (const event of stream) {
        if (controller.signal.aborted) {
          throw new Error(timedOut ? "Request timed out." : "Request aborted.");
        }

        if (isErrorEvent(event)) {
          const classified = classifyTransportError(event.error ?? event, {
            userAborted,
            timedOut,
            isOnline: isOnline(),
            apiKey: trimmedKey,
          });
          if (!userAborted && !timedOut && classified.code === "NETWORK_ERROR") {
            throw new AgentTransportError("SERVER_ERROR", classified.message, {
              retryable: true,
            });
          }
          throw classified;
        }

        if (isStepStartEvent(event)) {
          applyStepStart(builders, event, request.onTextDelta);
          continue;
        }

        if (isStepDeltaEvent(event)) {
          applyStepDelta(builders, event, request.onTextDelta);
          continue;
        }

        if (isStepStopEvent(event)) {
          const builder = builders.get(event.index);
          if (builder) {
            builder.finalized = true;
          }
          continue;
        }

        if (isCompletedEvent(event)) {
          usage = extractUsage(event.interaction?.usage) ?? usage;
        }
      }

      const orderedIndices = [...builders.keys()].sort((a, b) => a - b);
      const steps: AgentStep[] = [];
      const functionCalls: AgentFunctionCall[] = [];
      const textParts: string[] = [];

      for (const index of orderedIndices) {
        const builder = builders.get(index);
        if (!builder) {
          continue;
        }
        const finalized = finalizeBuilder(builder);
        if (finalized.step) {
          steps.push(finalized.step);
        }
        if (finalized.functionCall) {
          functionCalls.push(finalized.functionCall);
        }
        if (finalized.textChunk !== undefined) {
          textParts.push(finalized.textChunk);
        }
      }

      return {
        steps,
        outputText: textParts.join(""),
        functionCalls,
        ...(usage !== undefined ? { usage } : {}),
      };
    } catch (error: unknown) {
      throw classifyTransportError(error, {
        userAborted,
        timedOut,
        isOnline: isOnline(),
        apiKey: trimmedKey,
      });
    } finally {
      if (timeoutHandle !== undefined) {
        clearTimeout(timeoutHandle);
      }
      if (request.signal) {
        request.signal.removeEventListener("abort", handleUserAbort);
      }
    }
  }

  return { createTurn };
}
